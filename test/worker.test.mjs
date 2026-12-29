// Runs the real Worker code with Stripe's API mocked. No network access or real keys.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import vm from 'node:vm';
import { inspect } from 'node:util';
import worker from '../src/worker.js';
import { toMinorUnits } from '../src/utils.js';

const GATEWAY_KEY = 'gateway_key_fake';
const SECRET = 'pi_abc_secret_xyz';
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

globalThis.fetch = async (url, init) => {
  stripeCalls.push({ url: String(url), body: new URLSearchParams(String(init.body || '')) });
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
  const data = {
    STRIPE_MODE: 'test',
    STRIPE_TEST_PUBLIC: 'pk_test_fake',
    STRIPE_TEST_SECRET: 'sk_test_fake',
    RC_PAYMENT_GATEWAY_KEY: GATEWAY_KEY,
    RC_CURRENCY: 'usd',
    RC_ALLOWED_REDIRECT_HOSTS: 'rc.example',
    ...overrides,
  };
  return { kv: { get: async (key) => { kvReads++; return data[key] ?? null; } } };
}

function makeIntent(overrides = {}) {
  return {
    id: 'pi_abc', object: 'payment_intent', client_secret: SECRET, status: 'succeeded', livemode: false,
    currency: 'usd', amount: 10000, amount_received: 10000,
    latest_charge: { id: 'ch_1', object: 'charge', refunded: false, amount_refunded: 0, disputed: false },
    metadata: {
      transid: 'T100', rc_sellingamount: '100.00', rc_accountingamount: '90.00',
      rc_redirecturl: 'https://rc.example/cb',
    },
    ...overrides,
  };
}

// Signs `order` the way ResellerClub does. `unsigned` overrides the parameters its checksum doesn't cover.
function payUrl({ order = {}, unsigned = {}, base = 'https://pay.test/pay' } = {}) {
  const fields = { ...ORDER, ...order };
  const query = {
    ...fields,
    redirecturl: 'https://rc.example/cb',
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
});

// --- Normal flow ---

test('a valid link serves the payment page for the right amount', async () => {
  const response = await pay();
  assert.equal(response.status, 200);
  assert.equal(stripeCalls[0].body.get('amount'), '10000');
  assert.equal(stripeCalls[0].body.get('currency'), 'usd');
  assert.match(response.headers.get('content-security-policy'), /form-action https:\/\/rc\.example;/);
});

test('a completed payment returns a correctly signed response', async () => {
  const response = await complete();
  assert.equal(response.status, 200);
  const { action, fields } = await response.json();
  assert.equal(action, 'https://rc.example/cb');
  assert.equal(fields.status, 'Y');
  assert.equal(fields.checksum, md5(`T100|100.00|90.00|Y|${fields.rkey}|${GATEWAY_KEY}`));
});

test('a changed amount or missing checksum is rejected', async () => {
  assert.equal((await pay({ unsigned: { sellingcurrencyamount: '1.00' } })).status, 403);
  assert.equal((await pay({ unsigned: { checksum: undefined } })).status, 403);
  assert.equal(stripeCalls.length, 0);
});

test('unpaid, underpaid and wrong-currency payments are not signed', async () => {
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
  stripeReply = () => [200, makeIntent({ livemode: true })];
  await assertNotSigned(await complete(), 409);

  const env = makeEnv({ STRIPE_MODE: 'live', STRIPE_LIVE_PUBLIC: 'pk_live_fake', STRIPE_LIVE_SECRET: 'rk_live_fake' });
  assert.equal((await complete({ env })).status, 200);
  stripeReply = () => [200, makeIntent({ livemode: false })];
  await assertNotSigned(await complete({ env }), 409);
});

test('a missing mode or mismatched keys stop the Worker', async () => {
  for (const overrides of [
    { STRIPE_MODE: null },
    { STRIPE_MODE: 'production' },
    { STRIPE_MODE: 'live' },
    { STRIPE_MODE: 'live', STRIPE_LIVE_PUBLIC: 'pk_test_x', STRIPE_LIVE_SECRET: 'sk_test_x' },
    { STRIPE_TEST_SECRET: 'sk_live_x' },
    { STRIPE_TEST_PUBLIC: 'pk_live_x' },
  ]) {
    assert.equal((await pay({}, makeEnv(overrides))).status, 500, JSON.stringify(overrides));
  }
  assert.equal(stripeCalls.length, 0);
});

// --- refunds and disputes ---

test('refunded, part-refunded and disputed payments are not signed', async () => {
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
  assert.equal(body.get('payment_method_types[0]'), 'card');
  assert.ok(![...body.keys()].some((k) => k.startsWith('automatic_payment_methods')));
});

// Runs the page's own script against a minimal fake DOM.
async function runPage({ confirm, replies }) {
  const html = await (await pay()).text();
  const script = html.match(/<script nonce="[^"]+">([\s\S]*?)<\/script>/)[1];
  const configJson = html.match(/id="payment-config">([\s\S]*?)<\/script>/)[1];
  const elements = {};
  const makeElement = () => ({
    textContent: '', disabled: false, children: [], classList: { add() {}, remove() {} },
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
    document,
    Stripe: () => ({
      elements: () => ({ create: () => ({ mount() {} }) }),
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
const signedReply = [200, { action: 'https://rc.example/cb', fields: { transid: 'T100', status: 'Y' } }];

test('the page retries a temporary failure by itself', async () => {
  const page = await runPage({ confirm: paid, replies: [[503, { error: 'later' }], [0], signedReply] });
  await page.click();
  assert.equal(page.confirms, 1);
  assert.equal(page.submitted?.action, 'https://rc.example/cb');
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

test('a missing, blank or malformed allowlist stops the Worker', async () => {
  for (const hosts of [null, '', ' , ', 'https://rc.example', 'rc.example;x']) {
    const env = makeEnv({ RC_ALLOWED_REDIRECT_HOSTS: hosts });
    assert.equal((await pay({}, env)).status, 500, String(hosts));
  }
});

test('only listed hosts and ports are accepted', async () => {
  for (const redirecturl of [
    'https://evil.test/', 'https://rc.example.evil.test/', 'https://rc.example:8443/', 'http://rc.example/',
    'https://a;sandbox;x/', 'https://user@rc.example/', 'javascript:alert(1)', '',
  ]) {
    assert.equal((await pay({ unsigned: { redirecturl } })).status, 400, redirecturl);
  }
  const env = makeEnv({ RC_ALLOWED_REDIRECT_HOSTS: 'other.example, RC.example:8443' });
  assert.equal((await pay({ unsigned: { redirecturl: 'https://rc.example:8443/x' } }, env)).status, 200);
  assert.equal((await pay({}, env)).status, 400);
});

test('the redirect is checked again before signing', async () => {
  const metadata = { ...makeIntent().metadata, rc_redirecturl: 'https://evil.test/' };
  stripeReply = () => [200, makeIntent({ metadata })];
  await assertNotSigned(await complete(), 409);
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
  await complete();
  assert.match(inspect(logs), /response_signed/);
});

test('logs never contain secrets', async () => {
  stripeReply = () => [400, { error: { type: 'invalid_request_error', message: SECRET, payment_intent: makeIntent() } }];
  await pay();
  await complete();
  stripeReply = () => [200, makeIntent()];
  await complete();
  await pay({}, makeEnv({ STRIPE_TEST_SECRET: 'sk_live_fake' }));
  const output = inspect(logs, { depth: 10 });
  assert.ok(logs.length >= 4);
  for (const secret of [SECRET, GATEWAY_KEY, 'sk_test_fake', 'sk_live_fake']) {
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
