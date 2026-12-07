# Authentication and Staff RBAC — Proposal

> **Status: proposal only. Not implemented.**
>
> This document describes a possible staff authentication and authorization design for
> `scopewise-server`. It does not claim that any route, model, cookie, role or permission exists.
> Every identifier marked **PROPOSED** requires Product, Security and Backend approval before
> implementation.

- Repository: `scopewise-server`
- Inspected branch: `mahin`
- Inspected commit: `a9eb64f`
- Review date: Phase 3 contract-design phase

---

## 1. What exists today (confirmed by inspection)

| Area                      | Current state                                                                                                                                               |
| ------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Authentication            | None. `src/modules/auth/` contains empty placeholder files for routes, controller, service, repository, validation and model.                               |
| `/api/v1` routes          | Empty router in `src/routes/index.ts`; only `/health` is mounted.                                                                                           |
| Request identity          | `RequestContextStore` has an optional `userId` field that nothing sets. Logging includes it when present.                                                   |
| Authorization/RBAC        | None. No roles, permissions, guards, policy middleware or staff model.                                                                                      |
| Security dependencies     | Helmet, CORS, `express-rate-limit`, Zod. No cookie parser, JWT, password-hashing or session dependency.                                                     |
| CORS                      | Allow-list from `CORS_ORIGINS`, `credentials: true`, allowed headers include `Authorization`.                                                               |
| Rate limiting             | One global per-IP limit (`RATE_LIMIT_MAX` per `RATE_LIMIT_WINDOW_MS`). No login-specific limiter.                                                           |
| Logging                   | pino with request id, redaction of authorization/cookie headers, tokens, passwords and secrets.                                                             |
| OpenAPI                   | Generated from Zod; declares a `bearerAuth` scheme, but no authenticated endpoint exists.                                                                   |
| Password reset / email    | SMTP mailer exists and is optional. No token storage, reset workflow or templates for staff.                                                                |
| Admin UI                  | Shell shows “Not signed in”. Prototype roles: analyst, admin, finance, support. Their permission strings are provisional UI metadata only.                  |
| Production Mongo topology | Production boot requires a replica set or sharded cluster, so transactions are available in the documented deployment model. Development can be standalone. |

**Conclusion:** no part of authentication or RBAC can be treated as existing, confirmed or
partially implemented.

---

## 2. Staff identity requirements

The staff console needs an individual identity, not a shared API key.

Required properties:

- unique, normalized work email;
- display name and optional avatar/URL later;
- one or more proposed roles, or explicit permissions derived from roles;
- account status: invited, active, suspended, deactivated (**PROPOSED** values);
- credential material only if password login is approved;
- session/version counter so role changes and suspensions can revoke access immediately;
- `lastLoginAt`, `createdAt`, `updatedAt`;
- audit trail for credential, role and status changes.

Client users, agencies and marketplace users are out of scope for this proposal. They must not be
mixed into a staff permission model without a separate design.

---

## 3. Authentication options

| Option                                             | Advantages                                                                                         | Costs/risks                                                                                                  | Recommendation status                    |
| -------------------------------------------------- | -------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ | ---------------------------------------- |
| A. Opaque server-side session + HttpOnly cookie    | Immediate revocation, simple logout, no token parsing library, works with Mongo session collection | Cookie/CSRF design depends on deployment origins; needs session storage and cleanup                          | **Recommended baseline for approval**    |
| B. Short-lived bearer access token + refresh token | Familiar SPA model, no cookie CSRF if tokens are not in cookies                                    | Token storage in the browser is risky; revocation needs a denylist/version; refresh rotation adds complexity | Alternative only                         |
| C. External OIDC/SSO identity provider             | Strong central identity, MFA and lifecycle management                                              | New vendor/ops dependency, redirect/callback design, staff provisioning, cost                                | Not selected; requires explicit approval |

No identity provider or external service is selected here. Option A is a design baseline, not an
approved implementation.

### 3.1 Deployment-origin decision

The admin app and API may be deployed:

1. on the same site (for example `admin.example.com` and `api.example.com` with a shared parent
   domain), or
2. on unrelated sites, or
3. behind an admin Next.js BFF that calls the API server-to-server.

