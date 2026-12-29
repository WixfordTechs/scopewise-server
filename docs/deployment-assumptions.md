# Deployment and processor assumptions (M0-T10, M2-T14)

Written 2026-12-17 from the owner's decisions X-OPS-01 and N-LEG-02 (both approved 2026-12-15). It records
what is decided so every later document and the privacy copy start from the same facts. It does not choose a
provider the owner has not chosen. `TBC` means the owner fills it from the vendor dashboard before production.

## Topology (X-OPS-01)

| Item              | Decision                                                                                                                                                                                       |
| ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Database          | Managed MongoDB (Atlas), replica set (needed for transactions, idempotency and audit)                                                                                                          |
| Application       | One app VPS running the server, web and admin behind a reverse proxy                                                                                                                           |
| Region            | Singapore for the database and the app server                                                                                                                                                  |
| Environments      | `production` and `staging`, separate databases and separate secrets                                                                                                                            |
| Secrets           | Hosting provider's secret manager or encrypted CI variables; never a `.env` on the server                                                                                                      |
| Backups           | Kept 30 days, encrypted with a separately held key; RPO 24 h, RTO 4 h                                                                                                                          |
| Production access | Owner only (later named operators), behind SSO and 2FA, audited                                                                                                                                |
| Proxy trust       | Set `TRUST_PROXY` to the real hop count; see `hosting-and-proxies.md`. Web and admin read the visitor address from the platform's header, so the platform must overwrite it                    |
| Malware scanning  | ClamAV (`clamd`) on the app VPS or a private sidecar in Singapore, reached over a local socket or private TCP; own infrastructure, not a third-party processor (X-FILE-01, decided 2026-12-19) |

Local development stays on the ports in `local-development.md` with a throwaway or in-memory database.

## Processors (N-LEG-02)

The privacy policy lists these. Regions marked `TBC` are placeholders until the owner reads them from each
vendor dashboard; the demo privacy text (`pnpm seed:legal-demo`) does not name regions.

| Processor       | Used for                                                                                                           | Region    | Status                                  |
| --------------- | ------------------------------------------------------------------------------------------------------------------ | --------- | --------------------------------------- |
| MongoDB Atlas   | Database                                                                                                           | Singapore | Decided                                 |
| App VPS         | Server, web, admin                                                                                                 | Singapore | Decided (provider to name)              |
| Cloudinary      | Verification documents and files (X-FILE-02)                                                                       | TBC       | Kept; region to confirm                 |
| SMTP provider   | Account and notification email                                                                                     | TBC       | Provider to name                        |
| AI provider     | Estimate mapping (OpenAI-compatible, `AI_BASE_URL`, `AI_API_KEY`, `AI_MODEL`; no training on client data, X-AI-02) | TBC       | Chosen through the environment          |
| Payment partner | Holding and releasing milestone money (X-FIN-01)                                                                   | TBC       | **Not chosen** (owner decision pending) |
| Firebase        | Google sign-in token check, if enabled (`src/config/firebase.ts`)                                                  | TBC       | Confirm it is used                      |

## Launch checklist hooks

- Fill every `TBC` region and update the privacy text.
- Set the production secrets listed in `environment-and-secrets.md`.
- Configure `CLAMD_SOCKET` or `CLAMD_HOST`/`CLAMD_PORT` on the app server, and keep `clamd` + `freshclam` running; without a scanner every upload answers 503 (X-FILE-01).
- Confirm the proxy replaces the client-address headers.
- Run a backup restore drill before launch (plan R8-09).
