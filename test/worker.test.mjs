// Runs the real Worker code with Stripe's API mocked. No network access or real keys.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { inspect } from 'node:util';
import Stripe from 'stripe';
import './cloudflare-stub.mjs';

// Loaded dynamically so that the stub is in place first.
const { default: worker, Order } = await import('../src/worker.js');
const { contrast, parseBranding } = await import('../src/branding.js');
const { toMinorUnits } = await import('../src/utils.js');

const GATEWAY_KEY = 'gateway_key_fake';
const SECRET = 'pi_abc_secret_xyz';
const WEBHOOK_SECRET = 'whsec_fake';
const ALERT_URL = 'https://alerts.test/hook';
const SIGNED = ['paymenttypeid', 'transid', 'userid', 'usertype', 'transactiontype', 'invoiceids',
  'debitnoteids', 'description', 'sellingcurrencyamount', 'accountingcurrencyamount'];
const ORDER = {
  paymenttypeid: '1', transid: 'T100', userid: '42', usertype: 'customer', transactiontype: 'invoice',
  invoiceids: '9', debitnoteids: '', description: 'Order',
  sellingcurrencyamount: '100.00', accountingcurrencyamount: '90.00',
};

const md5 = (s) => crypto.createHash('md5').update(s).digest('hex');

let stripeCalls;
let stripeReply;
let kvReads;
let logs;
let objects;
let alerts;
let alertStatus;
let emails;
let emailError;
let rateLimited;

globalThis.fetch = async (url, init) => {
  if (String(url) === ALERT_URL) {
    alerts.push(JSON.parse(init.body).text);
    return new Response('', { status: alertStatus });
  }
  stripeCalls.push({ method: init.method, url: String(url), body: new URLSearchParams(String(init.body || '')) });
  const [status, body] = stripeReply();
  return new Response(JSON.stringify(body), {
    status, headers: { 'content-type': 'application/json', 'request-id': 'req_1' },
  });
};
for (const level of ['log', 'warn', 'error']) {
  const original = console[level];
  console[level] = (...args) => (logs ? logs.push(args) : original(...args));
}

function makeEnv(overrides = {}) {
  const settings = {
    STRIPE_MODE: 'test',
    STRIPE_TEST_PUBLIC: 'pk_test_fake',
    RC_CURRENCY: 'usd',
  };
  const secrets = {
    STRIPE_TEST_SECRET: 'sk_test_fake',
    STRIPE_TEST_WEBHOOK_SECRET: WEBHOOK_SECRET,
    RC_PAYMENT_GATEWAY_KEY: GATEWAY_KEY,
  };
  for (const [key, value] of Object.entries(overrides)) {
    (/_SECRET$|_KEY$|^ALERT_WEBHOOK_URL$/.test(key) ? secrets : settings)[key] = value;
  }
  const env = {
    ...secrets,
    kv: { get: async (key) => { kvReads++; return settings[key] ?? null; } },
    ALERT_EMAIL: {
      send: async (email) => {
        emails.push(email);
        if (emailError) throw emailError;
      },
    },
    RATE_LIMITER: { limit: async () => ({ success: !rateLimited }) },
    ORDERS: {
      idFromName: (name) => name,
      get: (name) => {
        objects[name] ??= { data: {}, alarm: null };
        const saved = objects[name];
        const storage = {
          get: async (key) => structuredClone(saved.data[key]),
          put: async (key, value) => { saved.data[key] = structuredClone(value); },
          setAlarm: async (time) => { saved.alarm = time; },
          deleteAlarm: async () => { saved.alarm = null; },
        };
        // Cloudflare delivers no other request while storage is being used. Running calls one at a time models that.
        const target = new Order({ storage }, env);
        return new Proxy(target, {
          get: (_, method) => (method === 'then' ? undefined : (...args) => {
            const call = (saved.queue ?? Promise.resolve()).then(() => target[method](...args));
            saved.queue = call.catch(() => {});
            return call;
          }),
        });
      },
    },
  };
  return env;
}

// The record of the default order, as stored by the Worker.
const saved = (mode = 'test') => objects[`${mode}:T100`];

function saveOrder(mode = 'test') {
  objects[`${mode}:T100`] = {
    alarm: null,
    data: {
      order: {
        transid: 'T100', checksum: 'c'.repeat(32), paymentIntentId: 'pi_abc', amount: 10000, currency: 'usd',
        sellingAmount: '100.00', accountingAmount: '90.00',
      },
    },
  };
}

function makeIntent(overrides = {}) {
  return {
    id: 'pi_abc', object: 'payment_intent', client_secret: SECRET, status: 'succeeded', livemode: false,
    currency: 'usd', amount: 10000, amount_received: 10000,
    latest_charge: { id: 'ch_1', object: 'charge', refunded: false, amount_refunded: 0, disputed: false, created: Math.floor(Date.now() / 1000) },
    metadata: { transid: 'T100' },
    ...overrides,
  };
}

// Signs `order` the way ResellerClub does. `unsigned` overrides the parameters its checksum doesn't cover.
function payUrl({ order = {}, unsigned = {}, base = 'https://pay.test/pay' } = {}) {
  const fields = { ...ORDER, ...order };
  const query = {
    ...fields,
    redirecturl: 'https://payments.foundationapi.com/cb',
    resellerCurrency: 'USD',
    checksum: md5([...SIGNED.map((k) => fields[k]), GATEWAY_KEY].join('|')),
    ...unsigned,
  };
  for (const k of Object.keys(query)) if (query[k] === undefined) delete query[k];
  return `${base}?${new URLSearchParams(query)}`;
}

