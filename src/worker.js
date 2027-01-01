import { Stripe } from 'stripe';
import { logEvent, sendAlert } from './log.js';
import { MAX_DECLINES } from './order.js';
import { cspSources, fontLinks, pageCss, pageFooter, pageHeader, parseBranding } from './branding.js';
import { GenHash, md5, safeEqual, escapeHtml, jsonForScript, toMinorUnits } from './utils.js';

export { Order } from './order.js';

// Stripe metadata values are limited to 500 characters.
const META_MAX = 500;
// A genuine /complete body is well under 1 KB.
const MAX_BODY_BYTES = 4096;
const MAX_EVENT_BYTES = 256 * 1024;
// After this, the merchant has probably settled the order by hand.
const REPORT_WITHIN_SECONDS = 7 * 24 * 60 * 60;
const PAYMENT_PATH = '/pay';
const COMPLETE_PATH = '/complete';
const WEBHOOK_PATH = '/webhook';
const WEBHOOK_EVENTS = new Set([
  'payment_intent.succeeded', 'payment_intent.payment_failed', 'charge.refunded', 'charge.dispute.created',
]);
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
// Where ResellerClub takes the signed response: customer payments, then sub-reseller payments.
const REDIRECT_HOSTS = ['payments.foundationapi.com', 'manage.resellerclub.com'];
// Stands in for ResellerClub with `npm run test-link`. Only accepted on localhost in test mode.
const LOCAL_TEST_REDIRECT_HOST = 'httpbin.org';

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

// Stripe errors can carry a whole PaymentIntent, including its client secret,
// so only these fields are safe to log.
function describeError(err) {
  if (err instanceof Stripe.errors.StripeError) {
    return { type: err.type, code: err.code, requestId: err.requestId, paymentIntent: err.payment_intent?.id };
  }
  return { type: err?.name, message: err?.message };
}

// Settings come from KV and secrets from Worker secrets (`wrangler secret put`).
// Fails closed: any missing or inconsistent setting stops the Worker from taking payments.
async function loadConfig(env) {
  const mode = await env.kv.get('STRIPE_MODE');
  if (mode !== 'test' && mode !== 'live') {
    throw new Error('KV setting STRIPE_MODE must be "test" or "live"');
  }
  const prefix = `STRIPE_${mode.toUpperCase()}`;
  const secretKey = env[`${prefix}_SECRET`];
  const webhookSecret = env[`${prefix}_WEBHOOK_SECRET`];
  const gatewayKey = env.RC_PAYMENT_GATEWAY_KEY;
  const [publicKey, currency] = await Promise.all([
    env.kv.get(`${prefix}_PUBLIC`),
    env.kv.get('RC_CURRENCY'),
  ]);
  if (!publicKey || !currency) {
    throw new Error(`Missing required KV settings (${prefix}_PUBLIC, RC_CURRENCY)`);
  }
  if (!secretKey || !webhookSecret || !gatewayKey) {
    throw new Error(`Missing required Worker secrets (${prefix}_SECRET, ${prefix}_WEBHOOK_SECRET, RC_PAYMENT_GATEWAY_KEY)`);
  }
  if (!publicKey.startsWith(`pk_${mode}_`) || !new RegExp(`^[sr]k_${mode}_`).test(secretKey)) {
    throw new Error(`Stripe keys do not match STRIPE_MODE "${mode}"`);
  }
  return {
    mode,
    livemode: mode === 'live',
    webhookSecret,
    publicKey,
    gatewayKey,
    currency: currency.trim().toLowerCase(),
    stripe: new Stripe(secretKey, { httpClient: Stripe.createFetchHttpClient() }),
  };
}

// Branding is optional and only cosmetic, so nothing here may stop a payment.
async function loadBranding(env) {
  const raw = await env.kv.get('BRANDING').catch(() => {
    logEvent('warn', 'branding_unavailable');
    return null;
  });
  const { branding, problems } = parseBranding(raw);
  if (problems.length) logEvent('warn', 'branding_invalid', { problems });
  return branding;
}

// Test and live orders are kept apart, so a test payment can't affect a real one.
function getOrder(env, config, transid) {
  return env.ORDERS.get(env.ORDERS.idFromName(`${config.mode}:${transid}`));
}

async function checkRateLimit(request, env) {
  const { success } = await env.RATE_LIMITER.limit({ key: request.headers.get('CF-Connecting-IP') ?? 'unknown' });
  if (!success) throw new HttpError(429, 'Too many requests. Please wait a minute and try again.');
}

