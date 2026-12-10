# Authentication and RBAC — Approval Gaps

Legend: see [README.md](./README.md). **Everything here is SECURITY APPROVAL REQUIRED.** No authentication,
session, token, cookie, role, permission or moderation behaviour may be implemented until the rows below are
`APPROVED` by an identified authority.

## 1. Current state (VERIFIED)

| Fact                                                                                                                                                                                 | Evidence                                                                                                     |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------ |
| `src/modules/auth/**` (routes, controller, service, repository, validation, model) are **0-byte files**                                                                              | `wc -l` → 0 for all six                                                                                      |
| No password-hashing, JWT, cookie-parser or session dependency                                                                                                                        | `docs/authentication-and-rbac-proposal.md` §1; re-confirmed `package.json` has none of these as product code |
| `RequestContextStore.userId` exists but nothing sets it                                                                                                                              | proposal §1                                                                                                  |
| Logger already redacts `authorization`, `cookie`, tokens, passwords, secrets                                                                                                         | proposal §1                                                                                                  |
| OpenAPI declares `bearerAuth` with no authenticated endpoint                                                                                                                         | `openapi.document.ts`                                                                                        |
| Firebase Admin is configured for **FCM push only**, not Firebase Auth                                                                                                                | `src/config/firebase.ts`, `push.service.ts`                                                                  |
| The web prototype's "verification" is a demo code printed on screen; it proves nothing                                                                                               | `AccessScreens.tsx`, e2e `chooseRoleAndVerify`                                                               |
| The decision register has **35 `OPEN`, 26 `PROPOSED`, 0 `APPROVED`** (corrected 2026-12-10 from 36/27 — see [investigation-2026-12-10.md](./investigation-2026-12-10.md) §4 R1) rows | `docs/phase-10-decision-register.md`                                                                         |

## 2. Coverage gap that the existing documents do not close

The existing proposals and register cover **staff (Admin) authentication only**. The product has two further identity
populations that have **no proposal at all**:

| Population                                                 | Needed by                                                            | Status                                                                                             |
| ---------------------------------------------------------- | -------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| Clients (`I have a software idea`)                         | Brief, scope, project, funding, reviews                              | **DECISION OPEN** — no model, no verification policy, no session design                            |
| Agencies (`I build software for clients`)                  | Profile, vetting, bids, quotes, delivery, payouts                    | **DECISION OPEN** — verification requirements are **MISSING INFORMATION**                          |
| Private-link guests (agency quote → client confirms scope) | Agency journey steps "Private Client Link" / "Client Confirms Scope" | **DECISION OPEN** — link-token design, expiry, scope of access, whether a guest becomes an account |

A single approved design must state whether customers and staff share an identity store and session mechanism or are
isolated (the staff proposal recommends isolation).

## 3. Unresolved decisions and owners (from the register; not re-decided here)

| Group                                                            | IDs                                                                       | Approver(s)                              | Status in register                 |
| ---------------------------------------------------------------- | ------------------------------------------------------------------------- | ---------------------------------------- | ---------------------------------- |
| Deployment / origin topology                                     | AUTH-15, COOKIE-09                                                        | Operations + Security                    | `OPEN`                             |
| Login identifier, hashing                                        | AUTH-01 (`OPEN`), AUTH-02 (`PROPOSED`: Argon2id, no dependency installed) | Product + Security + Backend             | mixed                              |
| Token generation / storage                                       | AUTH-03, AUTH-04                                                          | Security (+Backend)                      | `PROPOSED`                         |
| Lifetimes and rotation                                           | AUTH-05 idle, AUTH-06 absolute (`OPEN`), AUTH-07 rotation (`PROPOSED`)    | Security                                 | mixed                              |
| Logout, logout-all, concurrency                                  | AUTH-08 (`PROPOSED`), AUTH-09, AUTH-10 (`OPEN`)                           | Product + Security                       | mixed                              |
| Password reset                                                   | AUTH-11                                                                   | Product + Operations                     | `OPEN` (register recommends defer) |
| Suspension / invalidation                                        | AUTH-12                                                                   | Product + Security                       | `PROPOSED`                         |
| MFA, SSO                                                         | AUTH-13, AUTH-14                                                          | Product + Security / Operations          | `OPEN`                             |
| Cookie attributes, CSRF, Origin, CORS                            | COOKIE-01…08                                                              | Security (+Backend/Operations)           | `OPEN`/`PROPOSED`                  |
| Roles, permission IDs, mapping, access scope, approval authority | RBAC-01…10                                                                | Product + Security (+Backend)            | `OPEN`/`PROPOSED`                  |
| Audit events, retention, immutability, read access, atomicity    | AUDIT-01…09                                                               | Security, Privacy, Operations            | `OPEN`/`PROPOSED`                  |
| Review Queue policy                                              | RQ-01…18                                                                  | Product, Estimation, Finance, Operations | `OPEN`/`PROPOSED`                  |

The register's **minimum approval packet** (13 groups, §8) is the shortest path to unblock a first authenticated Admin slice.

## 4. Additional decisions found by this phase (not in the register)

| ID (proposed label) | Decision                                                                      | Why it blocks                                                            | Owner                            |
| ------------------- | ----------------------------------------------------------------------------- | ------------------------------------------------------------------------ | -------------------------------- |
| X-AUTH-01           | Customer (client/agency) identity model: separate store from staff?           | Every product API needs an authenticated customer principal              | Product + Security               |
| X-AUTH-02           | Customer verification method (email OTP/magic link/password/social)           | The prototype implies an email code + "magic link" resume; none approved | Product + Security               |
| X-AUTH-03           | Agency verification & vetting requirements and eligibility outcomes           | Gates bidding, ranking, payouts                                          | Product + Legal                  |
| X-AUTH-04           | Private-link guest access (token lifetime, revocation, capability scope)      | Agency "Private Client Link" step                                        | Security                         |
| X-AUTH-05           | User suspension / moderation policy for customers and listings                | Admin Moderation tab has controls with no policy                         | Product + Legal + Trust & Safety |
| X-AUTH-06           | Account-role switching (the prototype has "Switch role")                      | Determines whether one account can be both client and agency             | Product                          |
| X-AUTH-07           | Data-subject rights (export/delete) and retention for briefs, messages, files | Privacy obligations; drives schema                                       | Legal + Privacy                  |
| X-AUTH-08           | Admin impersonation / support access to customer data (if any)                | High-risk capability                                                     | Security + Product               |

## 5. What must not be implemented yet

Staff/customer models and indexes, password hashing, session/token storage, auth middleware, login/logout routes, RBAC
constants and middleware, audit collection, CSRF middleware, auth rate limits, Review Queue routes. (Register §9.)

## 6. What can safely be prepared

- Error-code additions and list/idempotency/version conventions ([api-contract-gap-analysis.md](./api-contract-gap-analysis.md)).
- Test infrastructure for transactional Mongo behaviour (replica-set test topology is **not** verified by the current suite — register §1).
- A threat-model document and an approval-packet review meeting agenda (no code).
