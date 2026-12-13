# ScopeWise — Entity Ownership Map (M1-T02)

> **Task:** M1-T02 · **Status:** produced 2026-12-13 · Companion to [domain-model.md](./domain-model.md) (entity inventory) and [schema-proposals.md](./schema-proposals.md).
> **Decision basis:** N-DATA-01a approved (ObjectId internally, string externally). Every other convention referenced here is marked with its decision ID and current status.
>
> This map records **who may write** each entity, **who reads** it and **which boundary** protects it. It contains no new policy: every authorization rule below is either implemented and tested, or cited to an approved decision. Rules that do not exist yet are marked `OPEN` with the decision ID that owns them.

---

## 1. Authority model

**The server is the only source of truth.** Any state held in a browser is a projection, a draft, or a demo.

| Layer                        | Holds                                                                                  | May it be authoritative?               | Evidence                                                       |
| ---------------------------- | -------------------------------------------------------------------------------------- | -------------------------------------- | -------------------------------------------------------------- |
| `scopewise-server` (MongoDB) | all persisted domain state                                                             | **yes, exclusively**                   | 16 collections, repositories, services                         |
| Server jobs                  | derived/expiry state (`deletionScheduledAt` → erased, invite expiry, media tombstones) | yes, but only through services + audit | `shared/jobs`, `user-auth` erase job                           |
| `scopewise-admin` (BFF)      | the staff session cookie; no domain state                                              | no                                     | cookie + Server Actions only; 19/21 ports still mock           |
| `scopewise-web` (BFF)        | the customer session cookie; no domain state                                           | no                                     | cookie + Server Actions only; workspace is `useReducer` memory |
| Browser memory               | prototype walkthroughs, drafts, optimistic UI                                          | no                                     | web has zero `fetch/localStorage` outside auth                 |

Two consequences that must not be forgotten later:

1. A frontend that computes a number (price, fee, fit score, hours) is **displaying a value it must receive from the server**. The only current exception is the Quick Estimate prototype, which runs client-side because no backend engine exists yet (M9-T05 ports it and the web engine becomes the parity oracle).
2. A screenshot-derived or mock-derived record is never evidence of ownership. The admin mocks (`simulate*`) write nothing and own nothing.

---

## 2. Principals and boundaries

| Principal                  | Identified by                                          | Boundary (implemented)                                                                | Scope of authority                                                                              |
| -------------------------- | ------------------------------------------------------ | ------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| Anonymous visitor          | nothing                                                | global rate limit, validation                                                         | gated public reads only; **no product write exists** (EST-17 lead capture not implemented)      |
| Customer — client          | `user_sessions` → `users` + `user_roles.role = client` | web BFF secret (`USER_BFF_SECRET`) + opaque session token                             | own account only; no project entity exists yet                                                  |
| Customer — agency          | same, `role = agency`                                  | same                                                                                  | own account; bidding/quoting entities do not exist yet                                          |
| Guest (private link)       | capability token                                       | **not implemented**                                                                   | `X-AUTH-04` OPEN                                                                                |
| Staff                      | `staff_sessions` → `staff` (role)                      | admin BFF secret (`STAFF_BFF_SECRET`) + `SameSite=Strict` cookie + exact Origin check | staff-wide; permission from fixed role matrix (SA-19: assignment is **not** an access boundary) |
| System (job)               | lease ownership in `job_leases`                        | none (in-process)                                                                     | sweep/expiry only, always audited where it mutates user state                                   |
| Payment provider / webhook | signature                                              | **not implemented**                                                                   | `X-FIN-01` OPEN; signature + replay rules are a §11 requirement                                 |

**Hard separations already enforced and tested**

- Staff and customer are different stores, different sessions, different middleware (`authenticateStaff` vs `authenticateUser`), and a matrix test proves neither token is accepted on the other's routes.
- Customer routes refuse all requests when `USER_BFF_SECRET` is unset; staff routes do the same for `STAFF_BFF_SECRET`. Neither BFF has browser CORS.
- Suspension is re-checked on **every** request from the database, not from the token, so a suspended actor loses access on the next call.

---

## 3. Ownership table — implemented entities

Columns: **Writer** = the only code allowed to change it · **Reader** = who may read it · **Boundary** = what protects it · **Audit** = events written.