This changes cookie and CSRF requirements:

- Same-site: `HttpOnly; Secure; SameSite=Lax` session cookie is practical; state-changing requests
  still require an Origin check and CSRF token.
- Cross-site: `SameSite=None; Secure` plus CSRF protection is required. A BFF that keeps the
  session between browser and admin server is safer than exposing a cross-site API cookie.
- Bearer tokens in browser storage are not recommended.

**Decision owner:** Security + Operations. **Status: open.**

---

## 4. Recommended session design (if Option A is approved)

### 4.1 Login

- `POST` login operation (**path proposed in Phase 4, not implemented**) accepts normalized email
  and password over HTTPS.
- Compare against an Argon2id password hash. Argon2id is preferred; bcrypt is an alternative if
  dependency review rejects Argon2. No hashing dependency exists today.
- On success, create a cryptographically random opaque session token (at least 256 bits).
- Store only a SHA-256 hash of the token in MongoDB; never log or persist the raw token.
- Set the raw token in an `HttpOnly`, `Secure` cookie with `Path=/`, a narrow `Domain`, and the
  SameSite policy chosen above.
- Return the staff profile, roles and effective permission list only after successful login.
- Failed logins return a generic `UNAUTHORIZED` message; do not reveal whether the email exists.
- Add login rate limiting per IP and per normalized email. Exact thresholds require Security
  approval.

### 4.2 Session record

**PROPOSED** `StaffSession` fields:

| Field           | Purpose                                                  |
| --------------- | -------------------------------------------------------- |
| `_id`           | Session record id                                        |
| `staffId`       | Owner                                                    |
| `tokenHash`     | SHA-256 of the opaque cookie token, unique               |
| `createdAt`     | Login time                                               |
| `lastSeenAt`    | Updated with a bounded write interval, not every request |
| `expiresAt`     | Absolute expiry                                          |
| `idleExpiresAt` | Idle expiry, if idle timeout is approved                 |
| `revokedAt`     | Logout, suspension, password reset or manual revocation  |
| `revokeReason`  | Audit reason                                             |
| `ipHash`        | Optional privacy-preserving binding/diagnostics          |
| `userAgent`     | Trimmed device label, optional                           |

Indexes: unique `tokenHash`, `{staffId, revokedAt}`, TTL/cleanup index on `expiresAt`.

### 4.3 Lifecycle proposal

| Event                     | Proposed behavior                                                                                             | Approval needed  |
| ------------------------- | ------------------------------------------------------------------------------------------------------------- | ---------------- |
| Access token lifetime     | Short-lived session cookie, e.g. 30–60 minutes idle; absolute 8–12 hours                                      | Security         |
| Renewal                   | Sliding `lastSeenAt`; rotate token on privilege or password change; no silent infinite renewal                | Security         |
| Logout                    | Revoke current session, clear cookie, audit event                                                             | Product/Security |
| Logout all devices        | Revoke all sessions for staff member, audit event                                                             | Product          |
| Password reset request    | Generic response regardless of account existence; single-use hashed reset token; short expiry; email via SMTP | Product/Security |
| Password reset completion | Validate token, set new hash, revoke all existing sessions, audit                                             | Security         |
| Account suspension        | Reject new logins and existing sessions immediately; revoke sessions; generic `FORBIDDEN` response            | Product/Security |
| Deactivation              | Same as suspension plus remove from assignment lists; keep audit identity                                     | Product          |
| Role/permission change    | Increment staff authorization version or revoke sessions; audit before/after                                  | Security         |
| Concurrent session limit  | Optional; requires product decision                                                                           | Product          |
| MFA                       | Recommended for admin/finance roles before production launch; not designed here                               | Product/Security |

### 4.4 CSRF

If a cookie carries the session:

- State-changing requests require a CSRF token bound to the session, or a strict double-submit
  token in a custom header.
- Validate `Origin`/`Referer` against the configured admin origin.
- Never accept state-changing `GET` requests.
- The admin Next.js server must not forward a browser cookie to the API blindly if a BFF boundary
  is chosen; use an explicit server-to-server credential/session.

If bearer tokens are used instead, CSRF is not the cookie risk, but token storage and refresh
rotation become the primary risks.