const pay = (options, env = makeEnv()) => worker.fetch(new Request(payUrl(options)), env);

function complete({ env = makeEnv(), body, headers = {} } = {}) {
  return worker.fetch(new Request('https://pay.test/complete', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: body ?? JSON.stringify({ payment_intent: 'pi_abc', client_secret: SECRET }),
  }), env);
}

async function webhook(type, object, { env = makeEnv(), id = 'evt_1', livemode = false, secret = WEBHOOK_SECRET } = {}) {
  const payload = JSON.stringify({ id, object: 'event', type, livemode, data: { object } });
  const signature = Stripe.webhooks.generateTestHeaderString({ payload, secret });
  return worker.fetch(new Request('https://pay.test/webhook', {
    method: 'POST', headers: { 'stripe-signature': signature }, body: payload,
  }), env);
}

async function assertNotSigned(response, status) {
  const text = await response.text();
  assert.equal(response.status, status, text);
  assert.ok(!text.includes('checksum'), 'response must not contain a signature');
}

beforeEach(() => {
  stripeCalls = [];
  kvReads = 0;
  logs = [];
  stripeReply = () => [200, makeIntent()];
  objects = {};
  alerts = [];
  alertStatus = 200;
  emails = [];
  emailError = null;
  rateLimited = false;
});

// --- Normal flow ---

test('a valid link serves the payment page for the right amount', async () => {
  const response = await pay();
  assert.equal(response.status, 200);
  assert.equal(stripeCalls[0].body.get('amount'), '10000');
  assert.equal(stripeCalls[0].body.get('currency'), 'usd');
  const csp = response.headers.get('content-security-policy');
  // A single host here would block ResellerClub's own redirect to the customer's control panel.
  assert.match(csp, /form-action https: http:;/);
  assert.ok(!csp.includes('unsafe-inline'));
  const html = await response.text();
  const loaded = [...html.matchAll(/(?:src|href)="(https?:[^"]+)"/g)].map((m) => new URL(m[1]).host);
  assert.deepEqual(loaded, ['js.stripe.com']);
});

test('a completed payment returns a correctly signed response', async () => {
  saveOrder();
  const response = await complete();
  assert.equal(response.status, 200);
  const { fields } = await response.json();
  assert.equal(fields.status, 'Y');
  assert.equal(fields.checksum, md5(`T100|100.00|90.00|Y|${fields.rkey}|${GATEWAY_KEY}`));
});

test('a changed amount or missing checksum is rejected', async () => {
  assert.equal((await pay({ unsigned: { sellingcurrencyamount: '1.00' } })).status, 403);
  assert.equal((await pay({ unsigned: { checksum: undefined } })).status, 403);
  assert.equal(stripeCalls.length, 0);
});

test('unpaid, underpaid and wrong-currency payments are not signed', async () => {
  saveOrder();
  for (const change of [
    { status: 'processing' }, { status: 'requires_payment_method' },
    { amount_received: 1 }, { amount: 1 }, { currency: 'jpy' },
  ]) {
    stripeReply = () => [200, makeIntent(change)];
    await assertNotSigned(await complete(), 409);
  }
});

test('a wrong client secret is rejected', async () => {
  const body = JSON.stringify({ payment_intent: 'pi_abc', client_secret: 'pi_abc_secret_no' });
  await assertNotSigned(await complete({ body }), 404);
});

test('page output is escaped', async () => {
  stripeReply = () => [200, makeIntent({ client_secret: '</script><script>alert(1)</script>' })];
  assert.ok(!(await (await pay()).text()).includes('<script>alert(1)'));
});

// --- test and live mode ---

test('a payment from the other Stripe mode is not signed', async () => {
  saveOrder();
  saveOrder('live');
  stripeReply = () => [200, makeIntent({ livemode: true })];
  await assertNotSigned(await complete(), 409);

  const env = makeEnv({ STRIPE_MODE: 'live', STRIPE_LIVE_PUBLIC: 'pk_live_fake', STRIPE_LIVE_SECRET: 'rk_live_fake', STRIPE_LIVE_WEBHOOK_SECRET: 'whsec_live' });
  assert.equal((await complete({ env })).status, 200);
  stripeReply = () => [200, makeIntent({ livemode: false })];
  await assertNotSigned(await complete({ env }), 409);
});

test('a missing mode or mismatched keys stop the Worker', async () => {
  for (const overrides of [
    { STRIPE_MODE: null },
    { STRIPE_MODE: 'production' },
    { STRIPE_MODE: 'live' },
    { STRIPE_MODE: 'live', STRIPE_LIVE_PUBLIC: 'pk_test_x', STRIPE_LIVE_SECRET: 'sk_test_x', STRIPE_LIVE_WEBHOOK_SECRET: 'whsec_live' },
    { STRIPE_TEST_SECRET: 'sk_live_x' },
    { STRIPE_TEST_PUBLIC: 'pk_live_x' },
    { STRIPE_TEST_SECRET: undefined },
    { STRIPE_TEST_WEBHOOK_SECRET: undefined },
    { RC_PAYMENT_GATEWAY_KEY: undefined },
  ]) {
    assert.equal((await pay({}, makeEnv(overrides))).status, 500, JSON.stringify(overrides));
  }
  assert.equal(stripeCalls.length, 0);
});

// --- refunds and disputes ---