| Entity                        | Writer (single owner)                                                       | Readers                                                                        | Boundary                                                             | Audit                                                                                        |
| ----------------------------- | --------------------------------------------------------------------------- | ------------------------------------------------------------------------------ | -------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| `staff`                       | `staff-auth` services (`StaffManagementService`, invitation/password flows) | admin `features/staff`; sign-in                                                | staff BFF + `staff` permission; role change admin-only               | `staff.role_changed`, `staff.suspended`, `staff.reactivated`, `staff.two_factor_reset`       |
| `staff_sessions`              | `StaffSessionService`                                                       | the owning staff (`/auth/me`, `/staff/sessions` per SA-13 admin scope), admins | own session token; admin sees all staff sessions (staff-wide, SA-19) | `staff.login_succeeded`, `staff.logout`, `staff.logout_all_devices`, `staff.session_revoked` |
| `staff_tokens`                | invitation + reset services                                                 | the token holder only (token in email)                                         | hash lookup, single use                                              | `staff.invite_sent/resent/accepted/expired`, `staff.password_reset_*`                        |
| `staff_two_factor_challenges` | 2FA service                                                                 | the challenge holder only                                                      | hashed challenge token, 5 tries                                      | `staff.two_factor_*`                                                                         |
| `staff_login_attempts`        | login throttle                                                              | none (internal)                                                                | none                                                                 | `staff.login_failed` (in audit, not here)                                                    |
| `users`                       | `user-auth` services (sign-up, verify, profile, deletion, erase job)        | the user (`/auth/me`, `/auth/profile`); staff only as audit targets            | web BFF + session; no admin user list exists (N-ADM-01 OPEN)         | `user.signed_up`, `user.profile_updated`, `user.deletion_requested`, `user.account_erased`   |
| `user_roles`                  | `user-auth` (sign-up / Google role choice)                                  | the user; ownership policy layer                                               | BFF + session                                                        | `user.signed_up`, `user.google_linked_and_activated`                                         |
| `user_sessions`               | `UserSessionService`                                                        | the user (device list), supports sign-out-one/all                              | own session; password change revokes others (UA-18)                  | `user.login_succeeded`, `user.logout*`, `user.session_revoked`, `user.password_changed`      |
| `user_tokens`                 | reset + export services                                                     | the link holder only                                                           | hash lookup, single use, expires 1 h / 24 h                          | `user.password_reset_*`, `user.export_requested/downloaded`                                  |
| `user_verification_codes`     | verification service                                                        | the pending user                                                               | hash lookup, 5 tries, purge TTL                                      | `user.email_verified`                                                                        |
| `user_login_attempts`         | login throttle                                                              | none (internal)                                                                | none                                                                 | `user.login_failed` (in audit)                                                               |
| `audit_events`                | **`AuditService` only**, inside the same transaction as the change          | `admin` role only (`audit` permission)                                         | staff BFF + admin-only read; append-only + restricted DB role        | is the audit                                                                                 |
| `job_leases`                  | job scheduler                                                               | ops/metrics                                                                    | none (internal)                                                      | n/a                                                                                          |
| `rate_limits`                 | limiter store                                                               | none (internal)                                                                | none                                                                 | n/a                                                                                          |
| `media`                       | `MediaService`                                                              | nobody yet (no route)                                                          | **none** — this is the gap                                           | n/a (FIL-09 not built)                                                                       |
| `devicetokens`                | `DeviceService`                                                             | nobody yet (no route)                                                          | **none** — this is the gap                                           | n/a                                                                                          |

---

## 4. Ownership table — entities that do not exist yet (planned owners)

The owner column is the module that **must** be the single writer once built. Listing it now prevents two modules from writing the same collection later.

