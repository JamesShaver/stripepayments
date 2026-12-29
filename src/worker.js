import { Stripe } from 'stripe';
import { GenHash, md5, safeEqual, escapeHtml, jsonForScript, toMinorUnits } from './utils.js';

// Stripe metadata values are limited to 500 characters.
const META_MAX = 500;
// A genuine /complete body is well under 1 KB.
const MAX_BODY_BYTES = 4096;
const PAYMENT_PATH = '/pay';
const COMPLETE_PATH = '/complete';
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

// Structured log line. Never pass secrets, client secrets or whole error objects.
function logEvent(level, event, details = {}) {
  console[level](JSON.stringify({ event, ...details }));
}

// Stripe errors can carry a whole PaymentIntent, including its client secret,
// so only these fields are safe to log.
function describeError(err) {
  if (err instanceof Stripe.errors.StripeError) {
    return { type: err.type, code: err.code, requestId: err.requestId, paymentIntent: err.payment_intent?.id };
  }
  return { type: err?.name, message: err?.message };
}

// Fails closed: any missing or inconsistent setting stops the Worker from taking payments.
async function loadConfig(env) {
  const mode = await env.kv.get('STRIPE_MODE');
  if (mode !== 'test' && mode !== 'live') {
    throw new Error('KV setting STRIPE_MODE must be "test" or "live"');
  }
  const prefix = `STRIPE_${mode.toUpperCase()}`;
  const [publicKey, secretKey, gatewayKey, currency, redirectHosts] = await Promise.all([
    env.kv.get(`${prefix}_PUBLIC`),
    env.kv.get(`${prefix}_SECRET`),
    env.kv.get('RC_PAYMENT_GATEWAY_KEY'),
    env.kv.get('RC_CURRENCY'),
    env.kv.get('RC_ALLOWED_REDIRECT_HOSTS'),
  ]);
  if (!publicKey || !secretKey || !gatewayKey || !currency) {
    throw new Error(`Missing required KV configuration (${prefix}_PUBLIC, ${prefix}_SECRET, RC_PAYMENT_GATEWAY_KEY, RC_CURRENCY)`);
  }
  if (!publicKey.startsWith(`pk_${mode}_`) || !new RegExp(`^[sr]k_${mode}_`).test(secretKey)) {
    throw new Error(`Stripe keys do not match STRIPE_MODE "${mode}"`);
  }
  const allowedHosts = (redirectHosts || '').split(',').map(h => h.trim().toLowerCase()).filter(Boolean);
  if (!allowedHosts.length || !allowedHosts.every(h => /^[a-z0-9.-]+(:\d+)?$/.test(h))) {
    throw new Error('KV setting RC_ALLOWED_REDIRECT_HOSTS must be a comma-separated list of hostnames');
  }
  return {
    livemode: mode === 'live',
    publicKey,
    gatewayKey,
    currency: currency.trim().toLowerCase(),
    redirectHosts: allowedHosts,
    stripe: new Stripe(secretKey, { httpClient: Stripe.createFetchHttpClient() }),
  };
}

// Only allow https redirects to an allowlisted host. `url.host` includes any
// non-default port, so another port must be listed explicitly ("host:8443").
function validateRedirectUrl(raw, allowedHosts) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || url.username || url.password) return null;
  if (!allowedHosts.includes(url.host)) return null;
  if (url.href.length > META_MAX) return null;
  return url;
}

const clip = (value) => String(value ?? '').slice(0, META_MAX);

// ResellerClub signs the request it sends to the gateway URL:
// md5(paymenttypeid|transid|userid|usertype|transactiontype|invoiceids|debitnoteids|description|sellingcurrencyamount|accountingcurrencyamount|key)
function verifyResellerClubChecksum(p, key) {
  const str = [
    p.paymenttypeid, p.transid, p.userid, p.usertype, p.transactiontype,
    p.invoiceids, p.debitnoteids, p.description,
    p.sellingcurrencyamount, p.accountingcurrencyamount, key,
  ].join('|');
  return safeEqual(md5(str), (p.checksum || '').toLowerCase());
}