test('refunded, part-refunded and disputed payments are not signed', async () => {
  saveOrder();
  const charge = makeIntent().latest_charge;
  for (const latest_charge of [
    { ...charge, refunded: true, amount_refunded: 10000 },
    { ...charge, amount_refunded: 1 },
    { ...charge, disputed: true },
    'ch_not_expanded',
    null,
  ]) {
    stripeReply = () => [200, makeIntent({ latest_charge })];
    await assertNotSigned(await complete(), 409);
  }
  assert.match(decodeURIComponent(stripeCalls[0].url), /expand\[0?\]=latest_charge/);
});

// --- payment methods and retry ---

test('only card payments are offered', async () => {
  await pay();
  const { body } = stripeCalls[0];
  assert.equal(body.get('allowed_payment_method_types[0]'), 'card');
  // Stripe rejects this older parameter since API version 2026-09-30.
  assert.ok(![...body.keys()].some((k) => k.startsWith('payment_method_types')));
  assert.ok(![...body.keys()].some((k) => k.startsWith('automatic_payment_methods')));
});

// Runs the page's own script against a minimal fake DOM.
async function runPage({ confirm, replies, elements: makeElements, branding, intent = { status: 'requires_payment_method' } }) {
  stripeReply = () => [200, makeIntent(intent)];
  const html = await (await pay({}, makeEnv({ BRANDING: branding }))).text();
  const script = html.match(/<script nonce="[^"]+">([\s\S]*?)<\/script>/)[1];
  const configJson = html.match(/id="payment-config">([\s\S]*?)<\/script>/)[1];
  const elements = {};
  const makeElement = () => ({
    textContent: '', disabled: false, children: [], hidden: true,
    addEventListener(type, fn) { this[type] = fn; },
    appendChild(child) { this.children.push(child); },
    submit() { page.submitted = this; },
  });
  const page = { confirms: 0, completes: 0, submitted: null, elements };
  const document = {
    getElementById: (id) => (elements[id] ??= makeElement()),
    createElement: makeElement,
    body: makeElement(),
  };
  document.getElementById('payment-config').textContent = configJson;
  vm.runInNewContext(script, {
    console: { error() {} },
    document,
    Stripe: () => ({
      elements: makeElements ?? (() => ({ create: () => ({ mount() {}, on() {} }) })),
      confirmPayment: async () => { page.confirms++; return confirm(); },
    }),
    fetch: async () => {
      const [status, body] = replies[Math.min(page.completes++, replies.length - 1)];
      if (status === 0) throw new Error('network down');
      return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status });
    },
    setTimeout: (fn) => setImmediate(fn),
  });
  // The page registered its handler with addEventListener('submit'), which the fake element stores as `submit`.
  page.click = () => elements['payment-form'].submit({ preventDefault() {} });
  return page;
}

const paid = () => ({ paymentIntent: { id: 'pi_abc', status: 'succeeded' } });
const signedReply = [200, { fields: { transid: 'T100', status: 'Y' } }];

test('the page retries a temporary failure by itself', async () => {
  const page = await runPage({ confirm: paid, replies: [[503, { error: 'later' }], [0], signedReply] });
  await page.click();
  assert.equal(page.confirms, 1);
  assert.equal(page.submitted?.action, 'https://payments.foundationapi.com/cb');
});

test('after a longer outage the button finishes the order without paying again', async () => {
  const replies = [[502, '<html>bad gateway</html>']];
  const page = await runPage({ confirm: paid, replies });
  await page.click();
  assert.equal(page.submitted, null);
  assert.equal(page.elements.submit.disabled, false);
  assert.match(page.elements['payment-message'].textContent, /not be charged again/);

  replies[0] = signedReply;
  await page.click();
  assert.equal(page.confirms, 1, 'the card must only be confirmed once');
  assert.ok(page.submitted);
});

test('a final rejection is shown and not retried', async () => {
  const page = await runPage({ confirm: paid, replies: [[409, { error: 'Payment could not be verified.' }]] });
  await page.click();
  assert.equal(page.completes, 1);
  assert.equal(page.elements.submit.disabled, true);
  assert.equal(page.elements['payment-message'].hidden, false);
  assert.equal(page.elements['payment-message'].textContent, 'Payment could not be verified.');
});

test('a declined card can be tried again, and an already-paid intent is finished', async () => {
  const outcomes = [
    { error: { message: 'Card declined' } },
    { error: { message: 'Already paid', payment_intent: { id: 'pi_abc', status: 'succeeded' } } },
  ];
  const page = await runPage({ confirm: () => outcomes.shift(), replies: [signedReply] });
  await page.click();
  assert.equal(page.elements.submit.disabled, false);
  assert.equal(page.completes, 0);
  await page.click();
  assert.ok(page.submitted);
});

// --- redirect target ---

test('only ResellerClub addresses are accepted, on the standard port', async () => {
  for (const redirecturl of [
    'https://evil.test/', 'https://payments.foundationapi.com.evil.test/', 'https://payments.foundationapi.com:8443/',
    'http://payments.foundationapi.com/', 'https://user@payments.foundationapi.com/', 'https://foundationapi.com/',
    'https://other.foundationapi.com/', 'https://a;sandbox;x/', 'javascript:alert(1)', '',
  ]) {
    assert.equal((await pay({ unsigned: { redirecturl } })).status, 400, redirecturl);
  }
  assert.equal(stripeCalls.length, 0);
  assert.match(inspect(logs), /redirect_host_rejected.*evil\.test/);
  assert.equal((await pay({ unsigned: { redirecturl: 'https://manage.resellerclub.com/cb' } })).status, 200);
});

