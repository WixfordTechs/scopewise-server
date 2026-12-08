# Phase 10 — Decision Register and Approval Gate

> **Status: BLOCKED at the approval gate. No authentication, session, RBAC, audit, CSRF,
> rate-limit or Review Queue behaviour may be implemented from this document until the listed
> decisions are explicitly approved.**
>
> This register consolidates the existing Phase 3 proposals. It does not approve them. The source
> proposals remain:
>
> - `docs/authentication-and-rbac-proposal.md`
> - `docs/review-queue-business-decisions.md`
> - `docs/backend-contract-review-queue.md`
> - `../scopewise-admin/docs/review-queue-api-integration.md`

## 1. Current backend facts (inspected)

- Express 5, TypeScript strict, Zod 4, Mongoose 9, pino.
- Only `/health`, `/health/live`, `/health/ready` and an empty `/api/v1` router exist.
- No auth, staff, session, role, permission, audit, CSRF or cookie package/route/model exists.
- `express-rate-limit` is installed for the existing global IP rate limit only.
- The success/error envelopes, request ids, error codes, observability and graceful shutdown exist.
- MongoDB transactions are required in production and the production topology is checked at
  startup. Test/development topology is not verified by the current test suite.
- The Admin Review Queue production repository still refuses with `API_NOT_CONFIGURED`.

## 2. Status vocabulary

| Status         | Meaning                                                           |
| -------------- | ----------------------------------------------------------------- |
| `PROPOSED`     | A recommendation exists, but no authoritative approval was found. |
| `OPEN`         | No approved value exists.                                         |
| `APPROVED`     | An identified authority explicitly approved the value.            |
| `REJECTED`     | An identified authority rejected the value.                       |
| `BLOCKED`      | Depends on an unapproved decision.                                |
| `NOT_IN_SCOPE` | Explicitly excluded from Phase 10.                                |

No row below is `APPROVED`: no approval record was found in either repository.

## 3. Authentication

| ID      | Decision                  | Proposal / source                                                               | Alternatives                                               | Security or business implication                                               | Recommended value                                        | Status     | Approver              |
| ------- | ------------------------- | ------------------------------------------------------------------------------- | ---------------------------------------------------------- | ------------------------------------------------------------------------------ | -------------------------------------------------------- | ---------- | --------------------- |
| AUTH-01 | Login identifier          | Email is used by the proposal; not approved.                                    | Email; username; staff code                                | Determines uniqueness, normalization, reset delivery and enumeration behaviour | Normalized lowercase email                               | `OPEN`     | Product + Security    |
| AUTH-02 | Password hashing          | Argon2id preferred; bcrypt fallback; no dependency installed.                   | Argon2id; bcrypt; external IdP                             | Password resistance and operational memory cost                                | Argon2id with approved memory/time/parallelism values    | `PROPOSED` | Security + Backend    |
| AUTH-03 | Session token generation  | 256-bit cryptographically random opaque token.                                  | Random opaque token; JWT; external session service         | Token theft difficulty and revocation semantics                                | 32 random bytes, URL-safe encoding                       | `PROPOSED` | Security              |
| AUTH-04 | Server token storage      | Store SHA-256 hash only; never raw token.                                       | Hash; encrypted value; raw token                           | Database disclosure must not yield live sessions                               | SHA-256 hash, unique index                               | `PROPOSED` | Security + Backend    |
| AUTH-05 | Idle session lifetime     | 30–60 minutes suggested; not approved.                                          | 15m; 30m; 60m; no idle timeout                             | Balance between theft window and analyst friction                              | 30 minutes idle                                          | `OPEN`     | Security              |
| AUTH-06 | Absolute session lifetime | 8–12 hours suggested; not approved.                                             | 8h; 12h; 24h                                               | Caps total exposure even with activity                                         | 12 hours                                                 | `OPEN`     | Security              |
| AUTH-07 | Session rotation          | Rotate on privilege or password change; no infinite renewal.                    | Rotate on schedule; rotate on privilege change only; never | Limits fixation and stale privilege                                            | Rotate on password/role/status change; keep expiry       | `PROPOSED` | Security              |
| AUTH-08 | Logout                    | Revoke current session, clear cookie, audit.                                    | Revoke current; revoke all                                 | Affects shared-device safety and audit                                         | Revoke current session only                              | `PROPOSED` | Product + Security    |
| AUTH-09 | Logout-all                | Revoke all sessions for the staff member.                                       | Include; defer                                             | Device-loss response and support workflow                                      | Include, but only as a server-side operation             | `OPEN`     | Product               |
| AUTH-10 | Concurrent sessions       | Optional in the proposal.                                                       | Unlimited; fixed cap; single session                       | Analyst usability versus account-sharing risk                                  | Allow multiple; cap requires approval                    | `OPEN`     | Product + Security    |
| AUTH-11 | Password reset lifecycle  | Generic response, single-use hashed token, short expiry, SMTP, revoke sessions. | Implement; defer entirely                                  | Account recovery, email ownership and support load                             | Defer reset routes from Phase 10; approve separately     | `OPEN`     | Product + Operations  |
| AUTH-12 | Suspension / invalidation | Reject login and existing sessions; revoke sessions; generic response.          | Immediate revoke; next-request status check; both          | Suspended staff must not retain access                                         | Revoke sessions and re-check status on every request     | `PROPOSED` | Product + Security    |
| AUTH-13 | MFA                       | Recommended before launch; not designed.                                        | TOTP; WebAuthn; defer                                      | High-value admin approval protection                                           | Defer implementation; require an explicit later decision | `OPEN`     | Product + Security    |
| AUTH-14 | SSO / OIDC                | Not selected.                                                                   | Local credentials; external OIDC                           | Vendor, cost, provisioning and recovery dependencies                           | Local credentials for Phase 10 unless SSO is approved    | `OPEN`     | Product + Operations  |
| AUTH-15 | Deployment topology       | Same-site, cross-site or Admin BFF; not approved.                               | Same parent domain; unrelated origins; BFF                 | Determines cookie, CORS, CSRF and proxy design                                 | Admin BFF / same-site only after written approval        | `OPEN`     | Operations + Security |