| Entity group                                                                                                    | Planned single writer                             | Readers                                                        | Boundary that will be required                                   | Decisions needed first                   |
| --------------------------------------------------------------------------------------------------------------- | ------------------------------------------------- | -------------------------------------------------------------- | ---------------------------------------------------------------- | ---------------------------------------- |
| Brief, Answers, ScopeVersion, ScopeItem                                                                         | `modules/brief`, `modules/scope`                  | owner client; staff with `review`                              | client ownership; staff review scope                             | X-AI-02, RQ-04, N-AI-01                  |
| FeatureLibraryItem, RateCard, EstimateRule                                                                      | `modules/library` (admin publish flow)            | every estimation consumer **read-only**                        | `library` permission to write; nobody computes hours client-side | N-AI-02                                  |
| Estimate (snapshot)                                                                                             | `modules/estimation`                              | owner client; staff `review`/`crm`                             | immutable, never recalculated in place                           | RQ-06, N-AI-01                           |
| ReviewRequest                                                                                                   | `modules/review-queue` (+ producer service in M9) | staff with `review`; the owner client sees status only         | `review`/`approve` permissions; **admin-only approve** (SA-16)   | RQ-01…18, N-PLAN-01                      |
| Consultation, AiUsage, AiProposal, CalibrationRecord                                                            | `modules/consultations`, `modules/ai`             | staff (`review`, `library`, `crm`)                             | staff-only                                                       | N-AI-01/02, X-AI-01/02                   |
| CrmLead + children                                                                                              | `modules/crm`                                     | staff with `crm`                                               | staff-only; lead → customer identity must be explicit            | CRM policy `UNKNOWN`                     |
| Project, Listing, ProjectActivity                                                                               | `modules/projects`, `modules/listings`            | owner client; eligible agencies (anonymised); staff `moderate` | ownership + anonymisation rules                                  | X-MKT-01/02                              |
| NdaRecord                                                                                                       | `modules/nda`                                     | both parties; staff `moderate`                                 | participation proof                                              | X-MKT-02                                 |
| ModerationFlag, moderation decisions                                                                            | `modules/moderation`                              | staff `moderate`                                               | staff-only                                                       | X-AUTH-05, X-MSG-01                      |
| Bid, BidVersion, Shortlist                                                                                      | `modules/bids`                                    | owner agency; owner client; staff `moderate`                   | agency ownership; client sees only own project's bids            | X-MKT-01, X-FIN-02                       |
| Connection, IntroductionRecord                                                                                  | `modules/connections`                             | both parties; staff `revenue`                                  | **contact unlock only after approval** (a public promise)        | X-MSG-01, X-FIN-02                       |
| Conversation, Message, ParticipantState                                                                         | `modules/messages`                                | participants; staff access `UNKNOWN`                           | membership + server-side contact rule                            | X-MSG-01                                 |
| Media links (project/agreement/message files)                                                                   | `modules/files` (wraps `MediaService`)            | participants of the linked resource                            | signed/short-lived access                                        | X-FILE-01/02                             |
| Notification, Preferences, Outbox                                                                               | `modules/notifications`                           | the addressed actor                                            | per-actor scoping                                                | X-NOT-01                                 |
| Agreement (+versions), Milestone, Deliverable, ChangeRequest, Task                                              | `modules/agreements`, `modules/milestones`, …     | both project parties; staff                                    | party membership; signature/acknowledgement records              | M13-T01 (missing decision row), N-PDF-01 |
| Quote, ProposalLink                                                                                             | `modules/quotes`                                  | owner agency; the guest link holder                            | capability token (expiring, revocable)                           | N-QUOTE-01, X-AUTH-04                    |
| PaymentIntent, LedgerEntry, FeeSchedule, Subscription, Invoice, Payout, PayoutMethod, Refund, ReconciliationRun | `modules/payments                                 | ledger                                                         | fees                                                             | payouts`                                 | customer sees own; staff `revenue`; `payouts` admin-only | server-computed amounts; privileged ops audited | X-FIN-01…05, N-FIN-01…05 |
| Review                                                                                                          | `modules/reviews`                                 | public (published only); staff `moderate`                      | eligibility = hired + completed                                  | X-MKT-03                                 |
| Dispute (+evidence/ask/note/outcome)                                                                            | `modules/disputes`                                | the two parties; staff (`revenue`/`moderate` per decision)     | party membership; evidence confidentiality                       | X-FIN-03                                 |
| LegalPage, Template, FxRate, Holiday, Tenant, AccessRecord, ServiceToggle                                       | `modules/settings`                                | staff (`settings`); public readers for published legal text    | staff-only writes, versioned                                     | X-POL-01, N-FIN-03                       |
| Overview metrics, search index                                                                                  | **read models only** (no client writes)           | staff, permission-scoped                                       | RBAC-07 (default-deny) is `PROPOSED`                             | N-ADM-02, RBAC-07                        |

**Rule for the list above:** a read model may never become the write path. Aggregates are derived from the owning collections; if a KPI needs a stored counter, the owning module updates it inside its own transaction.

---

## 5. Cross-entity dependencies

