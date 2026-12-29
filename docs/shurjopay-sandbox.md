# ShurjoPay sandbox integration (local testing only)

Status: **sandbox/local testing integration**. It is not a live payment provider, not a funds-holding
arrangement and not a paid entitlement. The production/legal payment-provider decision (X-FIN-01 /
M14-T01 / R6-01) stays unchanged and open; this document does not alter `PRODUCT_DECISIONS.md`.

This adapter now sits behind the provider-neutral boundary documented in
[`payment-architecture.md`](./payment-architecture.md). Provider onboarding rules are in
[`payment-provider-onboarding.md`](./payment-provider-onboarding.md) and the coupling/isolation map is in
[`payment-coupling-list.md`](./payment-coupling-list.md).

## 1. Boundary

- Only the public ShurjoPay **sandbox** endpoint is accepted: `https://sandbox.shurjopayment.com`.
- The server refuses the `SP_*` group in `NODE_ENV=production`; live credentials/endpoint are not supported
  by this integration. There is no live fallback.
- `SP_RETURN_URL` must point to localhost/127.0.0.1 (the local web return route).
- A verified sandbox payment is recorded only on `money_payment_intents` with `sandbox: true` and
  `realMoneyReceived: false`. It does **not** create a `money_funds` row, does **not** post to the ledger,
  does **not** issue an invoice, does **not** set `milestone.fundId`, and does **not** unlock milestone
  submission, releases, refunds, payouts or withdrawals. It is never shown as real money received.
- No funds holding/escrow, payouts, split settlement, withdrawals, subscriptions or live billing were
  added or changed.

## 2. Official SDK selected and compatibility notes

Selected: **`shurjopay@0.12.1`** (official shurjoPay Node.js plugin, published by shurjoMukhi Limited,
MIT, repository `shurjopay-plugins/sp-plugin-nodejs`).

Compatibility findings and how the adapter handles them:

- It is a CommonJS package exporting a factory; `import spFactory from "shurjopay"` works in this
  project's ESM/TypeScript/Node 22-26 runtime (verified by unit tests and a real sandbox call). A local
  ambient declaration (`src/modules/money/providers/shurjopay-sdk.d.ts`) types the small SDK surface; the
  package itself ships no TypeScript declarations.
- The SDK has no request timeouts, keeps mutable token state on an instance, and swallows authentication
  errors in one path. The adapter (`src/modules/money/providers/shurjopay.provider.ts`) creates a fresh
  SDK instance per operation, bounds every call with a timeout (bounded error reason, never raw errors),
  and never logs/returns credentials, tokens, checkout URLs or raw provider payloads.
- `shurjopay-js@0.1.3` was rejected: it expects a relative `../../shurjopay_config.js` import outside the
  package, is browser-oriented, and logs errors to the console; it is not usable in this server module.
- The official TypeScript plugin repository (`sp-plugin-typescript`) is not published as an npm package
  (copy-files style example), so it is not an official npm SDK here.
- The official SDK's declared production dependency graph is old (`axios ^0.24.0` with high advisories,
  and `mocha` mistakenly listed as a production dependency). `pnpm-workspace.yaml` overrides axios to the
  patched 1.22.0 line and mocha/tooling to patched versions; the SDK runtime never imports mocha. Audit
  before this change was 2 high (existing `extract-zip` via puppeteer tooling); after the overrides it is
  the same 2 high (no new advisories from ShurjoPay). Remove the overrides when the SDK updates.

## 3. Environment configuration

Add these to the ignored local `scopewise-server/.env` (never commit real values; `.env.example` has safe
placeholders):

| Variable        | Example / placeholder                             | Meaning                                                                    |
| --------------- | ------------------------------------------------- | -------------------------------------------------------------------------- |
| `SP_ENDPOINT`   | `https://sandbox.shurjopayment.com`               | Public sandbox API host; any other host is rejected                        |
| `SP_USERNAME`   | `sp_sandbox`                                      | Public sandbox username                                                    |
| `SP_PASSWORD`   | `<public sandbox credential>`                     | Public sandbox credential; do not commit or log                            |
| `SP_PREFIX`     | `NOK`                                             | Transaction prefix (official docs specify NOK)                             |
| `SP_RETURN_URL` | `http://localhost:5014/payments/return/shurjopay` | Local web return route (old `/payments/shurjopay/return` remains an alias) |

