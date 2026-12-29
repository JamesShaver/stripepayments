// Prints a signed payment link for local testing, like the ones ResellerClub creates: npm run test-link
// Each link is a new order. Optional arguments: amount, currency, and the URL to return to.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';

const { RC_PAYMENT_GATEWAY_KEY: key } = existsSync('.dev.vars') ? parseEnv(readFileSync('.dev.vars', 'utf8')) : {};
if (!key) {
  console.error('Set RC_PAYMENT_GATEWAY_KEY in .dev.vars first. Any value will do for local testing.');
  process.exit(1);
}

const [amount = '10.00', currency = 'usd', redirecturl = 'https://httpbin.org/post'] = process.argv.slice(2);
// The signature covers these fields in exactly this order, followed by the key.
const order = {
  paymenttypeid: '1',
  transid: `TEST-${Date.now()}`,
  userid: '1',
  usertype: 'customer',
  transactiontype: 'invoice',
  invoiceids: '1',
  debitnoteids: '',
  description: 'Test order',
  sellingcurrencyamount: amount,
  accountingcurrencyamount: amount,
};
const checksum = createHash('md5').update([...Object.values(order), key].join('|')).digest('hex');
console.log(`http://localhost:8787/pay?${new URLSearchParams({
  ...order, checksum, resellerCurrency: currency, redirecturl,
})}`);