```
User ──1:*── UserRole                       Staff ──1:*── StaffSession
  │                                            │
  └─ client ─┐                            AuditEvent (actor = either principal)
  └─ agency ─┤                                 ▲
             ▼                                 │ same transaction
        Brief ─► ScopeVersion ─► Estimate ──► ReviewRequest
                                   │              │ (producer: estimation, M9)
                                   ▼              ▼
                              Listing ────────► Project
                                   │
                     ┌─────────────┴───────────┐
                     ▼                         ▼
                    Bid ──► Shortlist ──► Connection ──► IntroductionRecord
                     │                         │
                     ▼                         ▼
                Agreement ──► Milestone ──► MilestoneFunds ──► LedgerEntry
                     │             │              │
                     ▼             ▼              ▼
                Deliverable   ChangeRequest    Dispute ──► Refund
                     │
                     ▼
                  Review
```

Dependency rules that shape schema work:

- `Milestone` must exist before `MilestoneFunds`; `MilestoneFunds` before `Dispute`; `Dispute` before any refund decision. This is why M14/M15 stay blocked.
- `ReviewRequest` has **no producer until M9** (`N-PLAN-01`); building M5 first means the queue is fed only by tests.
- `Connection` is the gate for `Conversation`: a conversation cannot exist without an approved connection (or a quote), which is what makes the contact-unlock promise enforceable.
- `Estimate` snapshots depend on `FeatureLibraryItem`/`RateCard` **versions**; a version bump must never change an existing estimate.

---

## 6. Duplicate-ownership risks (recorded, not resolved)

| Risk                                                | Where it exists today                                                                          | Impact                                                  | Mitigation / decision                                                                                       |
| --------------------------------------------------- | ---------------------------------------------------------------------------------------------- | ------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| Estimation logic exists twice                       | `scopewise-web/src/features/quick-estimate/*` (working) and the planned server engine (M9-T05) | two answers to "what are the hours"                     | web engine is the oracle for parity tests; after M9 it must **only** display server values                  |
| Review scope numbers vs estimate snapshot           | admin `ReviewRequest.items` + `estimate` duplicate estimation output                           | analyst edit and estimate value can disagree            | `RQ-06` (estimate ownership) must name one authority                                                        |
| Fees/prices hard-coded in UI copy                   | web Pricing, Fee rules reader, `sponsored` copy; admin `fees` mock                             | a fee change requires a code change                     | M14 fee schedule + versioned read API; UI copy stays "illustrative" until then                              |
| Admin mock records look like data                   | 19 mock repositories with full CRUD-shaped actions                                             | screenshots/tests can be mistaken for persisted state   | `API_NOT_CONFIGURED` on every mock adapter; mocks must never be reachable in production (`X-UX-02`/M16-T04) |
| Contact filtering exists only in the web prototype  | `CONTACT_RX` in web local logic                                                                | the promise is unenforceable server-side today          | `X-MSG-01`; server-side rule on messages, files, profiles, bids                                             |
| Deletion state visible in two places                | `users.deletionScheduledAt/erasedAt` (server) and admin `settings.deletions` (mock)            | admin view can claim a deletion the server has not done | admin must read the real user/audit data, not a mock list (`N-ADM-01`)                                      |
| Deviation/fit numbers shown in two audiences        | web compare (`Agency.fit/deviation`) and admin `BidSummary.fit`                                | two computations of the ranking                         | ranking service is server-owned (M10-T05), both audiences read it                                           |
| `Media.ownerId` optional, `devicetokens` owner-only | file/token rows can exist without an owner link                                                | orphan records, ambiguous access                        | file links must carry a resource reference before any file route ships                                      |

---

## 7. Data-consistency risks