The complete group is optional: without it the API boots normally and payment endpoints answer 503
(`ShurjoPay sandbox is not configured`). A partial group fails boot with a validation message. The group
is rejected under `NODE_ENV=production`. Provider selection is provider-neutral: `PAYMENT_ENABLED_PROVIDERS`
and `PAYMENT_DEFAULT_PROVIDER` are validated by the same schema (see `payment-architecture.md`).

Production/local separation:

- Sandbox values live only in the developer's ignored `.env`; web/admin need no ShurjoPay credentials.
- The server validates the exact sandbox endpoint and rejects production use, so setting live-style values
  cannot silently activate a live payment configuration through these variables.
- `pnpm env:check` reports only safe booleans (including `shurjopaySandboxConfigured`) and never prints
  credential values.

## 4. Flow and endpoints

All payment endpoints are under `/api/v1/auth/market/...` via the existing customer BFF (no browser direct
API calls), authenticated as the project's client except the project payments read (either party):

1. **Start** — `POST /market/milestones/{id}/payments` (strict body `{ provider? }`, client role):
   - Eligibility: project is published with a hired agency, plan accepted, agreement locked by both
     parties, milestone is `in_progress` and unfunded, no existing `money_funds` row, and no verified/
     in-flight sandbox intent for the milestone. Wrong client/milestone is a 404.
   - The provider-neutral service resolves the requested/enabled provider through the registry; a durable
     `money_payment_intents` row is committed first (`initializing`), then the adapter is called **outside**
     any database transaction. On success the intent moves to `pending` with `providerOrderId` and the
     checkout URL; on provider failure it becomes `failed` with a bounded reason and the API answers 503. A
     repeated POST while pending returns the same intent/checkout URL without calling the provider again.
2. **Redirect** — the web UI navigates the browser to the returned `checkout_url` (ShurjoPay sandbox UI).
3. **Return** — ShurjoPay redirects the browser to `SP_RETURN_URL` with `?order_id=<sp_order_id>`
   (`/payments/return/shurjopay` in the web app; `/payments/shurjopay/return` is a compatibility alias). The
   provider-specific parser extracts only the locator; the generic page never trusts redirect parameters as
   success.
4. **Verify** — `POST /market/payments/verify` with `{ providerOrderId, provider? }` (generic route; the
   provider-qualified `/market/payments/{provider}/verify` remains available for compatibility). Client
   owner only, strict body; query params/extra fields cannot forge success. The server looks up the saved intent,
   checks the client and associated project/milestone/amount, calls the SDK verification API outside a
   transaction, and validates provider reference (`order_id`), merchant order (`customer_order_id`),
   `amount` (exact BDT minor units), `currency` (BDT), and status code. Results:
   - verified (`sp_code=1000` + success status): intent `verified` with bank reference/method, audit
     `money.payment_verified`; no fund/ledger/invoice/milestone change; `realMoneyReceived: false`.
   - failed/cancelled: intent terminal with audit `money.payment_failed` / `money.payment_cancelled`.
   - pending (`sp_code=1068`/initiated status): status stays pending; can be verified again later.
   - malformed/mismatched/unavailable/timeout: safe 400/503, no verified state, verification-failure audit
     where applicable; raw provider details/tokens are never exposed.
   - repeated terminal verification: returns the stored state without calling the provider again; a second
     attempt cannot create a second verified intent for the same milestone (partial unique `verifiedKey`).
5. **Read** — `GET /market/projects/{id}/payments` returns `providers` summaries (configured/default/
   capabilities), `defaultProviderId`, `agreementLocked` and intents for the project (checkout URL only to the
   client while pending; never to the other side).

Audit events: `money.payment_requested`, `money.payment_initiated`, `money.payment_verified`,
`money.payment_failed`, `money.payment_cancelled`, `money.payment_verification_failed` (metadata is a
bounded allow-list; no credentials/tokens/card data).

## 5. Local testing instructions

1. Start local MongoDB replica set and API/web using the existing workspace local scripts (`./start_server.sh`
   or `pnpm dev` in each repo).