## 4. Cookie and browser security

| ID        | Decision                  | Proposal / source                                                   | Alternatives                                       | Security or business implication                        | Recommended value                                       | Status     | Approver              |
| --------- | ------------------------- | ------------------------------------------------------------------- | -------------------------------------------------- | ------------------------------------------------------- | ------------------------------------------------------- | ---------- | --------------------- |
| COOKIE-01 | Cookie name               | Not fixed.                                                          | `sw_admin_session`; other                          | Leakage across environments if names collide            | `__Host-sw_admin_session` where topology permits        | `OPEN`     | Security + Backend    |
| COOKIE-02 | HttpOnly                  | Required by the proposal.                                           | HttpOnly; readable                                 | Prevents JavaScript token theft                         | `HttpOnly`                                              | `PROPOSED` | Security              |
| COOKIE-03 | Secure                    | Required in production.                                             | Always Secure; production-only                     | Prevents plaintext transport leakage                    | Always `Secure` outside local tests                     | `PROPOSED` | Security              |
| COOKIE-04 | SameSite                  | Depends on AUTH-15.                                                 | `Lax`; `Strict`; `None`                            | Cross-site usability versus CSRF exposure               | `Strict` for same-site; `None` only with CSRF if forced | `OPEN`     | Security + Operations |
| COOKIE-05 | Path / Domain             | `Path=/`; narrow domain proposed.                                   | Host-only; parent domain                           | Controls which services receive the cookie              | Host-only `Path=/`; no Domain                           | `PROPOSED` | Security + Operations |
| COOKIE-06 | CSRF strategy             | Session-bound token or strict double-submit plus Origin validation. | Token; double-submit; Origin only; SameSite only   | A cookie session without CSRF protection is unsafe      | Signed session-bound token + strict Origin check        | `PROPOSED` | Security              |
| COOKIE-07 | Trusted Origin policy     | Exact configured Admin origin; reject missing/invalid origins.      | Exact match; suffix match; any origin              | Prevents cross-origin mutations                         | Exact scheme+host+port allow-list                       | `PROPOSED` | Security + Operations |
| COOKIE-08 | CORS policy               | Existing config is allow-list based; credentials enabled.           | Allow-list; same-origin only                       | Over-broad CORS with credentials is a critical risk     | Same-origin only; explicit allow-list if required       | `PROPOSED` | Security + Operations |
| COOKIE-09 | Proxy / HTTPS assumptions | `TRUST_PROXY` exists; ingress topology unknown.                     | Direct TLS; trusted reverse proxy; untrusted proxy | Wrong trust allows IP spoofing and unsafe rate limiting | Explicit hop count and HTTPS-only ingress               | `OPEN`     | Operations            |

## 5. RBAC