### 4.5 Audit events for authentication

**Proposed** events:

- login succeeded / failed (reason category only, never password or token);
- logout / logout all;
- session revoked/expired;
- password reset requested/completed;
- password changed;
- staff invited, activated, suspended, deactivated;
- role/permission assignment changed;
- failed authorization on a sensitive action (rate-limited/aggregated if noisy).

Audit events should carry actor id when known, target staff id, request id, IP-derived metadata
policy, timestamp and a safe reason category. Existing code has logging but **no audit ledger**.

---

## 5. RBAC model

### 5.1 Current state

- **Existing and confirmed:** none. No role or permission can be enforced today.
- Prototype role names exist only in `Admin.html` / admin mock metadata:
  `analyst`, `admin`, `finance`, `support`.
- Prototype nav permission strings (`review`, `approve`, `vet`, `library`, `audit`, `moderate`,
  `sponsor`, `revenue`, `fees`, `crm`, `staff`, `settings`) are **not** approved permission
  identifiers and are not enforced by the Admin UI or server.

### 5.2 Proposed granularity

Finely grained capabilities for the Review Queue are safer than one broad `review` flag. All
identifiers below are **PROPOSED DRAFT IDs**, not final names:

| Capability category          | Draft permission ID            | Notes                                                   |
| ---------------------------- | ------------------------------ | ------------------------------------------------------- |
| View queue list/counts       | `review.queue.view`            | Needed to open `/queue`                                 |
| View review detail           | `review.detail.view`           | May be implied by queue view, but kept separate for PII |
| Edit scope/questions/note    | `review.scope.edit`            | Does not imply assignment or approval                   |
| Assign/reassign analyst      | `review.assign`                | Field-level check when owner changes                    |
| Request client clarification | `review.clarification.request` | Equivalent to current “Ask the client” action           |
| Approve/release price in UI  | `review.approve`               | Must not imply payment or publishing                    |
| Return review to client      | `review.return`                | May be merged with clarification after product decision |
| View audit history           | `review.audit.view`            | Separate from Platform audit log                        |
| Manage Feature Library       | `estimation.library.manage`    | Used by add-feature options, not review approval        |

Permission names must remain server constants and be versioned/documented before implementation.
No permission should be inferred from button visibility.

### 5.3 Proposed role matrix

**Every cell is proposed. None is confirmed.**

| Role (prototype name) | Queue view | Detail | Edit scope | Assign | Ask client | Approve | Return | Audit |
| --------------------- | :--------: | :----: | :--------: | :----: | :--------: | :-----: | :----: | :---: |
| analyst               |    yes     |  yes   |    yes     |  yes   |    yes     |   yes   |  yes   |  no   |
| admin                 |    yes     |  yes   |    yes     |  yes   |    yes     |   yes   |  yes   |  yes  |
| finance               |     no     |   no   |     no     |   no   |     no     |   no    |   no   |  no   |
| support               |     no     |   no   |     no     |   no   |     no     |   no    |   no   |  no   |

Open questions: whether analysts may approve financial-sensitive estimates, whether a second
approver is required above a threshold, whether finance needs read-only visibility, and whether
assignment itself grants access.

### 5.4 Resource-level authorization

- Queue/detail access is staff-wide for the proposed slice; assignment is not an access boundary.
- If client/project-level restrictions are added later, use an explicit policy resource check,
  not a hidden UI filter.
- Object-level denial should not reveal confidential details. For internal staff, `403` is
  acceptable for a known resource; consider `404` where existence itself is sensitive.
- Review detail contains client names, briefs and commercial estimates. Treat it as confidential
  staff data and avoid exporting it to logs, analytics or browser caches.

### 5.5 Enforcement pipeline (proposed)

```
request
  → request context / request id
  → session authentication middleware
  → staff status check (active only)
  → permission guard for route/action
  → service-level state + field permission checks
  → repository / transaction
  → audit event
  → response envelope
```

Rules:

- The permission guard must run **before** the controller/service work.
- The service must re-check state preconditions (open/closed, version, custom hours) because a
  permission check alone does not make an action valid.
- Field changes that require a different permission (for example `ownerId` changes requiring
  `review.assign`) must be checked against the persisted record, not only the request body.