async function handlePaymentPage(request, env) {
  const params = new URL(request.url).searchParams;
  const p = {};
  for (const name of ['paymenttypeid', 'transid', 'userid', 'usertype', 'transactiontype', 'invoiceids',
    'debitnoteids', 'description', 'sellingcurrencyamount', 'accountingcurrencyamount', 'redirecturl', 'checksum']) {
    p[name] = params.get(name) ?? '';
  }

  if (!p.transid || !/^[a-f0-9]{32}$/i.test(p.checksum)) {
    throw new HttpError(403, 'Invalid request signature');
  }
  // The checksum joins fields with "|", so a "|" inside one would let the
  // same checksum be reused with the values shifted between fields.
  const { redirecturl, ...signedFields } = p;
  if (Object.values(signedFields).some(value => value.includes('|'))) {
    logEvent('warn', 'separator_in_field', { transid: clip(p.transid) });
    throw new HttpError(400, 'Unsupported character in request');
  }

  const config = await loadConfig(env);
  if (!verifyResellerClubChecksum(p, config.gatewayKey)) {
    logEvent('warn', 'checksum_rejected', { transid: clip(p.transid) });
    throw new HttpError(403, 'Invalid request signature');
  }

  // The currency is not covered by ResellerClub's checksum, so it is pinned in
  // config. This catches a mismatched setup, but not a customer who rewrites
  // the parameter: only offer this gateway for the configured currency.
  if ((params.get('resellerCurrency') ?? '').toLowerCase() !== config.currency) {
    throw new HttpError(400, 'Unsupported currency');
  }

  const redirectUrl = validateRedirectUrl(redirecturl, config.redirectHosts);
  if (!redirectUrl) throw new HttpError(400, 'Invalid redirect URL');

  const amount = toMinorUnits(p.sellingcurrencyamount, config.currency);
  if (amount === null || !/^\d{1,12}(\.\d{1,6})?$/.test(p.accountingcurrencyamount)) {
    throw new HttpError(400, 'Invalid amount');
  }

  // Idempotency key ties one PaymentIntent to one signed ResellerClub request,
  // so reloading or replaying the link doesn't create new PaymentIntents.
  const paymentIntent = await config.stripe.paymentIntents.create({
    amount,
    currency: config.currency,
    description: p.description.slice(0, 1000) || undefined,
    // Cards only: delayed methods (e.g. bank debits) settle after the customer
    // has left, and nothing would then report the payment to ResellerClub.
    payment_method_types: ['card'],
    metadata: {
      transid: clip(p.transid),
      userid: clip(p.userid),
      usertype: clip(p.usertype),
      transactiontype: clip(p.transactiontype),
      invoiceids: clip(p.invoiceids),
      debitnoteids: clip(p.debitnoteids),
      rc_sellingamount: p.sellingcurrencyamount,
      rc_accountingamount: p.accountingcurrencyamount,
      rc_redirecturl: redirectUrl.href,
    },
  }, { idempotencyKey: `rc:${p.paymenttypeid}:${p.transid}:${p.checksum}`.slice(0, 255) });

  const nonce = GenHash(24);
  const pageConfig = { publishableKey: config.publicKey, clientSecret: paymentIntent.client_secret };
  const displayAmount = `${escapeHtml(p.sellingcurrencyamount)} ${escapeHtml(config.currency.toUpperCase())}`;

  const html = `<!doctype html>
    <html lang="en">
    <head>
      <meta charset="utf-8">
      <meta name="viewport" content="width=device-width, initial-scale=1">
      <title>Pay Securely through Stripe</title>
      <script src="https://js.stripe.com/v3/"></script>
      <link href="https://cdn.jsdelivr.net/npm/bootstrap@5.3.3/dist/css/bootstrap.min.css" rel="stylesheet" integrity="sha384-QWTKZyjpPEjISv5WaRU9OFeRpok6YctnYmDr5pNlyT2bRjXh0JMhjY6hW+ALEwIH" crossorigin="anonymous">
    </head>
    <body>
      <div class="container">
        <div class="card">
          <div class="card-header bg-primary">
            <img src="https://cdn.brandfolder.io/KGT2DTA4/at/v5bcwzcgcmgbp3676v3rg79q/Powered_by_Stripe_-_white.png?width=220&height=50" alt="Powered by Stripe" />
          </div>
          <div class="card-body">
            <form id="payment-form">
              <div id="payment-element"></div>
              <button id="submit" class="w-100 btn btn-success mt-2" type="submit">
                <div class="d-flex">
                  <div class="me-auto p-2">
                    <span id="button-text">Pay now</span>
                  </div>
                  <div class="p-2">Amount: ${displayAmount}</div>
                </div>
              </button>
              <div id="payment-message" class="alert alert-danger mt-2 d-none" role="alert"></div>
            </form>
          </div>
        </div>
      </div>
      <script type="application/json" id="payment-config">${jsonForScript(pageConfig)}</script>
      <script nonce="${nonce}">
        const config = JSON.parse(document.getElementById('payment-config').textContent);
        const stripe = Stripe(config.publishableKey);
        const elements = stripe.elements({ clientSecret: config.clientSecret });
        const paymentElement = elements.create('payment');
        paymentElement.mount('#payment-element');

        const form = document.getElementById('payment-form');
        const submitButton = document.getElementById('submit');
        let paidIntentId = null;

        function showMessage(text) {
          const message = document.getElementById('payment-message');
          message.textContent = text;
          message.classList.remove('d-none');
        }

        form.addEventListener('submit', async (event) => {
          event.preventDefault();
          submitButton.disabled = true;

          // Once the card has been confirmed, the button only finishes the order.
          if (!paidIntentId) {
            const { error, paymentIntent } = await stripe.confirmPayment({
              elements,
              redirect: 'if_required',
            });
            const alreadyPaid = error && error.payment_intent && error.payment_intent.status === 'succeeded';
            if (error && !alreadyPaid) {
              showMessage(error.message);
              submitButton.disabled = false;
              return;
            }
            paidIntentId = (alreadyPaid ? error.payment_intent : paymentIntent).id;
          }

          const { result, message, retry } = await finishOrder();
          if (!result) {
            showMessage(message);
            if (retry) {
              document.getElementById('button-text').textContent = 'Finish order';
              submitButton.disabled = false;
            }
            return;
          }

          const redirectForm = document.createElement('form');
          redirectForm.method = 'POST';
          redirectForm.action = result.action;
          for (const [name, value] of Object.entries(result.fields)) {
            redirectForm.appendChild(createHiddenInput(name, value));
          }

          document.body.appendChild(redirectForm);
          redirectForm.submit();
        });

        // The server verifies the payment with Stripe and builds the signed
        // ResellerClub response; the browser never decides the status.
        async function finishOrder() {
          for (let attempt = 0; attempt < 3; attempt++) {
            if (attempt) await new Promise((resolve) => setTimeout(resolve, attempt * 2000));
            try {
              const response = await fetch('${COMPLETE_PATH}', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ payment_intent: paidIntentId, client_secret: config.clientSecret }),
              });
              if (response.ok) return { result: await response.json() };
              if (response.status < 500 && response.status !== 429) {
                const body = await response.json();
                return { message: body.error || 'Payment could not be confirmed.' };
              }
            } catch {
              // Network error or unreadable response: try again.
            }
          }
          return {
            retry: true,
            message: 'We could not finish your order yet. Please press "Finish order" to try again. You will not be charged again.',
          };
        }

        function createHiddenInput(name, value) {
          const input = document.createElement('input');
          input.type = 'hidden';
          input.name = name;
          input.value = value;
          return input;
        }
      </script>
    </body>
    </html>`;

  const csp = [
    "default-src 'none'",
    `script-src 'nonce-${nonce}' https://js.stripe.com https://*.js.stripe.com`,
    "frame-src https://js.stripe.com https://*.js.stripe.com https://hooks.stripe.com",
    "connect-src 'self' https://api.stripe.com https://*.stripe.com",
    "style-src https://cdn.jsdelivr.net 'unsafe-inline'",
    "img-src https://cdn.brandfolder.io https://*.stripe.com data:",
    `form-action ${redirectUrl.origin}`,
    "frame-ancestors 'none'",
    "base-uri 'none'",
    "object-src 'none'",
  ].join('; ');

  return new Response(html, {
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Security-Policy': csp,
      ...commonHeaders(),
    },
  });
}