test('the local testing address is refused when deployed or in live mode', async () => {
  const unsigned = { redirecturl: 'https://httpbin.org/post' };
  const base = 'http://localhost:8787/pay';
  assert.equal((await pay({ unsigned })).status, 400);
  const live = makeEnv({
    STRIPE_MODE: 'live', STRIPE_LIVE_PUBLIC: 'pk_live_fake', STRIPE_LIVE_SECRET: 'rk_live_fake', STRIPE_LIVE_WEBHOOK_SECRET: 'whsec_live',
  });
  assert.equal((await pay({ unsigned, base }, live)).status, 400);
  assert.equal((await pay({ unsigned, base })).status, 200);
});

// --- request fields ---

test('the currency must be present and match', async () => {
  assert.equal((await pay({ unsigned: { resellerCurrency: undefined } })).status, 400);
  assert.equal((await pay({ unsigned: { resellerCurrency: 'GBP' } })).status, 400);
});

test('fields cannot be shifted using the separator', async () => {
  const checksum = md5([...SIGNED.map((k) => ({ ...ORDER, description: 'foo|bar' })[k]), GATEWAY_KEY].join('|'));
  const shifted = {
    paymenttypeid: '1|T100', transid: '42', userid: 'customer', usertype: 'invoice', transactiontype: '9',
    invoiceids: '', debitnoteids: 'foo', description: 'bar',
  };
  assert.equal((await pay({ unsigned: { ...shifted, checksum } })).status, 400);
  assert.equal(stripeCalls.length, 0);
});

// --- amounts ---

test('amounts follow Stripe currency rules', () => {
  for (const [amount, currency, expected] of [
    ['12.99', 'usd', 1299], ['12', 'usd', 1200], ['0.001', 'usd', 1], ['12.991', 'usd', 1300],
    ['500', 'jpy', 500], ['500.5', 'jpy', 501],
    ['1.234', 'kwd', 1240], ['1.23', 'kwd', 1230],
    ['5', 'ugx', 500], ['5000', 'ugx', 500000], ['5.50', 'ugx', 600],
    ['5', 'isk', 500], ['5.50', 'isk', 600], ['5.001', 'isk', 600],
    ['0', 'usd', null], ['-1', 'usd', null], ['1e3', 'usd', null], ['', 'usd', null], ['1,000', 'usd', null],
    ['1000000', 'usd', null], [5, 'usd', null],
  ]) {
    assert.equal(toMinorUnits(amount, currency), expected, `${amount} ${currency}`);
  }
});

// --- cheap rejection ---

test('junk requests are rejected before using KV or Stripe', async () => {
  const body = JSON.stringify({ payment_intent: 'pi_junk', client_secret: SECRET });
  await assertNotSigned(await complete({ body }), 400);
  assert.equal((await pay({ unsigned: { checksum: 'nope' } })).status, 403);
  assert.equal(kvReads, 0);
  assert.equal(stripeCalls.length, 0);
});

test('oversized, malformed and non-JSON bodies are rejected', async () => {
  const big = JSON.stringify({ payment_intent: 'pi_abc', client_secret: SECRET, pad: 'x'.repeat(5000) });
  await assertNotSigned(await complete({ body: big }), 413);
  await assertNotSigned(await complete({ body: '{' }), 400);
  await assertNotSigned(await complete({ body: 'null' }), 400);
  await assertNotSigned(await complete({ headers: { 'content-type': 'text/plain' } }), 415);
  assert.equal(kvReads, 0);
});

// --- errors and logs ---

test('Stripe failures are retryable and logged, unknown payments are 404', async () => {
  stripeReply = () => [401, { error: { type: 'invalid_request_error', message: 'Invalid API Key' } }];
  await assertNotSigned(await complete(), 503);
  assert.ok(logs.length > 0);

  stripeReply = () => [404, { error: { type: 'invalid_request_error', code: 'resource_missing', message: 'No such' } }];
  await assertNotSigned(await complete(), 404);
});

test('rejected checksums and signed responses are logged', async () => {
  await pay({ unsigned: { sellingcurrencyamount: '1.00' } });
  assert.match(inspect(logs), /checksum_rejected/);
  logs = [];
  saveOrder();
  await complete();
  assert.match(inspect(logs), /response_signed/);
});

test('logs never contain secrets', async () => {
  saveOrder();
  stripeReply = () => [400, { error: { type: 'invalid_request_error', message: SECRET, payment_intent: makeIntent() } }];
  await pay();
  await complete();
  stripeReply = () => [200, makeIntent()];
  await complete();
  await pay({}, makeEnv({ STRIPE_TEST_SECRET: 'sk_live_fake' }));
  alertStatus = 500;
  await webhook('charge.dispute.created', { payment_intent: 'pi_abc' }, { env: makeEnv({ ALERT_WEBHOOK_URL: ALERT_URL }) });
  const output = inspect(logs, { depth: 10 });
  assert.ok(logs.length >= 4);
  for (const secret of [SECRET, GATEWAY_KEY, WEBHOOK_SECRET, ALERT_URL, 'sk_test_fake', 'sk_live_fake']) {
    assert.ok(!output.includes(secret), secret);
  }
});

// --- routing ---

test('plain HTTP is redirected or refused, except on localhost', async () => {
  const response = await pay({ base: 'http://pay.test/pay' });
  assert.equal(response.status, 308);
  assert.match(response.headers.get('location'), /^https:\/\/pay\.test\/pay\?/);
  assert.equal((await worker.fetch(new Request('http://pay.test/complete', { method: 'POST' }), makeEnv())).status, 403);
  assert.equal((await pay({ base: 'http://localhost:8787/pay' })).status, 200);
  assert.equal((await pay({ base: 'http://127.0.0.1:8787/pay' })).status, 200);
});