| #   | Risk                                             | Consequence                                                                    | Evidence                                                            | Required control                                                      |
| --- | ------------------------------------------------ | ------------------------------------------------------------------------------ | ------------------------------------------------------------------- | --------------------------------------------------------------------- |
| 1   | A mutation lands without its audit event         | audit trail has a hole, breaks AUDIT-09                                        | prevented today: audit write shares the transaction (SA-24)         | keep the `withTransaction` pattern for every new mutation             |
| 2   | Concurrent admin actions race                    | two demotions leave no active admin                                            | handled: serialised + last-admin guard, tested                      | reuse the same guard pattern for money/payout authority               |
| 3   | Idempotency missing on creation commands         | duplicate bids, double introduction fee, double payout                         | `N-DATA-01c` OPEN                                                   | build the key store **before** the first money/creation route         |
| 4   | Optimistic concurrency missing                   | lost updates on shared records (review, scope, dispute)                        | no `version` field anywhere; RQ-08 `PROPOSED`                       | add `version` when the record is created, not after                   |
| 5   | TTL indexes delete data that is still referenced | expired token/session rows vanish; audit of expiry depends on retention fields | implemented deliberately (`expiryAuditedAt`, 7-day token retention) | keep "audit before TTL" for any new expiring record                   |
| 6   | Store projections disagree with writes           | `lastSeenAt` is written at most once a minute                                  | implemented                                                         | accept staleness explicitly per field; never use it for authorization |
| 7   | Snapshots vs live references                     | a renamed client/company changes an old review/estimate                        | RQ-17 `OPEN` (refs + immutable snapshot)                            | decide snapshot fields per entity before storing                      |
| 8   | Cross-tenant leakage                             | none possible today because no tenant model exists                             | no tenant column/key anywhere                                       | do not invent tenancy; `Tenant` in the admin UI is demo data only     |
| 9   | Public media URLs                                | a confidential document is readable by URL                                     | `Media.url` stored publicly                                         | `X-FILE-02`; signed access before any file route                      |
| 10  | Frontend-trusted totals                          | a client could post its own price                                              | no money endpoint exists yet                                        | §11 rule: request bodies never carry totals/fees                      |

---

## 8. Audit requirements by actor

| Actor action class                                   | Must be audited                                                                              | Reason                                            |
| ---------------------------------------------------- | -------------------------------------------------------------------------------------------- | ------------------------------------------------- |
| Staff authentication and staff management            | yes, implemented (18 `staff.*` events, SA-21)                                                | AUDIT-01                                          |
| Customer authentication and account lifecycle        | yes, implemented (18 `user.*` events, UA-25)                                                 | UA-25                                             |
| Staff review/vetting/moderation/fee/payout decisions | yes, **not built** — the event names must be added to `audit_event_metadata` with the module | AUDIT-01, SA-16 (admin-only approve/payouts)      |
| Customer money commands (fund/approve milestone)     | yes, same transaction as the ledger entry                                                    | §11 rules 3–4                                     |
| System job mutations (erase, auto-release)           | yes, actor = system with a stable identifier                                                 | AUDIT-09, M14-T08                                 |
| Read-only access                                     | **no** (no read auditing exists; `AUDIT-08` only covers who may read the audit log)          | keep it that way unless a decision says otherwise |
| Guest-link use (future)                              | yes — capability use must be traceable                                                       | `X-AUTH-04` to decide what is recorded            |

`AuditService.record` rejects an event name that is not in the allow-list, so a new domain **cannot** ship an unaudited mutation by accident.

---

## 9. Frontend ownership boundaries

| Concern             | Admin                                                                                                                        | Web                                                                       |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| Session             | own `HttpOnly` `SameSite=Strict` cookie set by a Server Action; API gets the token server-to-server                          | own `HttpOnly` `SameSite=Lax` cookie; API gets the token server-to-server |
| Forbidden           | reading domain state from mocks in production; calling the API from the browser; keeping a second copy of prices/permissions | same, plus: persisting anything in `localStorage`/`sessionStorage`        |
| Allowed locally     | view state, filters, form drafts, optimistic UI that is discarded on failure                                                 | same                                                                      |
| Never authoritative | permissions (server returns them), fees/estimates (server computes), statuses (server transitions)                           | same                                                                      |

---

## 10. Verification

| Check                                 | Result                                                                                         |
| ------------------------------------- | ---------------------------------------------------------------------------------------------- |
| Staff/customer isolation matrix       | `tests/db/*authorization-matrix*` passes (every protected route tested per principal and role) |
| Audit written in the same transaction | `withTransaction` used by M3/M4/M6 mutation paths; DB tests pass                               |
| BFF guards fail closed                | `requireBff` returns 503 when the secret is unset, 401 on mismatch (tested)                    |
| Suspension applies on next request    | status re-read per request (tested)                                                            |
| Mock adapters cannot persist          | 19 admin `api/repository.ts` files return `API_NOT_CONFIGURED` (verified by grep)              |
| Web has no persistence                | no `fetch/localStorage/indexedDB` outside the auth BFF (verified by grep)                      |

Baseline used for the table above: `scopewise-server` HEAD `d34b782`, `pnpm verify` → 24 files / 217 tests pass (2026-12-13).