| ID      | Decision                   | Proposal / source                                                          | Alternatives                                           | Security or business implication                    | Recommended value                                           | Status     | Approver           |
| ------- | -------------------------- | -------------------------------------------------------------------------- | ------------------------------------------------------ | --------------------------------------------------- | ----------------------------------------------------------- | ---------- | ------------------ |
| RBAC-01 | Staff roles                | Prototype names `analyst`, `admin`, `finance`, `support`; not approved.    | Those four; fewer; more                                | Role names become API and audit data                | `analyst` and `admin` only for Phase 10                     | `OPEN`     | Product            |
| RBAC-02 | Permission identifiers     | Draft IDs only.                                                            | Draft list; coarse capabilities                        | Stable authorization constants and OpenAPI metadata | Approve the minimum Review Queue set in RBAC-03             | `OPEN`     | Product + Backend  |
| RBAC-03 | Role-to-permission mapping | Draft matrix allows analysts to approve and return; open question.         | Analyst full; analyst no-approve; two-person           | Approval authority and financial sensitivity        | Analyst view/edit/assign/return; approval requires approval | `OPEN`     | Product + Security |
| RBAC-04 | Resource-level access      | Staff-wide queue/detail proposed; assignment is not an access boundary.    | Staff-wide; assignee-only; team-scoped                 | Confidential brief exposure                         | Staff-wide only if Product explicitly accepts it            | `OPEN`     | Product + Security |
| RBAC-05 | Field-level restrictions   | Owner changes require `review.assign`; detail may require separate view.   | Field permissions; no field permissions                | Prevents scope edit from silently reassigning       | Enforce `review.assign` against persisted owner             | `PROPOSED` | Security           |
| RBAC-06 | Suspended staff handling   | Cannot authenticate or be newly assigned; historical attribution retained. | Hide; retain read-only name; anonymize                 | Audit integrity versus privacy                      | Retain display snapshot; deny all access                    | `PROPOSED` | Product + Security |
| RBAC-07 | Default-deny behavior      | Every protected route requires explicit permission.                        | Default-deny; default-allow                            | Fail-closed authorization                           | Default-deny at middleware and service layers               | `PROPOSED` | Security           |
| RBAC-08 | Permission storage model   | Roles only versus explicit assignments/overrides.                          | Role mapping; explicit staff permissions; both         | Operational flexibility versus audit complexity     | Role mapping only for Phase 10; no overrides                | `OPEN`     | Product + Backend  |
| RBAC-09 | Permission-change audit    | Role/permission changes require before/after audit and cache invalidation. | Audit only; audit plus session revocation              | Prevents stale privilege                            | Audit and rotate/revoke affected sessions                   | `PROPOSED` | Security           |
| RBAC-10 | Approval authority         | Whether analysts may approve; two-person threshold; not decided.           | Single analyst; admin-only; two-person above threshold | Commercial risk and queue throughput                | Admin-only approval in Phase 10 unless decided otherwise    | `OPEN`     | Product + Security |

## 6. Audit

| ID       | Decision              | Proposal / source                                                  | Alternatives                                              | Security or business implication             | Recommended value                                             | Status     | Approver              |
| -------- | --------------------- | ------------------------------------------------------------------ | --------------------------------------------------------- | -------------------------------------------- | ------------------------------------------------------------- | ---------- | --------------------- |
| AUDIT-01 | Required event set    | Proposal lists login/logout/session/permission/review events.      | All proposed; security-only; minimal                      | Accountability coverage                      | Approve authentication, permission and Review Queue mutations | `OPEN`     | Product + Security    |
| AUDIT-02 | Actor identity        | Staff id when known; failed login may have no actor.               | Staff id; email; both                                     | Investigation quality and PII exposure       | Staff id plus normalized email only for failed login          | `PROPOSED` | Security              |
| AUDIT-03 | Target identification | Resource type + id, with safe display snapshot where needed.       | Id only; id plus snapshot                                 | Historical attribution after rename/deletion | Type, id and minimal immutable display snapshot               | `PROPOSED` | Product + Backend     |
| AUDIT-04 | Metadata policy       | Changed field names, versions/status; never unrestricted payloads. | Full diff; field-name summary; no metadata                | Sensitive brief/PII leakage                  | Field-name summary, versions, status, request id              | `PROPOSED` | Security + Privacy    |
| AUDIT-05 | Redaction             | Never record passwords, tokens, cookies, secrets or full briefs.   | Deny-list; allow-list                                     | Log/audit data is long-lived                 | Allow-list metadata keys only                                 | `PROPOSED` | Security              |
| AUDIT-06 | Retention             | Requires Product/Ops approval.                                     | 90d; 1y; 7y; legal-hold policy                            | Compliance, storage and privacy              | 1 year minimum, legal hold via approved operations            | `OPEN`     | Product + Operations  |
| AUDIT-07 | Immutability          | Append-only collection; restricted DB role.                        | Append-only app rule; DB permissions; cryptographic chain | Tamper resistance and audit credibility      | Append-only plus restricted DB role; no crypto claim          | `PROPOSED` | Security + Operations |
| AUDIT-08 | Audit read access     | Separate permission; not public.                                   | Admin only; dedicated auditor role                        | Confidential operational data                | Admin only for Phase 10                                       | `OPEN`     | Product + Security    |
| AUDIT-09 | Atomicity             | Audit must not silently fail while a mutation succeeds.            | Same transaction; durable outbox; best-effort             | A missing approval audit is unacceptable     | Same MongoDB transaction for state + audit + idempotency      | `PROPOSED` | Backend + Security    |