test('the payment page is only served at /pay', async () => {
  for (const path of ['/', '/any/path', '/pay/x', '/complete']) {
    assert.equal((await pay({ base: `https://pay.test${path}` })).status, 404, path);
  }
  assert.equal(stripeCalls.length, 0);
});

// --- One payment per transaction ---

const unpaid = { status: 'requires_payment_method' };

test('reopening a link reuses the same payment', async () => {
  stripeReply = () => [200, makeIntent(unpaid)];
  await pay();
  await pay();
  assert.deepEqual(stripeCalls.map((c) => c.method), ['POST', 'GET']);
  assert.match(stripeCalls[1].url, /payment_intents\/pi_abc$/);
});

test('simultaneous first requests end up on one payment', async () => {
  let created = 0;
  stripeReply = () => {
    const last = stripeCalls.at(-1);
    const id = last.method === 'POST' ? `pi_${++created}` : last.url.split('/').at(-1);
    return [200, makeIntent({ ...unpaid, id, client_secret: `${id}_secret_x` })];
  };
  const pages = await Promise.all([pay(), pay()].map(async (r) => (await r).text()));
  const [first, second] = pages.map((html) => html.match(/pi_\d_secret_x/)[0]);
  assert.equal(first, second);
});

test('a transaction whose signed details changed is refused', async () => {
  await pay();
  assert.equal((await pay({ order: { sellingcurrencyamount: '50.00' } })).status, 409);
  assert.equal((await pay()).status, 200);
});

test('a cancelled payment is not offered again', async () => {
  stripeReply = () => [200, makeIntent({ status: 'canceled' })];
  assert.equal((await pay()).status, 409);
});

test('each opening returns to its own validated URL', async () => {
  assert.match(await (await pay()).text(), /"returnUrl":"https:\/\/payments\.foundationapi\.com\/cb"/);
  const other = await pay({ unsigned: { redirecturl: 'https://payments.foundationapi.com/other' } });
  assert.equal(other.status, 200);
  assert.match(await other.text(), /"returnUrl":"https:\/\/payments\.foundationapi\.com\/other"/);
});

test('reopening a paid link finishes the order without asking for a card', async () => {
  const page = await runPage({ intent: {}, confirm: () => assert.fail('must not confirm'), replies: [signedReply] });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(page.confirms, 0);
  assert.equal(page.submitted?.action, 'https://payments.foundationapi.com/cb');
});

// --- Signing ---

test('repeated requests get the identical signed response', async () => {
  saveOrder();
  const [a, b, c] = await Promise.all([complete(), complete(), complete()]);
  const first = await a.json();
  assert.deepEqual(await b.json(), first);
  assert.deepEqual(await c.json(), first);
});

test('a payment this Worker did not create is not signed', async () => {
  await assertNotSigned(await complete(), 404);
  saveOrder();
  saved().data.order.paymentIntentId = 'pi_other';
  await assertNotSigned(await complete(), 404);
  stripeReply = () => [200, makeIntent({ metadata: {} })];
  await assertNotSigned(await complete(), 404);
});

test('a payment older than seven days is not signed', async () => {
  saveOrder();
  const day = 24 * 60 * 60;
  const paidAgo = (seconds) => ({
    latest_charge: { ...makeIntent().latest_charge, created: Math.floor(Date.now() / 1000) - seconds },
  });
  stripeReply = () => [200, makeIntent(paidAgo(8 * day))];
  await assertNotSigned(await complete(), 409);
  stripeReply = () => [200, makeIntent({ latest_charge: { ...makeIntent().latest_charge, created: undefined } })];
  await assertNotSigned(await complete(), 409);
  stripeReply = () => [200, makeIntent(paidAgo(6 * day))];
  assert.equal((await complete()).status, 200);
});

// --- Webhook and alerts ---

const alertEnv = () => makeEnv({ ALERT_WEBHOOK_URL: ALERT_URL });
const fireAlarm = (env) => env.ORDERS.get('test:T100').alarm();

test('webhook events with a bad or missing signature are rejected', async () => {
  saveOrder();
  assert.equal((await webhook('payment_intent.succeeded', makeIntent(), { secret: 'whsec_wrong' })).status, 400);
  const unsigned = new Request('https://pay.test/webhook', { method: 'POST', body: '{}' });
  assert.equal((await worker.fetch(unsigned, makeEnv())).status, 400);
  assert.equal(saved().data.order.paidAt, undefined);
});

test('a paid order that is never reported raises an alert', async () => {
  saveOrder();
  const env = alertEnv();
  assert.equal((await webhook('payment_intent.succeeded', makeIntent(), { env })).status, 200);
  const { alarm } = saved();
  assert.ok(alarm > Date.now() + 14 * 60 * 1000);

  await webhook('payment_intent.succeeded', makeIntent(), { env });
  assert.equal(saved().alarm, alarm, 'a repeated event must not postpone the alert');

  await fireAlarm(env);
  assert.equal(alerts.length, 1);
  assert.match(alerts[0], /T100/);
  assert.match(inspect(logs), /paid_not_reported/);

  alertStatus = 500;
  await assert.rejects(fireAlarm(env), 'a failed delivery must be retried');
});

test('a reported or refunded order raises no unreported-payment alert', async () => {
  for (const finish of [
    () => complete(),
    () => webhook('charge.refunded', { payment_intent: 'pi_abc' }),
  ]) {
    for (const finishFirst of [true, false]) {
      saveOrder();
      if (finishFirst) await finish();
      await webhook('payment_intent.succeeded', makeIntent());
      if (!finishFirst) await finish();
      assert.equal(saved().alarm, null);
      const env = alertEnv();
      await fireAlarm(env);
      assert.equal(alerts.length, 0);
    }
  }
});

