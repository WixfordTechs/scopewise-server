# Authorization pattern (M1-T10)

Implementation-backed pattern. Only **approved** decisions are implemented;
proposed rows stay proposed — this document says which is which instead of
letting code existence imply approval.

## Decision boundary (verified in PRODUCT_DECISIONS.md)

| Decision                                                                                     | Status            | What it allows here                                                                                                                                                                                       |
| -------------------------------------------------------------------------------------------- | ----------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| SA-03/SA-16 — 13 permissions, fixed role matrix, no per-user overrides, `payouts` admin-only | **APPROVED**      | Canonical permission set + matrix below; changing either needs a new decision                                                                                                                             |
| SA-19 / RBAC-04 — staff-wide scope; assignment is not an access boundary                     | **APPROVED**      | Permission applies to all records; no per-record staff scoping                                                                                                                                            |
| RBAC-05 — field-level (`review.assign` vs persisted owner)                                   | `PROPOSED`        | **Not implemented.** No field-level rules anywhere                                                                                                                                                        |
| RBAC-07 — default-deny at middleware + service layers                                        | **APPROVED**      | Approved 2026-12-14 (G1-01) as satisfied by SA-16's "Default-deny; no overrides", which the guard implements exactly. No new rule or code. The service-layer checks below deny before querying            |
| RBAC-09 — audit permission changes + session rotation                                        | `PROPOSED`        | **Not implemented as its own policy.** Role changes are already audited under the approved SA-21 event set (`staff.role_changed` + session revocation) — that pre-existing behavior is kept, not extended |
| RQ-01…RQ-18 (Review Queue)                                                                   | `OPEN`/`PROPOSED` | No Review Queue access rules exist or are implied                                                                                                                                                         |
| UA-01…UA-25 (customer identity)                                                              | **APPROVED**      | Customer side pattern (`customer-policy.ts`) as implemented                                                                                                                                               |
| DS-01…DS-10 (data-subject)                                                                   | **APPROVED**      | Owner-only deletion/export checks live in user-data services, audited                                                                                                                                     |

## The five questions, answered by the code

1. **Who is authenticated?** BFF key first (`x-staff-bff-key`, shared secret,
   constant-time compare, fails closed when unset), then opaque staff
   session (`authenticateStaff`: token hash → session → staff **status
   re-read every request**, so suspension is immediate). Customers:
   `authenticateUser` over the separate `users` store (UA-01).
2. **Which permission is required?** One `StaffPermission` from the closed
   SA-16 enum, declared per route. Session-only routes (own profile,
   logout, own notification feed, search) require no permission — by
   explicit registry entry, not by omission.
3. **Where is it checked?** Route middleware stack, in order:
   `requireBff()` → `authenticateStaff()` → `requirePermission(...)`.
   Service-level checks exist only where the permission scopes a _section_
   of a response (search: staff section needs `staff|settings`, customer
   section needs `audit` — checked before querying, no count leaks) or an
   _ownership_ boundary (customer `canActFor`, notification recipient =
   caller). Controllers never parse roles/permissions from client input.
4. **What happens on denial?** Unauthenticated → `401 UNAUTHORIZED`;
   authenticated-but-not-permitted → `403 FORBIDDEN`, generic message that
   does not name the required permission. Both counted in
   `auth_failures_total{audience,reason}` (M2-T10); 403s are **not**
   audit-logged (RBAC-09 is the unapproved row that would decide that —
   do not invent it).
5. **How is it tested?** Three layers: unit guard tests
   (`tests/unit/staff-authorization.test.ts` — incl. empty-list deny,
   401-vs-403 envelope, unknown-permission compile rejection, exact SA-16
   matrix), the DB authorization matrix
   (`tests/db/staff-authorization-matrix.db.test.ts` — every endpoint ×
   every role, BFF/session/suspended/signed-out per route, registry equals
   mounted routes), and the OpenAPI security contract test
   (`403` documented iff a permission is enforced, descriptions derived
   from the matrix).

## Canonical model (SA-16, approved)

Permissions (13, closed enum `staff_permissions`):
`review, approve, vet, library, moderate, sponsor, revenue, payouts, fees,
crm, staff, audit, settings`.

| Role      | Permissions            |
| --------- | ---------------------- |
| `admin`   | all 13                 |
| `analyst` | `review, vet, library` |
| `finance` | `revenue`              |
| `support` | `moderate, crm`        |

No per-user overrides exist (`sessionIdleMinutes` is a preference, not a
permission). Exclusives: `approve`, `audit`, `payouts`, `staff`, `settings`
are admin-only.