## 7. Review Queue

| ID    | Decision                  | Proposal / source                                                                | Alternatives                                       | Security or business implication                    | Recommended value                                           | Status     | Approver             |
| ----- | ------------------------- | -------------------------------------------------------------------------------- | -------------------------------------------------- | --------------------------------------------------- | ----------------------------------------------------------- | ---------- | -------------------- |
| RQ-01 | Status enum               | `open`, `approved`, `returned`; not approved.                                    | Three states; add awaiting/cancelled/archived      | List filters, transitions, counts and compatibility | Three states only                                           | `OPEN`     | Product + Backend    |
| RQ-02 | Transitions and reopening | `open → approved/returned`; returned reopening undecided.                        | Terminal returned; explicit reopen; new record     | State machine, audit and duplicate handling         | Approved terminal; returned terminal in Phase 10            | `OPEN`     | Product              |
| RQ-03 | Assignment rules          | Any active analyst may be assigned; assignment does not grant access.            | Any analyst; admin-only; workload rules            | Accountability and workload                         | Any active analyst with `review.assign`; unassigned allowed | `OPEN`     | Product + Backend    |
| RQ-04 | Scope edit restrictions   | Brief immutable; scope/questions/note/owner editable only while open.            | All editable; brief immutable; revision records    | Commercial basis and client trust                   | Approve brief immutable and open-only edits                 | `OPEN`     | Product              |
| RQ-05 | Custom hour rules         | Non-negative integers, O ≤ M ≤ P, draft M may be 0, approval requires M>0.       | Draft allows zero; require M>0 on save; max bounds | Estimate integrity and approval validity            | Preserve proposed draft rule; approve maximum bounds        | `OPEN`     | Product + Estimation |
| RQ-06 | Estimate ownership        | Backend owns immutable estimate snapshot; no frontend pricing.                   | Backend snapshot; shared library; frontend         | Price consistency and auditability                  | Backend snapshot; contract must expose it                   | `OPEN`     | Product + Estimation |
| RQ-07 | Return semantics          | Required note closes review as returned; no message thread.                      | Returned state; clarification while open; both     | Client communication and queue semantics            | Returned state + required note; no notification in Phase 10 | `OPEN`     | Product              |
| RQ-08 | Concurrency               | Required numeric version; stale value returns 409 with current version.          | Version body; If-Match; both                       | Prevents lost updates                               | Numeric version; 409 + safe current version                 | `PROPOSED` | Backend + Product    |
| RQ-09 | Idempotency               | Required idempotency key on approve/return; same key replays result.             | Key; status/version only; both                     | Duplicate commercial actions and audit records      | Key + transaction + unique actor/operation/key              | `OPEN`     | Backend + Product    |
| RQ-10 | Approval preconditions    | Permission, open, version, custom M>0; other rules open.                         | Minimal; all questions answered; two-person        | Commercial release integrity                        | Approve the minimal precondition set explicitly             | `OPEN`     | Product + Security   |
| RQ-11 | Approval side effects     | No payment, publishing, project update or notification in Phase 10.              | Review state only; add notification/publication    | Financial and product risk                          | Review state + audit only                                   | `OPEN`     | Product + Finance    |
| RQ-12 | Notification scope        | None in Phase 10; future durable outbox only.                                    | None; email; push; outbox                          | False delivery claims and transaction coupling      | None in Phase 10                                            | `PROPOSED` | Product + Operations |
| RQ-13 | SLA                       | Optional `slaDueAt`; 4h prototype value not approved.                            | No SLA; fixed hours; configurable policy           | Sorting, metrics and breach alerts                  | Nullable `slaDueAt`; no policy in Phase 10                  | `OPEN`     | Product + Operations |
| RQ-14 | List sort and pagination  | Page/limit, default createdAt asc, page size undecided.                          | Page/limit; cursor; SLA-first                      | Queue completeness and capacity                     | Page/limit default 25, max 100; createdAt asc               | `PROPOSED` | Product + Backend    |
| RQ-15 | Search scope              | Request id, project, client, company; no brief search.                           | Indexed prefix; full text; no search               | PII exposure and query performance                  | Bounded indexed search over approved fields                 | `OPEN`     | Product + Backend    |
| RQ-16 | “Assigned to me”          | Resolve from session; unassigned excluded.                                       | Session owner only; include unassigned             | Counts must match the viewer                        | Session owner only                                          | `PROPOSED` | Product + Backend    |
| RQ-17 | Client/project snapshots  | Store optional refs plus immutable display snapshot.                             | Ref only; snapshot only; both                      | Historical review integrity                         | Refs plus immutable snapshot                                | `OPEN`     | Product + Backend    |
| RQ-18 | Audit events per mutation | `review.scope.updated`, `review.assigned`, `review.approved`, `review.returned`. | All; subset; include field diffs                   | Accountability and sensitive data                   | All four, metadata per AUDIT-04                             | `OPEN`     | Product + Security   |