test('refunds after reporting and all disputes raise an alert', async () => {
  saveOrder();
  const env = alertEnv();
  await webhook('charge.refunded', { payment_intent: 'pi_abc' }, { env });
  assert.equal(alerts.length, 0);

  saveOrder();
  await complete({ env });
  await webhook('charge.refunded', { payment_intent: 'pi_abc' }, { env });
  assert.match(alerts[0], /refunded/);
  await webhook('charge.dispute.created', { payment_intent: 'pi_abc' }, { env });
  assert.match(alerts[1], /disputed/);

  alertStatus = 500;
  const failed = await webhook('charge.dispute.created', { payment_intent: 'pi_abc' }, { env });
  assert.equal(failed.status, 503, 'Stripe must send the event again');
});

test('a thin event is refused with a message that says why', async () => {
  const payload = JSON.stringify({ id: 'evt_1', object: 'v2.core.event', type: 'v1.charge.refunded', livemode: false });
  const send = async (secret) => worker.fetch(new Request('https://pay.example/webhook', {
    method: 'POST',
    body: payload,
    headers: { 'Stripe-Signature': await Stripe.webhooks.generateTestHeaderStringAsync({ payload, secret }) },
  }), makeEnv());
  const response = await send(WEBHOOK_SECRET);
  assert.equal(response.status, 400);
  assert.match(await response.text(), /snapshot/);
  assert.match(inspect(logs), /webhook_rejected.*snapshot/);
  assert.equal((await send('whsec_wrong')).status, 400);
});

test('a disputed order never asks the merchant to approve it', async () => {
  for (const disputeFirst of [true, false]) {
    saveOrder();
    alerts = [];
    const env = alertEnv();
    const dispute = () => webhook('charge.dispute.created', { payment_intent: 'pi_abc' }, { env });
    if (disputeFirst) await dispute();
    await webhook('payment_intent.succeeded', makeIntent(), { env });
    if (!disputeFirst) await dispute();
    assert.equal(saved().alarm, null);
    await fireAlarm(env);
    assert.equal(alerts.length, 1);
    assert.match(alerts[0], /disputed/);
  }
});

test('alerts are sent by email', async () => {
  const addresses = { ALERT_EMAIL_TO: 'owner@example.com', ALERT_EMAIL_FROM: 'alerts@example.com' };
  const dispute = (env) => webhook('charge.dispute.created', { payment_intent: 'pi_abc' }, { env });
  saveOrder();
  assert.equal((await dispute(makeEnv(addresses))).status, 200);
  assert.equal(emails[0].to, 'owner@example.com');
  assert.equal(emails[0].from, 'alerts@example.com');
  assert.equal(emails[0].subject, '[TEST] Customer disputed a payment');
  assert.match(emails[0].text, /transid: T100\npaymentIntent: pi_abc/);

  // One working channel is enough: trying again would repeat the alert there.
  emailError = Object.assign(new Error('owner@example.com refused'), { code: 'E_RECIPIENT_PLAN_RESTRICTED' });
  logs = [];
  assert.equal((await dispute(makeEnv({ ...addresses, ALERT_WEBHOOK_URL: ALERT_URL }))).status, 200);
  assert.equal(alerts.length, 1);
  assert.match(inspect(logs), /E_RECIPIENT_PLAN_RESTRICTED/);
  assert.ok(!inspect(logs).includes('owner@example.com'));

  assert.equal((await dispute(makeEnv(addresses))).status, 503);
  emailError = null;
  assert.equal((await dispute(makeEnv({ ALERT_EMAIL_TO: 'owner@example.com' }))).status, 503);
  for (const [key, value] of [
    ['ALERT_EMAIL_TO', ' '], ['ALERT_EMAIL_TO', 'example.com'], ['ALERT_EMAIL_FROM', '\n'],
    ['ALERT_EMAIL_FROM', 'Alerts <alerts@example.com>'], ['ALERT_EMAIL_TO', 'a@example.com, b@example.com'],
  ]) {
    logs = [];
    assert.equal((await dispute(makeEnv({ ...addresses, [key]: value }))).status, 503, value);
    assert.match(inspect(logs), new RegExp(`${key} is not a valid address`));
  }
  emails = [];
  assert.equal((await dispute(makeEnv({ ...addresses, ALERT_EMAIL_TO: ' owner@example.com\r\n' }))).status, 200);
  assert.equal(emails[0].to, 'owner@example.com');
  const env = makeEnv(addresses);
  delete env.ALERT_EMAIL;
  assert.equal((await dispute(env)).status, 503);
});

test('events for other payments or the other mode are ignored', async () => {
  saveOrder();
  const env = alertEnv();
  const other = makeIntent({ id: 'pi_other' });
  stripeReply = () => [200, other];
  for (const response of [
    await webhook('payment_intent.succeeded', other, { env }),
    await webhook('payment_intent.succeeded', makeIntent({ metadata: {} }), { env }),
    await webhook('payment_intent.succeeded', makeIntent(), { env, livemode: true }),
    await webhook('charge.dispute.created', { payment_intent: 'pi_other' }, { env }),
    await webhook('charge.dispute.created', { payment_intent: null }, { env }),
    await webhook('customer.created', { id: 'cus_1' }, { env }),
  ]) assert.equal(response.status, 200);
  assert.equal(saved().alarm, null);
  assert.equal(alerts.length, 0);
});