2. Add the local `SP_*` values to `scopewise-server/.env`; run `pnpm env:check` (should report
   `shurjopaySandboxConfigured: true`). Do not put the credential in web/admin env or any committed file.
3. Sign in as a client with a hired project, accepted plan, locked agreement and first milestone
   `in_progress` (the existing marketplace journey reaches this state).
4. On `/projects` the milestone shows the **Sandbox payment testing only** panel. Click
   **Pay sandbox (test only)**; the browser redirects to the ShurjoPay sandbox checkout page.
5. Complete the sandbox checkout using the sandbox page's test controls (the sandbox page offers dummy
   card fields and the FAILED/SUCCESS simulation buttons; details are on the sandbox page itself). The
   browser is returned to `http://localhost:5014/payments/return/shurjopay?order_id=...` (or the old alias
   `/payments/shurjopay/return?order_id=...`).
6. The return page calls the server verification endpoint and shows **Sandbox payment verified — test
   only, no real money received**. The project page shows the same status and the milestone remains
   unfunded (submission still requires a real partner funding step; sandbox never unlocks it).
7. Automated tests (no network) cover the flow:
   - `tests/unit/shurjopay-provider.test.ts` — SDK config, request construction, response mapping,
     verification, mismatches/malformed/timeout/error, no credential leakage.
   - `tests/db/shurjopay-payment.db.test.ts` — initiate/duplicate, verify success/repeat, pending/failed/
     cancelled, mismatch/unavailable, forged params/IDOR/401/403/404, eligibility, business-record change,
     no fund/ledger/invoice and no milestone funding.
   - web `tests/unit/shurjopay-payment.test.tsx` — verified test-only wording, pending checkout link,
     missing/failed verification.
8. Run `pnpm verify`, `pnpm test:db` in server and `pnpm verify` in web.

## 6. Local callback limitation

ShurjoPay returns the customer by browser redirect to `SP_RETURN_URL`; it does not require a publicly
reachable server-to-server webhook for this flow. The local return URL works in the developer's own browser
without a tunnel or public hosting. If a future provider/staging flow requires an external webhook to reach
the server, that is an external-deployment task and is intentionally not solved here (no tunnel/hosting was
created). The sandbox return URL is intentionally restricted to localhost/127.0.0.1.

## 7. Verified sandbox observations (2026-12-20)

Performed directly against the public sandbox with the official `shurjopay@0.12.1` SDK; credentials,
tokens and checkout URLs were not printed or committed:

- Authentication: succeeded (`sp_code` `200`; token/store metadata present).
- Transaction prefixes: **both `NOK` and `SP`** created a sandbox checkout with `transactionStatus:
Initiated` and returned `sp_order_id` / `customer_order_id`. Official documentation specifies `NOK`;
  the local config uses `NOK`.
- Initiated-only verification: `sp_code` `1068`, `sp_message` `initiated`, transaction/bank status `null`
  (mapped to `pending`, not success).
- Completed dummy sandbox transaction (10.00 BDT, sandbox card fields + SUCCESS button): redirected to
  local return route with `order_id`; official SDK verification returned `sp_code` `1000`, `sp_message`
  `Success`, `transaction_status` `Success`, `bank_status` `Success`, `amount` `10.0000`, `currency` `BDT`,
  matching `order_id`/`customer_order_id`, plus bank reference and method (`Ebl Visa`). The adapter maps
  this to `verified`; the intent remains sandbox-only with `realMoneyReceived: false`.

- **Full local API + real sandbox end-to-end check (2026-12-20):** against a throwaway local MongoDB
  replica set, the real API routes created the sandbox payment (`200`, checkout host
  `sandbox.securepay.shurjopayment.com`), a headless browser completed the sandbox dummy transaction and
  was redirected to `http://localhost:5014/payments/shurjopay/return?order_id=...`, and
  `POST /market/payments/verify` (provider-qualified form also verified) returned `200` with `status: "verified"`, `sandbox: true`,
  `realMoneyReceived: false`, bank reference and method present. A repeated verification stayed
  `verified`; audits were exactly `money.payment_requested`, `money.payment_initiated`,
  `money.payment_verified`; `money_funds`, ledger entries and invoices stayed at **0** and the milestone's
  `fundId` stayed **null**. No credential, token or checkout URL was printed.