- Frontend visibility is a usability hint. The server is the authorization boundary.
- A denied action returns an existing envelope code (`FORBIDDEN`) and does not leak whether a
  resource exists unless route semantics require `NOT_FOUND`.

### 5.6 Frontend visibility

When authentication exists:

- A session/`me` read should return roles and effective permission IDs.
- Navigation and action buttons may hide or disable unsupported capabilities.
- Server actions/API calls must still handle `403`; a hidden button is not proof of authorization.
- The current Admin nav `permission` metadata must remain provisional until the backend contract
  confirms names and semantics.

### 5.7 Permission-change auditing

Role and permission changes require append-only audit records containing actor, target, previous
and next assignments, reason (if supplied), request id and timestamp. Changes must invalidate any
cached effective permissions. Existing logging is not an audit ledger.

---

## 6. Security considerations and unresolved risks

| Risk                              | Proposed mitigation                                                         | Cannot be resolved from repo alone        |
| --------------------------------- | --------------------------------------------------------------------------- | ----------------------------------------- |
| No auth at all today              | Do not expose admin review routes until auth and RBAC are implemented       | Yes — production ingress not visible      |
| Account enumeration               | Generic login/reset responses, rate limits, timing review                   | Yes — needs security testing              |
| Brute force / credential stuffing | Auth-specific per-IP and per-account limits, monitoring                     | Thresholds need approval                  |
| Session theft                     | HttpOnly/Secure cookie, short lifetime, rotation, revocation, no token logs | Deployment TLS/proxy details unknown      |
| CSRF                              | Origin checks + CSRF token if cookies are used                              | Depends on final origin/BFF choice        |
| XSS stealing actions              | CSP/security headers on admin app, no secrets in client JS                  | Admin deployment headers not in repo      |
| Role change lag                   | Authorization version or session revocation on change                       | Requires design approval                  |
| Audit tampering                   | Append-only collection, restricted DB role, retention/export policy         | Ops policy unknown                        |
| PII in review briefs              | Access control, log redaction, no analytics payloads, retention policy      | Legal/privacy policy unknown              |
| Idempotency / duplicate approvals | Idempotency key + unique record + transaction                               | Product/API decision open                 |
| Concurrent edits                  | Optimistic version / If-Match and 409 with current version                  | Product/API decision open                 |
| Password reset abuse              | Single-use hashed tokens, short expiry, generic response, rate limit        | Email delivery/SMTP config not guaranteed |
| Suspended staff with live session | Check status and session revocation on every request                        | Requires implementation                   |
| Logging of sensitive body fields  | Existing redaction covers common keys; never log request bodies wholesale   | Need review of future handlers            |

**This proposal does not make the system secure.** Authentication and RBAC are not implemented.

---

## 7. Decisions requiring approval

| ID   | Decision                                                               | Owner               | Status |
| ---- | ---------------------------------------------------------------------- | ------------------- | ------ |
| A-01 | Cookie session vs bearer token vs BFF/OIDC                             | Security/Product    | Open   |
| A-02 | Deployment origin model and cookie SameSite/domain policy              | Operations/Security | Open   |
| A-03 | Password-only vs MFA required for admin/finance                        | Product/Security    | Open   |
| A-04 | Password hashing algorithm and dependency                              | Security/Backend    | Open   |
| A-05 | Session idle/absolute lifetimes and rotation policy                    | Security            | Open   |
| A-06 | Login/reset rate-limit thresholds                                      | Security/Ops        | Open   |
| A-07 | Staff role names and final permission IDs                              | Product/Backend     | Open   |
| A-08 | Whether analysts may approve and whether two-person approval is needed | Product/Security    | Open   |
| A-09 | Account status enum and suspension/deactivation semantics              | Product             | Open   |
| A-10 | Audit retention and who can read audit events                          | Product/Ops         | Open   |
| A-11 | Password reset email ownership/content                                 | Product/Ops         | Open   |

---

## 8. Explicit non-goals of this proposal

- No login, logout or reset routes are added.
- No middleware, cookie parser, token library, password hasher or staff model is implemented.
- No permission constants or role seeds are added to the database.
- No external identity provider is selected.
- No admin session UI is connected.