test('a payment is cancelled after ten declines, counting each event once', async () => {
  saveOrder();
  const cancels = () => stripeCalls.filter((c) => c.url.endsWith('/pi_abc/cancel')).length;
  const decline = (id) => webhook('payment_intent.payment_failed', makeIntent(), { id });
  for (let i = 0; i < 9; i++) await decline(`evt_${i}`);
  await decline('evt_0');
  assert.equal(cancels(), 0);
  await decline('evt_9');
  assert.equal(cancels(), 1);

  stripeReply = () => [400, { error: { type: 'invalid_request_error', code: 'payment_intent_unexpected_state' } }];
  assert.equal((await decline('evt_10')).status, 200);
});

// --- Local testing ---

test('npm run test-link creates a link that the Worker accepts', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'test-link-'));
  try {
    writeFileSync(join(folder, '.dev.vars'), `RC_PAYMENT_GATEWAY_KEY=${GATEWAY_KEY}\r\n`);
    const script = fileURLToPath(new URL('../scripts/test-link.mjs', import.meta.url));
    const link = execFileSync(process.execPath, [script, '12.50'], { cwd: folder, encoding: 'utf8' }).trim();
    const response = await worker.fetch(new Request(link), makeEnv());
    assert.equal(response.status, 200);
    assert.equal(stripeCalls[0].body.get('amount'), '1250');
  } finally {
    rmSync(folder, { recursive: true });
  }
});

// --- Rate limiting ---

test('rate-limited requests are refused before using KV or Stripe', async () => {
  rateLimited = true;
  assert.equal((await pay()).status, 429);
  await assertNotSigned(await complete(), 429);
  assert.equal(kvReads, 0);
  assert.equal(stripeCalls.length, 0);
});

// --- Branding ---

const brandedPage = async (branding) => {
  const env = makeEnv({ BRANDING: typeof branding === 'string' ? branding : JSON.stringify(branding) });
  const response = await pay({}, env);
  assert.equal(response.status, 200);
  return { html: await response.text(), csp: response.headers.get('content-security-policy') };
};

test('the example branding files are valid', () => {
  for (const name of ['branding.example.json', 'branding.night.example.json']) {
    const example = readFileSync(new URL(`../${name}`, import.meta.url), 'utf8');
    assert.deepEqual(parseBranding(example).problems, [], name);
  }
});