Admin mirrors the identifiers from the generated OpenAPI contract
(`StaffPermissionKey` derives from `DataOf<"/api/v1/staff/auth/me","get">`),
so a future contract change is a compile error until reconciled. UI
visibility (role labels, analyst variants, hiding controls) is UX only —
the server enforces independently, and Admin pages surface server 403s
explicitly.

## Route inventory (staff, from `staff_endpoints` registry)

Registry is the single source: routers, OpenAPI, the matrix test and the
idempotency scope check all derive from it. "open" = BFF key only (public
auth flows with their own token/secret checks); "session" = any signed-in
staff.

The same registry carries three compile-enforced declarations per entry:
`access` (who may call it) and, for every non-GET route, `idempotency`
(Part H I1/I2: `{ kind: "required"; domainGuard }` or `{ kind: "none"; reason }`)
and `audit` (AUDIT-01: `{ kind: "events"; events: [...] }` or
`{ kind: "none"; reason }`). See `docs/idempotency.md` → "Scope declaration".
A new admin mutation therefore cannot be mounted without answering all three.

**Audit is not optional for a privileged mutation.** A route whose `access` is
`permission` must declare at least one event; `tests/unit/staff-endpoint-audit.test.ts`
fails otherwise, and it also fails when a declared event is not in the approved
allow-list (`audit_event_metadata`) or when a registered `staff.*` event is
declared by no route. The event names are therefore checked against the code that
writes them, not copied from a document.

| Group                                                                                                                                                                                                   | Access                                            |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------- |
| `POST /auth/login`, `2fa/enroll/*`, `2fa/verify`, `invitations/inspect`, `invitations/accept`, `password/forgot`, `password/reset`                                                                      | open (own token checks)                           |
| `GET /auth/me`, `PATCH /auth/me/preferences`, `POST /auth/logout`, `POST /auth/logout-all`                                                                                                              | session                                           |
| `POST /auth/invitations`, `.../resend`, `GET /members`, `GET /permissions`, `PATCH /members/{id}/role`, `POST .../suspend`, `.../2fa/reset`, `.../reactivate`, `GET /sessions`, `DELETE /sessions/{id}` | `staff` permission                                |
| `GET /audit`                                                                                                                                                                                            | `audit` permission (admin only)                   |
| `GET /overview`                                                                                                                                                                                         | `review` permission (admin, analyst)              |
| `GET /settings`                                                                                                                                                                                         | `settings` permission (admin only)                |
| `GET /settings/calendar`, `PATCH /settings/calendar`                                                                                                                                                    | `settings` permission (admin only)                |
| `GET /notifications`                                                                                                                                                                                    | session (recipient = caller, service-scoped)      |
| `POST /notifications/read-all`, `PATCH /notifications/{id}/read`                                                                                                                                        | session (recipient = caller; a foreign id is 404) |
| `GET /search`                                                                                                                                                                                           | session (sections permission-scoped in service)   |

No staff route lacks a declared access kind in the registry — the matrix
test fails if a mounted route is missing from it. Customer routes follow
the same registry pattern (`user_endpoints`) with session + role/ownership
checks in `customer-policy.ts`; agency _team_ acting-for-agency waits for
the M7 organisation record (the `canActFor` extension point).

## How to protect a new staff route

1. Add the endpoint to `staff_endpoints` with an explicit `access`
   (`open`/`session`/`need("<permission>")`) — never a missing entry.
2. Mount it with `requireBff(), authenticateStaff(), requirePermission(...)`
   as applicable (or document why session-only).
3. Regenerate OpenAPI (`pnpm openapi:generate`); the security test checks
   403-documentation matches enforcement.
4. Extend/verify the authorization matrix test (automatic via registry —
   new routes get BFF/session/role coverage for free; add domain-specific
   cases if the handler touches records).
5. If the rule is section/ownership-scoped instead, enforce in the service
   with `hasPermission`/`canActFor` _before_ querying, as search and the
   notification feed do — and test the negative case.

## Unresolved (do not implement without approval)

- **RBAC-05** field-level restrictions (owner-assignment rules) — proposed.
- **RBAC-09** audit of permission denials/changes beyond SA-21 events.
- **RQ-01…18** Review Queue assignment/visibility rules.
- **Agency team `canActFor`** extension (M7 organisation record).
- **Customer authorization beyond ownership** (eligibility, suspension
  mechanics — M6-T08/X-AUTH-05 still open).