// Only allow https redirects to a known host. `url.host` includes any
// non-default port, so other ports are refused.
function validateRedirectUrl(raw, isLocalTest) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || url.username || url.password) return null;
  if (!REDIRECT_HOSTS.includes(url.host) && !(isLocalTest && url.host === LOCAL_TEST_REDIRECT_HOST)) {
    logEvent('warn', 'redirect_host_rejected', { host: clip(url.host) });
    return null;
  }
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
  await checkRateLimit(request, env);
  const params = new URL(request.url).searchParams;
  const p = {};
  for (const name of ['paymenttypeid', 'transid', 'userid', 'usertype', 'transactiontype', 'invoiceids',
    'debitnoteids', 'description', 'sellingcurrencyamount', 'accountingcurrencyamount', 'redirecturl', 'checksum']) {
    p[name] = params.get(name) ?? '';
  }

  if (!p.transid || p.transid.length > META_MAX || !/^[a-f0-9]{32}$/i.test(p.checksum)) {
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

  const isLocalTest = !config.livemode && LOCAL_HOSTS.has(new URL(request.url).hostname);
  const redirectUrl = validateRedirectUrl(redirecturl, isLocalTest);
  if (!redirectUrl) throw new HttpError(400, 'Invalid redirect URL');

  const amount = toMinorUnits(p.sellingcurrencyamount, config.currency);
  if (amount === null || !/^\d{1,12}(\.\d{1,6})?$/.test(p.accountingcurrencyamount)) {
    throw new HttpError(400, 'Invalid amount');
  }

  // One transaction only ever gets one PaymentIntent. Stripe forgets idempotency
  // keys after about a day, so that is remembered in the order record; the key
  // only covers simultaneous first requests.
  const order = getOrder(env, config, p.transid);
  const checksum = p.checksum.toLowerCase();
  let record = await order.get();
  let paymentIntent;
  if (!record) {
    paymentIntent = await config.stripe.paymentIntents.create({
      amount,
      currency: config.currency,
      description: p.description.slice(0, 1000) || undefined,
      // Cards only: delayed methods (e.g. bank debits) can settle days after
      // the customer has left the page.
      allowed_payment_method_types: ['card'],
      // `transid` lets webhook events find the order. The rest is for reference in the Stripe dashboard.
      metadata: {
        transid: p.transid,
        userid: clip(p.userid),
        usertype: clip(p.usertype),
        transactiontype: clip(p.transactiontype),
        invoiceids: clip(p.invoiceids),
        debitnoteids: clip(p.debitnoteids),
        rc_sellingamount: p.sellingcurrencyamount,
        rc_accountingamount: p.accountingcurrencyamount,
      },
    }, { idempotencyKey: `rc:${config.mode}:${checksum}` });
    record = await order.claim({
      transid: p.transid,
      checksum,
      paymentIntentId: paymentIntent.id,
      amount,
      currency: config.currency,
      sellingAmount: p.sellingcurrencyamount,
      accountingAmount: p.accountingcurrencyamount,
    });
  }
  if (record.checksum !== checksum) {
    logEvent('error', 'transaction_changed', { transid: p.transid });
    throw new HttpError(409, 'This transaction has changed. Please start the payment again.');
  }
  if (paymentIntent?.id !== record.paymentIntentId) {
    paymentIntent = await config.stripe.paymentIntents.retrieve(record.paymentIntentId);
  }
  if (paymentIntent.status === 'canceled') {
    throw new HttpError(409, 'This payment was cancelled. Please start the payment again.');
  }

  const branding = await loadBranding(env);
  const nonce = GenHash(24);
  const pageConfig = {
    publishableKey: config.publicKey,
    clientSecret: paymentIntent.client_secret,
    // Set when a paid order's link is opened again: the page then finishes the order instead of taking a card.
    paidIntentId: ['succeeded', 'processing'].includes(paymentIntent.status) ? paymentIntent.id : null,
    // Validated above for this request.
    returnUrl: redirectUrl.href,
    appearance: branding.appearance,
    // `integrity` is for our own page and is not part of Stripe's format.
    fonts: branding.fonts.map(({ integrity, ...font }) => font),
  };
  const displayAmount = `${escapeHtml(p.sellingcurrencyamount)} ${escapeHtml(config.currency.toUpperCase())}`;

  const html = `<!doctype html>
    <html lang="en">
    <head>
      <meta charset="utf-8">
      <meta name="viewport" content="width=device-width, initial-scale=1">
      <title>${branding.businessName ? `Pay ${escapeHtml(branding.businessName)}` : 'Pay Securely through Stripe'}</title>
      <script src="https://js.stripe.com/endive/stripe.js"></script>
      ${fontLinks(branding)}<style nonce="${nonce}">${pageCss(branding)}</style>
    </head>
    <body>
      <main class="card">
        <header>${pageHeader(branding)}</header>
        <form id="payment-form">
          <div id="payment-element"></div>
          <button id="submit" type="submit">
            <span id="button-text">${escapeHtml(branding.buttonText)}</span>
            <span>Amount: ${displayAmount}</span>
          </button>
          <p id="payment-message" role="alert" hidden></p>
        </form>
      </main>
      ${pageFooter(branding)}
      <script type="application/json" id="payment-config">${jsonForScript(pageConfig)}</script>
      <script nonce="${nonce}">
        const config = JSON.parse(document.getElementById('payment-config').textContent);
        const form = document.getElementById('payment-form');
        const submitButton = document.getElementById('submit');
        let paidIntentId = config.paidIntentId;
        let stripe;
        let elements;
        if (!paidIntentId) {
          stripe = Stripe(config.publishableKey);
          const { appearance, fonts } = config;
          try {
            mountCardForm(appearance && { appearance, fonts });
          } catch (err) {
            // Stripe rejected the branding outright. Taking the payment matters more.
            console.error(err);
            mountCardForm();
          }
        }

        function mountCardForm(branding) {
          elements = stripe.elements({ clientSecret: config.clientSecret, ...branding });
          const card = elements.create('payment');
          card.on('loaderror', () => {
            showMessage('The card form could not be loaded. Please reload this page to try again.');
          });
          card.mount('#payment-element');
        }

        function showMessage(text) {
          const message = document.getElementById('payment-message');
          message.textContent = text;
          message.hidden = false;
        }

        form.addEventListener('submit', (event) => {
          event.preventDefault();
          return submitOrder();
        });
        if (paidIntentId) submitOrder();

        async function submitOrder() {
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
          redirectForm.action = config.returnUrl;
          for (const [name, value] of Object.entries(result.fields)) {
            redirectForm.appendChild(createHiddenInput(name, value));
          }

          document.body.appendChild(redirectForm);
          redirectForm.submit();
        }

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

  const allowed = cspSources(branding);
  const csp = [
    "default-src 'none'",
    `script-src 'nonce-${nonce}' https://js.stripe.com https://*.js.stripe.com`,
    "frame-src https://js.stripe.com https://*.js.stripe.com https://hooks.stripe.com",
    ["connect-src 'self' https://api.stripe.com", ...allowed.connect].join(' '),
    [`style-src 'nonce-${nonce}'`, ...allowed.style].join(' '),
    ...(allowed.font.length ? [['font-src', ...allowed.font].join(' ')] : []),
    ['img-src https://*.stripe.com data:', ...allowed.img].join(' '),
    // Not limited to the redirect host: browsers also apply this to redirects, and ResellerClub sends the customer
    // on to a control panel whose address we can't know. The form's own address is validated by the Worker.
    'form-action https: http:',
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
  await checkRateLimit(request, env);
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

  // Sign only for the PaymentIntent this Worker created for the order, and only
  // with the recorded values: Stripe metadata can be edited by others.
  const transid = pi.metadata?.transid;
  const order = transid ? getOrder(env, config, transid) : null;
  const record = await order?.get();
  if (!record || record.paymentIntentId !== pi.id) throw new HttpError(404, 'Payment not found');

  if (pi.livemode !== config.livemode) {
    logEvent('error', 'livemode_mismatch', { paymentIntent: pi.id, transid });
    throw new HttpError(409, 'Payment could not be verified.');
  }

  if (pi.status !== 'succeeded') {
    throw new HttpError(409, pi.status === 'processing'
      ? 'Your payment is still processing. Please do not pay again.'
      : 'Payment has not been completed.');
  }

  // Defense in depth: the captured payment must match what ResellerClub asked for.
  if (pi.currency !== record.currency || pi.amount !== record.amount || pi.amount_received !== record.amount) {
    logEvent('error', 'amount_mismatch', { paymentIntent: pi.id, transid });
    throw new HttpError(409, 'Payment could not be verified.');
  }

  // A PaymentIntent stays "succeeded" after a refund or dispute; only the charge shows it.
  const charge = pi.latest_charge;
  if (!charge || charge.refunded !== false || charge.amount_refunded !== 0 || charge.disputed !== false) {
    logEvent('error', 'refunded_or_disputed', { paymentIntent: pi.id, transid });
    throw new HttpError(409, 'Payment could not be verified.');
  }

  if (!(Date.now() / 1000 - charge.created <= REPORT_WITHIN_SECONDS)) {
    logEvent('error', 'payment_too_old', { paymentIntent: pi.id, transid });
    throw new HttpError(409, 'This payment is too old to finish automatically. Please contact support.');
  }

  const status = 'Y';
  const rkey = await order.report(GenHash(32));
  const checksum = md5(`${transid}|${record.sellingAmount}|${record.accountingAmount}|${status}|${rkey}|${config.gatewayKey}`);

  logEvent('log', 'response_signed', { paymentIntent: pi.id, transid, amount: record.sellingAmount, livemode: pi.livemode });
  return jsonResponse({
    fields: {
      transid,
      status,
      rkey,
      checksum,
      sellingamount: record.sellingAmount,
      accountingamount: record.accountingAmount,
    },
  });
}