test('branding styles the page and is passed to Stripe', async () => {
  const { html, csp } = await brandedPage({
    businessName: 'Tom & Co',
    logoUrl: 'https://cdn.example.com/logo.svg?v=2',
    supportUrl: 'mailto:help@example.com',
    buttonText: 'Complete order',
    pageBackground: '#fafafa',
    appearance: { theme: 'flat', variables: { colorPrimary: '#5b21b6', spacingUnit: '5px' }, rules: { '.Input': { color: 'red' } } },
  });
  assert.match(html, /<title>Pay Tom &amp; Co<\/title>/);
  assert.match(html, /<img src="https:\/\/cdn\.example\.com\/logo\.svg\?v=2" alt="Tom &amp; Co">/);
  assert.match(html, /href="mailto:help@example\.com"/);
  assert.match(html, />Complete order</);
  assert.match(html, /background: #5b21b6; color: #ffffff/);
  assert.match(csp, /img-src [^;]* https:\/\/cdn\.example\.com\/logo\.svg;/);
  const { appearance } = JSON.parse(html.match(/id="payment-config">([\s\S]*?)<\/script>/)[1]);
  assert.equal(appearance.theme, 'flat');
  assert.deepEqual(appearance.variables, { colorPrimary: '#5b21b6', spacingUnit: '5px', colorText: '#30313d' });
  assert.deepEqual(appearance.rules, { '.Input': { color: 'red' } });
});

test('fonts load on the page and only their own addresses are allowed', async () => {
  const { html, csp } = await brandedPage({
    fonts: [
      { cssSrc: 'https://fonts.googleapis.com/css2?family=Inter:wght@400;600&display=swap' },
      { family: 'Brand Sans', src: 'url("https://cdn.example.com/brand.woff2")', weight: '400 700' },
    ],
    appearance: { variables: { fontFamily: '"Brand Sans", Inter, sans-serif' } },
  });
  assert.match(html, /@font-face \{ font-family: "Brand Sans"; src: url\(https:\/\/cdn\.example\.com\/brand\.woff2\); font-weight: 400 700;/);
  assert.match(html, /font-family: "Brand Sans", Inter, sans-serif/);
  assert.match(html, /<link rel="stylesheet" href="https:\/\/fonts\.googleapis\.com\/css2\?family=/);
  assert.match(csp, /style-src 'nonce-\w+' https:\/\/fonts\.googleapis\.com\/css2;/);
  assert.match(csp, /connect-src [^;]* https:\/\/fonts\.googleapis\.com\/css2;/);
  assert.match(csp, /font-src https:\/\/cdn\.example\.com\/brand\.woff2 https:\/\/fonts\.gstatic\.com;/);
});

test('broken branding falls back to the default look and is logged', async () => {
  const strip = (html) => html.replace(/nonce="\w+"/g, '');
  const normal = strip(await (await pay()).text());
  for (const branding of ['{', '[]', 'null', '"x"', 'x'.repeat(20001)]) {
    logs = [];
    assert.equal(strip((await brandedPage(branding)).html), normal);
    assert.match(inspect(logs), /branding_invalid/);
  }
  const env = makeEnv();
  const { get } = env.kv;
  env.kv.get = async (key) => { if (key === 'BRANDING') throw new Error('KV down'); return get(key); };
  assert.equal((await pay({}, env)).status, 200);
});

test('branding cannot inject markup, CSS or policy directives', async () => {
  const attacks = [
    '</style><script>alert(1)</script>', 'red; } body { display: none', '#fff; background: url(https://evil.test)',
    'x"; } * { color: red', "x'), url(https://evil.test", 'https://evil.test/a;script-src *', 'javascript:alert(1)',
    'https://evil.test/"onerror="alert(1)', 'url(https://evil.test/x) format("a"); } * { color: red', 'a\\', '\n}',
  ];
  const clean = (await brandedPage({ appearance: {} })).html.match(/<style[^>]*>([\s\S]*?)<\/style>/)[1];
  for (const x of attacks) {
    const { html, csp } = await brandedPage({
      logoUrl: x, supportUrl: x, pageBackground: x, cardBackground: x, headerBackground: x,
      fonts: [{ cssSrc: x }, { family: x, src: 'url(https://ok.test/a.woff2)' }, { family: 'a', src: x },
        { family: 'a', src: `url(${x})` }, { family: 'a', src: 'url(https://ok.test/a.woff2)', weight: x }],
      appearance: {
        theme: x,
        variables: {
          colorPrimary: x, colorText: x, buttonColorBackground: x, buttonColorText: x,
          borderRadius: x, buttonBorderRadius: x, fontSizeBase: x, fontFamily: x,
        },
      },
      businessName: x, buttonText: x,
    });
    assert.equal(html.match(/<style[^>]*>([\s\S]*?)<\/style>/)[1], clean, x);
    assert.equal(html.match(/<script/g).length, 3, x);
    assert.ok(!csp.includes('evil.test'), x);
    assert.equal(csp.match(/script-src/g).length, 1);
    // Everything branding adds to the markup comes before the JSON settings block.
    const end = html.indexOf('<script type="application/json"');
    assert.ok(end > html.indexOf('</main>'));
    assert.ok(!/"onerror=|href="javascript/.test(html.slice(0, end)), x);
  }
});

test('stylesheets from any other site need an integrity hash', async () => {
  const integrity = `sha384-${'A'.repeat(64)}`;
  const cssSrc = 'https://cdn.jsdelivr.net/npm/@fontsource/inter@5.0.0/400.css';
  for (const font of [
    { cssSrc }, { cssSrc, integrity: 'sha384-short' }, { cssSrc, integrity: `${integrity}" onload="alert(1)` },
    { cssSrc: cssSrc.replace('https', 'http'), integrity },
    { cssSrc: 'https://fonts.googleapis.com.evil.test/css2' }, { cssSrc: 'https://fonts.googleapis.com/other' },
  ]) {
    const { branding, problems } = parseBranding(JSON.stringify({ fonts: [font] }));
    assert.deepEqual(branding.fonts, [], JSON.stringify(font));
    assert.equal(problems.length, 1);
  }

  const { html, csp } = await brandedPage({ fonts: [{ cssSrc, integrity }] });
  assert.ok(html.includes(`<link rel="stylesheet" href="${cssSrc}" integrity="${integrity}" crossorigin="anonymous">`));
  assert.ok(csp.includes(`${cssSrc};`));
  assert.match(csp, /font-src https:\/\/cdn\.jsdelivr\.net;/);
  const { fonts } = JSON.parse(html.match(/id="payment-config">([\s\S]*?)<\/script>/)[1]);
  assert.deepEqual(fonts, [{ cssSrc }]);
});

test('unreadable colours are reported, and automatic text colours are readable', () => {
  const check = (branding) => parseBranding(JSON.stringify(branding));
  assert.equal(Math.round(contrast('#000', '#ffffff')), 21);
  assert.match(check({ appearance: { variables: { colorText: '#eeeeee' } } }).problems.join(), /colorText: hard to read/);
  assert.match(check({ appearance: { variables: { colorPrimary: '#ffff00', buttonColorText: '#ffffff' } } }).problems.join(), /buttonColorText/);
  for (const colorPrimary of ['#ffff00', '#000000', '#777777', '#5b21b6', '#ff6600']) {
    const { branding: { style } } = check({ appearance: { variables: { colorPrimary } } });
    assert.ok(contrast(style.buttonText, style.buttonBackground) >= 4.5, colorPrimary);
  }
  for (const theme of ['stripe', 'flat', 'night']) assert.deepEqual(check({ appearance: { theme } }).problems, []);
});

test('the card form still loads if Stripe rejects the branding', async () => {
  const attempts = [];
  const page = await runPage({
    confirm: paid,
    replies: [signedReply],
    branding: '{"businessName":"X"}',
    elements: (options) => {
      attempts.push(options);
      if (options.appearance) throw new Error('Invalid appearance');
      return { create: () => ({ mount() {}, on() {} }) };
    },
  });
  assert.equal(attempts.length, 2);
  await page.click();
  assert.ok(page.submitted);
});

test('a card form that fails to load shows a message', async () => {
  let fail;
  const elements = () => ({ create: () => ({ mount() {}, on(_, fn) { fail = fn; } }) });
  const page = await runPage({ confirm: paid, replies: [signedReply], elements });
  fail();
  assert.match(page.elements['payment-message'].textContent, /could not be loaded/);
});

test('appearance values of the wrong type are left out', () => {
  const { branding, problems } = parseBranding(JSON.stringify({
    appearance: { variables: { colorDanger: {}, spacingUnit: 4, iconColor: '#fff' }, rules: { '.Tab': 'red', '.Input': { color: null }, '.Label': { color: 'red' } } },
  }));
  assert.equal(problems.length, 4);
  assert.deepEqual(Object.keys(branding.appearance.variables).sort(), ['colorPrimary', 'colorText', 'iconColor']);
  assert.deepEqual(branding.appearance.rules, { '.Label': { color: 'red' } });
});