## 8. Minimum approval packet

The smallest set of approvals needed before any security-sensitive implementation begins:

1. **AUTH-15, AUTH-01, AUTH-02** — deployment/origin, login identifier and password hashing.
2. **COOKIE-01 through COOKIE-09** — cookie, CSRF, Origin, CORS and proxy policy as one packet.
3. **AUTH-05, AUTH-06, AUTH-07, AUTH-12** — idle/absolute lifetime, rotation and suspension.
4. **AUTH-09, AUTH-10, AUTH-11** — logout-all, concurrency and whether password reset is in scope.
5. **AUTH-03/AUTH-04** — token generation and hashed storage if AUTH-15 selects the opaque-session model.
6. **AUTH-13/AUTH-14** — MFA and SSO deferral or requirement.
7. **RBAC-01 through RBAC-04 and RBAC-10** — roles, permission IDs, mapping, access scope and approval authority.
8. **AUDIT-01, AUDIT-04, AUDIT-06, AUDIT-09** — events, metadata, retention and atomicity.
9. **RQ-01, RQ-02, RQ-04, RQ-05, RQ-06** — status, transitions, edit rules, hours and estimate ownership.
10. **RQ-07, RQ-10, RQ-11** — return semantics, approval preconditions and side effects.
11. **RQ-08, RQ-09** — concurrency and idempotency.
12. **RQ-14, RQ-15, RQ-16, RQ-17** — pagination, search, viewer identity and snapshots.
13. **RQ-13, RQ-18, AUDIT-08** — SLA, mutation audit events and audit access.

Items that can be explicitly deferred without blocking the foundation:

- `AUTH-11` password reset (defer routes).
- `AUTH-13` MFA (approve a later phase).
- `AUTH-14` SSO (defer).
- `RQ-13` SLA policy (nullable field only).
- `RQ-12` notifications (none in Phase 10).
- `RQ-17` full client/project references (snapshot-only may be approved instead).

## 9. What remains blocked

- Staff model and indexes.
- Password hashing and credential verification.
- Session collection, token hashing, rotation, revocation and cleanup.
- Authentication middleware, login/logout routes and Admin login screen.
- RBAC constants, role mapping, permission middleware and resource/field checks.
- Audit event collection, redaction, retention and transactional recording.
- CSRF middleware/token endpoint, cookie configuration and authentication rate limits.
- Live OpenAPI authentication/Review Queue paths.
- Review Queue models, routes, services, concurrency, idempotency and Admin integration.
- Security and integration tests for all of the above.

## 10. Safe preparation completed

- Existing backend and Admin integration architecture inspected.
- Current lack of approvals confirmed; no approval record exists in either repository.
- Admin development and production scripts now force port `5015`; Playwright and README use it.
- This decision register created for explicit approval.

No authentication, authorization, audit, cookie, CSRF, rate-limit or Review Queue runtime code was
added.