// Stripe reports payments, declines, refunds and disputes here, whatever the
// customer's browser does. ResellerClub is still only told through the browser,
// so a payment that never gets that far raises an alert (see Order.alarm).
async function handleWebhook(request, env) {
  const signature = request.headers.get('Stripe-Signature');
  if (!signature) throw new HttpError(400, 'Missing signature');
  const payload = await readLimitedText(request, MAX_EVENT_BYTES);
  const config = await loadConfig(env);

  let event;
  try {
    event = await config.stripe.webhooks.constructEventAsync(payload, signature, config.webhookSecret);
  } catch (err) {
    // Stripe's library also refuses "thin" events here, even when the signature is right.
    const reason = err instanceof Stripe.errors.StripeSignatureVerificationError
      ? 'Invalid signature'
      : 'Unsupported event format. The Stripe webhook must use the snapshot payload style, not thin';
    logEvent('warn', 'webhook_rejected', { reason });
    throw new HttpError(400, reason);
  }

  const received = jsonResponse({ received: true });
  const { object } = event.data;
  const isIntent = event.type.startsWith('payment_intent.');
  if (event.livemode !== config.livemode || !WEBHOOK_EVENTS.has(event.type)) return received;
  const paymentIntentId = isIntent ? object.id : object.payment_intent;
  if (!paymentIntentId) return received;

  const { metadata } = isIntent ? object : await config.stripe.paymentIntents.retrieve(paymentIntentId);
  const transid = metadata?.transid;
  const order = transid ? getOrder(env, config, transid) : null;
  // The Stripe account may also be used for payments that have nothing to do with this Worker.
  if ((await order?.get())?.paymentIntentId !== paymentIntentId) return received;

  const details = { transid, paymentIntent: paymentIntentId };
  let delivered = true;
  if (event.type === 'payment_intent.succeeded') {
    await order.markPaid();
  } else if (event.type === 'payment_intent.payment_failed') {
    if (await order.addDecline(event.id) >= MAX_DECLINES) await cancelPayment(config, details);
  } else if (event.type === 'charge.refunded') {
    const { reportedAt } = await order.markRefunded();
    if (reportedAt) {
      delivered = await sendAlert(env, 'refunded_after_report', 'Refunded payment needs reversing in ResellerClub',
        'A payment was refunded after ResellerClub was told it was paid. Reverse it in ResellerClub too.', details);
    }
  } else {
    await order.markDisputed();
    delivered = await sendAlert(env, 'payment_disputed', 'Customer disputed a payment',
      'A customer disputed a payment. Respond in the Stripe dashboard, and do not approve or keep the order in ResellerClub until it is settled.', details);
  }
  // An error makes Stripe send the event again later.
  if (!delivered) throw new HttpError(503, 'Alert could not be delivered');
  return received;
}

async function cancelPayment(config, details) {
  try {
    await config.stripe.paymentIntents.cancel(details.paymentIntent);
    logEvent('warn', 'cancelled_after_declines', details);
  } catch (err) {
    // It has just been paid or is already cancelled.
    if (err?.code !== 'payment_intent_unexpected_state') throw err;
  }
}

function commonHeaders() {
  return {
    'Cache-Control': 'no-store',
    'Referrer-Policy': 'strict-origin',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Permissions-Policy': 'camera=(), geolocation=(), microphone=()',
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
      if (request.method === 'POST' && url.pathname === WEBHOOK_PATH) {
        return await handleWebhook(request, env);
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