// Reads the body, giving up as soon as it exceeds the limit. Content-Length is
// not trusted because it can be absent.
async function readLimitedText(request, maxBytes) {
  if (!request.body) return '';
  const reader = request.body.getReader();
  const decoder = new TextDecoder();
  let size = 0;
  let text = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return text + decoder.decode();
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel();
      throw new HttpError(413, 'Request too large');
    }
    text += decoder.decode(value, { stream: true });
  }
}

async function handleComplete(request, env) {
  if (!(request.headers.get('Content-Type') || '').startsWith('application/json')) {
    throw new HttpError(415, 'Unsupported content type');
  }

  const text = await readLimitedText(request, MAX_BODY_BYTES);
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    throw new HttpError(400, 'Invalid JSON');
  }
  const { payment_intent: paymentIntentId, client_secret: clientSecret } = body || {};
  if (typeof paymentIntentId !== 'string' || !/^pi_[A-Za-z0-9]{1,250}$/.test(paymentIntentId)
    // Client secrets start with the PaymentIntent ID, so junk is dropped before it costs a Stripe call.
    || typeof clientSecret !== 'string' || !clientSecret.startsWith(`${paymentIntentId}_secret_`)) {
    throw new HttpError(400, 'Invalid request');
  }

  const config = await loadConfig(env);
  let pi;
  try {
    pi = await config.stripe.paymentIntents.retrieve(paymentIntentId, { expand: ['latest_charge'] });
  } catch (err) {
    if (err?.code === 'resource_missing') throw new HttpError(404, 'Payment not found');
    throw err;
  }

  // Proof that the caller is the browser that was handed this PaymentIntent.
  if (!safeEqual(pi.client_secret, clientSecret)) throw new HttpError(404, 'Payment not found');

  const m = pi.metadata || {};
  if (!m.transid || !m.rc_redirecturl) throw new HttpError(404, 'Payment not found');

  if (pi.livemode !== config.livemode) {
    logEvent('error', 'livemode_mismatch', { paymentIntent: pi.id, transid: m.transid });
    throw new HttpError(409, 'Payment could not be verified.');
  }

  if (pi.status !== 'succeeded') {
    throw new HttpError(409, pi.status === 'processing'
      ? 'Your payment is still processing. Please do not pay again.'
      : 'Payment has not been completed.');
  }

  // Defense in depth: the captured payment must match what ResellerClub asked for.
  const expectedAmount = toMinorUnits(m.rc_sellingamount, config.currency);
  if (pi.currency !== config.currency || pi.amount !== expectedAmount || pi.amount_received !== expectedAmount) {
    logEvent('error', 'amount_mismatch', { paymentIntent: pi.id, transid: m.transid });
    throw new HttpError(409, 'Payment could not be verified.');
  }

  // A PaymentIntent stays "succeeded" after a refund or dispute; only the charge shows it.
  const charge = pi.latest_charge;
  if (!charge || charge.refunded !== false || charge.amount_refunded !== 0 || charge.disputed !== false) {
    logEvent('error', 'refunded_or_disputed', { paymentIntent: pi.id, transid: m.transid });
    throw new HttpError(409, 'Payment could not be verified.');
  }

  const redirectUrl = validateRedirectUrl(m.rc_redirecturl, config.redirectHosts);
  if (!redirectUrl) {
    logEvent('error', 'redirect_not_allowed', { paymentIntent: pi.id, transid: m.transid });
    throw new HttpError(409, 'Payment could not be verified.');
  }

  const status = 'Y';
  const rkey = GenHash(32);
  const checksum = md5(`${m.transid}|${m.rc_sellingamount}|${m.rc_accountingamount}|${status}|${rkey}|${config.gatewayKey}`);

  logEvent('log', 'response_signed', { paymentIntent: pi.id, transid: m.transid, amount: m.rc_sellingamount, livemode: pi.livemode });
  return jsonResponse({
    action: redirectUrl.href,
    fields: {
      transid: m.transid,
      status,
      rkey,
      checksum,
      sellingamount: m.rc_sellingamount,
      accountingamount: m.rc_accountingamount,
    },
  });
}

