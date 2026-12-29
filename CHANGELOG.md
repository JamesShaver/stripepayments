# Changelog

## Unreleased

Security hardening. **This release has breaking changes: follow the upgrade steps before deploying.**

### Upgrade steps

1. Set the new required `STRIPE_MODE` setting to `test` or `live`:
   `wrangler kv key put --binding=kv --remote STRIPE_MODE "test"`
2. For live mode, store your live keys as `STRIPE_LIVE_PUBLIC` and `STRIPE_LIVE_SECRET`. Test keys keep their
   existing names, `STRIPE_TEST_PUBLIC` and `STRIPE_TEST_SECRET`.
3. Make sure `RC_ALLOWED_REDIRECT_HOSTS` is set. It is now required. List hostnames only, without `https://`, and
   include the port if it isn't 443 (`panel.example.com,panel.example.com:8443`).
4. Change the gateway URL in ResellerClub to your Worker's address followed by `/pay`.
5. Only offer this gateway for the currency in `RC_CURRENCY`.
6. If you use a restricted Stripe key, it must be able to create and read PaymentIntents and read Charges.
7. Make a full payment in test mode before switching to live mode.

### Changed

- **Breaking:** the payment page is only served at `/pay`. Other paths return 404.
- **Breaking:** the Worker refuses to run if `STRIPE_MODE` is missing or doesn't match the Stripe keys, or if
  `RC_ALLOWED_REDIRECT_HOSTS` is missing or malformed.
- **Breaking:** requests must include `resellerCurrency`, and it must match `RC_CURRENCY`.
- **Breaking:** requests with a `|` in a signed field, such as the description, are rejected.
- **Breaking:** only card payments are accepted. Delayed methods such as bank debits are no longer offered.
- Plain HTTP requests are redirected to HTTPS or refused, except on localhost.
- Stripe failures return a retryable 503. Previously some were reported as "Payment not found".

### Fixed

- Test payments are never reported as paid in live mode.
- Refunded, partly refunded and disputed payments are never reported as paid.
- If the card was charged but the order could not be completed, the page retries, then lets the customer finish
  the order without paying again.
- Redirect URLs are checked against the allowlist including the port.
- UGX and ISK amounts follow Stripe's rules. UGX was previously undercharged by a factor of 100.
- Malformed and oversized requests are rejected before any KV or Stripe call.
- Logs are structured and no longer contain Stripe client secrets.

### Added

- Automated tests using a mocked Stripe API: `npm test`.
