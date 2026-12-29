# Changelog

## Unreleased

Security hardening. **This release has breaking changes: follow the upgrade steps before deploying.**

### Upgrade steps

Do steps 1 to 5 before sending customers to the new version. The README describes each setting.

Run `npm ci` first, because dependencies have changed.

1. Set the KV settings: `STRIPE_MODE` (`test` or `live`), `RC_CURRENCY`, `RC_ALLOWED_REDIRECT_HOSTS`, and
   `STRIPE_TEST_PUBLIC` or `STRIPE_LIVE_PUBLIC`. List hostnames only, without `https://`, and include the port if it
   isn't 443 (`panel.example.com,panel.example.com:8443`).
2. **Create new keys.** Secrets are no longer read from KV, and any key that was stored there should be replaced. Use a
   restricted Stripe key with PaymentIntents: Write and Charges: Read, and a new ResellerClub gateway key. Store them with
   `wrangler secret put` as `STRIPE_TEST_SECRET` or `STRIPE_LIVE_SECRET`, and `RC_PAYMENT_GATEWAY_KEY`.
3. Deploy, then add a Stripe webhook endpoint for `/webhook` with the events listed in the README. Store its signing
   secret as `STRIPE_TEST_WEBHOOK_SECRET` or `STRIPE_LIVE_WEBHOOK_SECRET`. No payments are accepted until this is set.
4. Optionally set up alerts by email, Slack or both, as described under "Alerts" in the README. Otherwise, check the
   Worker's logs for them.
5. Change the gateway URL in ResellerClub to your Worker's address followed by `/pay`, and only offer this gateway for
   the currency in `RC_CURRENCY`.
6. Delete the old copies from KV, for example
   `wrangler kv key delete --binding=kv --remote STRIPE_TEST_SECRET` and the same for `RC_PAYMENT_GATEWAY_KEY`. Then
   revoke the old keys.
7. Make a full payment in test mode before switching to live mode.

### Changed

- **Breaking:** the payment page is only served at `/pay`. Other paths return 404.
- **Breaking:** the Worker refuses to run if `STRIPE_MODE` is missing or doesn't match the Stripe keys, or if
  `RC_ALLOWED_REDIRECT_HOSTS` is missing or malformed.
- **Breaking:** requests must include `resellerCurrency`, and it must match `RC_CURRENCY`.
- **Breaking:** requests with a `|` in a signed field, such as the description, are rejected.
- **Breaking:** the Stripe secret key and ResellerClub key are read from Worker secrets instead of KV.
- **Breaking:** a Stripe webhook is required.
- **Breaking:** only card payments are accepted. Delayed methods such as bank debits are no longer offered.
- A payment can be reported to ResellerClub for up to 7 days after it was made.
- Updated the Stripe SDK from version 16 to 23, Stripe.js to the `endive` release, and the Workers compatibility date to
  2026-12-15. The `nodejs_compat` flag is no longer needed.
- The payment page no longer loads Bootstrap or images from other companies. Its look is slightly different.
- Stricter content security policy, and preview URLs are turned off.
- Plain HTTP requests are redirected to HTTPS or refused, except on localhost.
- Stripe failures return a retryable 503. Previously some were reported as "Payment not found".

### Fixed

- Each transaction has one payment, so reopening an old link can no longer charge a customer twice. Reopening the link of
  a paid order finishes it.
- Repeated requests for a paid order return the same signed response instead of a new one.
- Only payments created by this Worker can be reported as paid.
- Test payments are never reported as paid in live mode.
- Refunded, partly refunded and disputed payments are never reported as paid.
- If the card was charged but the order could not be completed, the page retries, then lets the customer finish
  the order without paying again.
- Redirect URLs are checked against the allowlist including the port.
- UGX and ISK amounts follow Stripe's rules. UGX was previously undercharged by a factor of 100.
- Malformed and oversized requests are rejected before any KV or Stripe call.
- Logs are structured and no longer contain Stripe client secrets.

### Added

- Optional branding: name, logo, colours, custom fonts and Stripe's Appearance API, through the `BRANDING` setting. See the
  README.
- `npm run test-link` and README steps for testing payments locally, without deploying.
- A clear message when Stripe's card form can't be loaded.
- Continuous integration (tests, build and dependency audit) and weekly Dependabot updates for npm and GitHub Actions.
- Alerts for payments that never reached ResellerClub, refunds of reported payments, and disputes. They are
  logged, and can optionally be sent by email, using Cloudflare Email Service, and to Slack.
- Rate limiting per IP address, and cancellation of a payment after 10 declined attempts.
- Automated tests using a mocked Stripe API: `npm test`.