function commonHeaders() {
  return {
    'Cache-Control': 'no-store',
    'Referrer-Policy': 'strict-origin',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Strict-Transport-Security': 'max-age=31536000',
  };
}

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json', ...commonHeaders() },
  });
}

function errorResponse(url, message, status) {
  return url.pathname === COMPLETE_PATH
    ? jsonResponse({ error: message }, status)
    : new Response(message, { status, headers: commonHeaders() });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    try {
      if (url.protocol !== 'https:' && !LOCAL_HOSTS.has(url.hostname)) {
        if (request.method !== 'GET') throw new HttpError(403, 'HTTPS is required');
        url.protocol = 'https:';
        return new Response(null, { status: 308, headers: { Location: url.href, ...commonHeaders() } });
      }
      if (request.method === 'GET' && url.pathname === PAYMENT_PATH) {
        return await handlePaymentPage(request, env);
      }
      if (request.method === 'POST' && url.pathname === COMPLETE_PATH) {
        return await handleComplete(request, env);
      }
      return new Response('Not found', { status: 404, headers: commonHeaders() });
    } catch (err) {
      if (err instanceof HttpError) return errorResponse(url, err.message, err.status);
      // Don't leak internal/Stripe error details to the client.
      logEvent('error', 'request_failed', { path: url.pathname, ...describeError(err) });
      return err instanceof Stripe.errors.StripeError
        ? errorResponse(url, 'The payment service is temporarily unavailable. Please try again.', 503)
        : errorResponse(url, 'An internal error occurred.', 500);
    }
  },
};
