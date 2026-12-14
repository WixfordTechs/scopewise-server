# ScopeWise — Domain Entity Inventory (M1-T01)

> **Task:** M1-T01 (entity inventory) · **Status:** produced 2026-12-13 · **Decision basis:** N-DATA-01a approved (MongoDB ObjectId internally, string externally).
> **Sources inspected:** `scopewise-server/src/**` (models, modules, routes, OpenAPI), `scopewise-admin/src/features/*/types.ts`, `scopewise-web/src/features/*/types.ts`, `developer-notes.docx` via [handoff investigation](./handoff/investigation-2026-12-10.md), [PRODUCT_DECISIONS.md](../../PRODUCT_DECISIONS.md).
>
> **This document is descriptive.** It records what exists and what the prototypes describe. It does **not** approve a schema, a field, a state machine or a business rule. Entity fields marked `PROPOSED` come from prototype TypeScript types or developer notes §15 and are not approved contracts.
> No field, enum value or rule was invented here; anything not evidenced is marked `UNKNOWN — INVESTIGATION REQUIRED`.

**Status vocabulary** (same meaning as the master plan):

| Status                  | Meaning                                                                          |
| ----------------------- | -------------------------------------------------------------------------------- |
| `IMPLEMENTED`           | Mongoose model + repository + service + route, exercised by tests                |
| `PARTIALLY IMPLEMENTED` | Code exists but one of model/service/route/authorization is missing              |
| `PROPOSED`              | Described by a prototype type or a drafted (unapproved) contract; no server code |
| `NOT IMPLEMENTED`       | Named in the plan/notes only; nothing in any repository                          |

**Verified facts behind the tables:**

- 16 Mongoose models are registered (`src/shared/database/models.ts`); collections confirmed by instantiating the registry: `audit_events`, `devicetokens`, `job_leases`, `media`, `rate_limits`, `staff`, `staff_login_attempts`, `staff_sessions`, `staff_tokens`, `staff_two_factor_challenges`, `users`, `user_login_attempts`, `user_roles`, `user_sessions`, `user_tokens`, `user_verification_codes`.
- 42 paths in the generated OpenAPI document (`docs/openapi.json`): 2 health, 14 staff session/auth, 9 staff management, 17 customer auth/account.
- No model other than those 16 exists; no product domain (project, bid, milestone, ledger, conversation, notification) has a collection.
- Admin exposes 21 feature repository ports; **2** call the real API (`staff`, `audit-log`), 19 return `API_NOT_CONFIGURED`.
- Web has **no** persistence layer; its workspace, estimation and agency journey types are in-memory React state.

---

## 1. Status summary

| #   | Domain                       | Implemented | Partially implemented | Proposed | Not implemented | Total  |
| --- | ---------------------------- | ----------- | --------------------- | -------- | --------------- | ------ |
| 1   | IAM — staff                  | 5           | 0                     | 0        | 0               | 5      |
| 2   | IAM — customer               | 6           | 0                     | 0        | 5               | 11     |
| 3   | Platform (INF/FIL/NOT)       | 3           | 2                     | 0        | 3               | 8      |
| 4   | EST — discovery & estimation | 0           | 0                     | 5        | 5               | 10     |
| 5   | CRM (ADM)                    | 0           | 0                     | 2        | 3               | 5      |
| 6   | MKT — marketplace            | 0           | 0                     | 4        | 2               | 6      |
| 7   | BID — bidding & selection    | 0           | 0                     | 4        | 0               | 4      |
| 8   | MSG — collaboration          | 0           | 0                     | 3        | 1               | 4      |
| 9   | DEL — delivery               | 0           | 0                     | 6        | 1               | 7      |
| 10  | QUO — agency quotes          | 0           | 0                     | 2        | 0               | 2      |
| 11  | FIN — money                  | 0           | 0                     | 9        | 2               | 11     |
| 12  | REV — trust                  | 0           | 0                     | 2        | 1               | 3      |
| 13  | ADM — settings & ops         | 0           | 0                     | 6        | 0               | 6      |
|     | **Total**                    | **14**      | **2**                 | **43**   | **23**          | **82** |

Entities counted as one row per stored record type (a parent and its child records are separate rows where the prototypes store them separately).

---

## 2. IAM — staff identity (`src/modules/staff-auth`)

| Entity                  | Status        | Collection                    | API                                       | Admin consumer          | Decisions                 |
| ----------------------- | ------------- | ----------------------------- | ----------------------------------------- | ----------------------- | ------------------------- |
| StaffUser               | `IMPLEMENTED` | `staff`                       | `/api/v1/staff/**`                        | `features/staff` (live) | SA-01…SA-03, SA-13, SA-16 |
| StaffSession            | `IMPLEMENTED` | `staff_sessions`              | `/staff/auth/*`, `/staff/sessions`        | `features/staff` (live) | SA-05…SA-07               |
| StaffToken              | `IMPLEMENTED` | `staff_tokens`                | `/staff/auth/invitations*`, `/password/*` | invite/reset pages      | SA-10, SA-11              |
| StaffTwoFactorChallenge | `IMPLEMENTED` | `staff_two_factor_challenges` | `/staff/auth/2fa/*`                       | two-step sign-in        | SA-25…SA-28               |
| StaffLoginAttempt       | `IMPLEMENTED` | `staff_login_attempts`        | (internal to login)                       | —                       | SA-09                     |

### E-IAM-01 · StaffUser

- **Purpose:** a staff member who signs in to the admin console; carries role, status and personal session timeout.
- **Model:** `StaffModel` (`src/modules/staff-auth/models/staff.model.ts`) → `staff`, `timestamps`, `versionKey:false`.
- **Fields:** `email` (unique, lowercased), `name`, `role` (`admin|analyst|finance|support`), `status` (`invited|active|suspended`), `passwordHash` (`select:false`), `sessionIdleMinutes` (30/60/480/720), `twoFactorEnabled`, `twoFactorSecret` (sealed, `select:false`), `twoFactorLastStep`, `twoFactorRecoveryHashes`, `lastLoginAt`, `passwordChangedAt`, `suspendedAt`, `invitedBy` (ref `Staff`), `createdAt`, `updatedAt`.
- **Relationships:** 1–* StaffSession, StaffToken, StaffTwoFactorChallenge; self-reference `invitedBy`.
- **Owner:** `staff-auth` (model + service); no other module writes it.
- **API exposure:** `GET /staff/members`, `PATCH /staff/members/:id/role`, `POST /staff/members/:id/suspend|reactivate|2fa/reset`, `GET /staff/auth/me`, `PATCH /staff/auth/me/preferences`.
- **Frontend consumers:** admin `features/staff` (real API), `features/auth` sign-in flow.
- **States:** `invited → active` (invitation accepted) · `active → suspended` · `suspended → active` (reactivate, audited). Last active admin cannot be suspended, demoted or deleted (SA-13).
- **Constraints:** unique normalised email; role/permission mapping fixed (SA-03, SA-16); suspended staff sessions revoked immediately and status re-read on every request (AUTH-12); `passwordHash`/`twoFactorSecret` never projected by default.
- **Missing:** no staff deletion route (only status change); no SSO (SA-20).
- **Open decisions:** none for this phase; SSO would need a new decision.

### E-IAM-02 · StaffSession

- **Purpose:** one live staff sign-in; the only place a session token is validated.
- **Model:** `StaffSessionModel` → `staff_sessions`.
- **Fields:** `staffId` (ref, indexed), `tokenHash` (unique), `lastSeenAt`, `expiresAt` (TTL index), `userAgent`, `revokedAt`, `revokeReason`.
- **Relationships:** *–1 StaffUser.
- **API:** `POST /staff/auth/login|logout|logout-all`, `GET /staff/sessions`, `DELETE /staff/sessions/:id`.
- **States:** active → revoked (logout, admin revoke, role/status/password change) or expired (12 h absolute, per-staff idle).
- **Constraints:** only the SHA-256 hash is stored (AUTH-04); idle expiry is evaluated server-side and the cookie is never extended; rotation = revoke-all on privilege change (SA-07).
- **Missing:** no per-device label beyond `userAgent`; no session count cap (AUTH-10 allows multiple).

### E-IAM-03 · StaffToken

- **Purpose:** single-use, hashed purpose token for invitations and password resets.
- **Model:** `StaffTokenModel` → `staff_tokens`.
- **Fields:** `staffId`, `purpose` (`invite|password_reset`), `tokenHash` (unique), `expiresAt` (TTL with 7-day retention for expiry auditing), `usedAt`, `expiryAuditedAt`.
- **States:** issued → consumed (`usedAt`) → expired; expiry is audited by a 15-minute sweep job.
- **Constraints:** single use, hashed at rest, invite 72 h / reset 1 h (SA-10, SA-11).

### E-IAM-04 · StaffTwoFactorChallenge

- **Purpose:** short-lived proof that a correct password was supplied but TOTP is still outstanding; no session exists until it is consumed.
- **Model:** `StaffTwoFactorChallengeModel` → `staff_two_factor_challenges`.
- **Fields:** `staffId`, `kind` (`verify|enroll`), `tokenHash` (unique), `attemptsLeft`, `pendingSecret` (`select:false`, sealed), `expiresAt` (TTL).
- **States:** issued → consumed or burned after 5 attempts / expiry.
- **Constraints:** replay of a used 30-second TOTP step is refused (`twoFactorLastStep`); recovery codes are single-use hashes on the StaffUser (SA-26).

### E-IAM-05 · StaffLoginAttempt

- **Purpose:** progressive per-account sign-in delay counter (never a lockout).
- **Model:** `StaffLoginAttemptModel` → `staff_login_attempts`.
- **Fields:** `_id` (email/IP derived key string), `failures`, `lastFailedAt`, `expiresAt` (TTL).
- **Constraints:** IP blocked 15 min after 5 failures; successful sign-ins do not count (SA-09).

---

## 3. IAM — customer identity (`src/modules/user-auth`)

| Entity                   | Status            | Collection                | API                                         | Web consumer                                | Decisions                       |
| ------------------------ | ----------------- | ------------------------- | ------------------------------------------- | ------------------------------------------- | ------------------------------- |
| User (account)           | `IMPLEMENTED`     | `users`                   | `/api/v1/auth/**`                           | `features/auth`, `lib/customer-auth` (live) | UA-01, UA-04, UA-05             |
| UserRole                 | `IMPLEMENTED`     | `user_roles`              | `/auth/signup`, `/auth/google`, `/auth/me`  | auth flow                                   | UA-02                           |
| UserSession              | `IMPLEMENTED`     | `user_sessions`           | `/auth/sessions`, `/auth/logout*`           | Security settings                           | UA-16…UA-19                     |
| UserToken                | `IMPLEMENTED`     | `user_tokens`             | `/auth/password/*`, `/auth/account/export*` | forgot/reset/export                         | UA-07, DS-08                    |
| UserVerificationCode     | `IMPLEMENTED`     | `user_verification_codes` | `/auth/verify-email*`                       | OTP step                                    | UA-06                           |
| UserLoginAttempt         | `IMPLEMENTED`     | `user_login_attempts`     | (internal to login)                         | —                                           | UA-08                           |
| ClientProfile            | `NOT IMPLEMENTED` | —                         | —                                           | Settings → Profile (name only today)        | M7, X-AUTH-01                   |
| Agency                   | `NOT IMPLEMENTED` | —                         | —                                           | Profile & verification page                 | M7, X-AUTH-03                   |
| AgencyMember             | `NOT IMPLEMENTED` | —                         | —                                           | Settings → Team                             | UA-03 (out of scope this phase) |
| VerificationApplication  | `PROPOSED`        | —                         | —                                           | admin `features/agency-vetting` (mock)      | M7/M8, X-AUTH-03                |
| GuestLink / ProposalLink | `NOT IMPLEMENTED` | —                         | —                                           | agency "private client link"                | X-AUTH-04, UA-23                |

### E-IAM-06 · User

- **Purpose:** a customer account (client or agency). Deliberately holds **no role** column.
- **Model:** `UserModel` → `users`.
- **Fields:** `email` (unique, lowercased), `name`, `status` (`pending|active|suspended`), `passwordHash` (`select:false`), `googleSubject` (unique when present, partial index), `emailVerifiedAt`, `phone` (optional, unverified), `termsVersion`, `termsAcceptedAt`, `lastLoginAt`, `passwordChangedAt`, `suspendedAt`, `preferences{language, outputLanguage, timezone, weekStart, notifications{productUpdates, marketing}}`, `deletionScheduledAt` (sparse index), `erasedAt`.
- **Relationships:** 1–* UserRole, UserSession, UserToken, UserVerificationCode.
- **Owner:** `user-auth` only.
- **API:** `/api/v1/auth/signup|verify-email|login|google|profile|me|account/deletion|account/export`.
- **Frontend consumers:** web `AuthGate`/`PrivacyPanel` via its BFF (`scopewise-web/src/lib/customer-auth`). Admin reads customer _audit events_ only (no user list — N-ADM-01 open).
- **States:** `pending` (email unverified, sign-in refused) → `active` → `suspended`; deletion path `deletionScheduledAt` set → cancelled by sign-in → erased by job (`erasedAt`).
- **Constraints:** one role per user (UA-02); no email change (UA-22); Google links only when both sides are verified, with an explicit pending-account takeover rule (UA-13, UA-13a); Turnstile guarded sign-up in production (UA-09).
- **Missing:** no admin list/detail/suspend surface (N-ADM-01 open); no phone verification.
- **Open decisions:** X-AUTH-05 suspension policy (mechanics exist, policy does not); DS-11 (project/message data on deletion).

### E-IAM-07 · UserRole

- **Purpose:** membership table so one person can later hold both roles without a migration; today exactly one row per user.
- **Model:** `UserRoleModel` → `user_roles`; fields `userId` (ref), `role` (`client|agency`), `createdAt`.
- **Constraints:** unique `(userId, role)`; role chosen at sign-up and not changeable (UA-02). Prototype "switch role" is dropped.
- **Readers:** web auth response; ownership policy (`src/modules/user-auth/policy/customer-policy.ts`).

### E-IAM-08 · UserSession

- **Purpose:** customer sign-in with remember-me semantics.
- **Model:** `UserSessionModel` → `user_sessions`.
- **Fields:** `userId`, `tokenHash` (unique), `persistent` (remember me), `lastSeenAt`, `expiresAt` (TTL), `userAgent`, `revokedAt`, `revokeReason`.
- **States:** active → revoked / expired. `persistent=false` → session cookie + 12 h absolute; `persistent=true` → 30 days with 7 days idle (UA-17).
- **Missing:** no "sign-out everyone else on password change" test at the web layer beyond server revoke-all (implemented server-side).

### E-IAM-09 · UserToken / E-IAM-10 · UserVerificationCode / E-IAM-11 · UserLoginAttempt

- `UserToken` → `user_tokens`: `purpose` (`password_reset|data_export`), hashed token, `expiresAt` TTL, `usedAt`. Reset link 1 h single use, ends all sessions (UA-07); export link 24 h, sign-in required (DS-08).
- `UserVerificationCode` → `user_verification_codes`: `_id` = userId, hashed 6-digit code, `codeExpiresAt` (10 min), `failedAttempts` (5-try lock), `lastSentAt` (30 s resend), window counters (5/hour), `purgeAt` TTL (UA-06).
- `UserLoginAttempt` → `user_login_attempts`: same shape as E-IAM-05, per-email/IP delay plus IP block (UA-08).

### E-IAM-12 … E-IAM-16 · Customer domain entities not built

- **ClientProfile / Agency (PROPOSED, M7):** web keeps a prototype `Agency` type (`scopewise-web/src/features/workspace/types.ts`: id, name, tier, fit, weeks, team, milestones, proof, review, response, deviation, label, city). No server model. Blocked by X-MKT-01 (taxonomy), X-MSG-01 (contact rule on profile text).
- **AgencyMember (NOT IMPLEMENTED):** deliberately out of scope (UA-03); mobile-team seats need a new decision.
- **VerificationApplication (PROPOSED, M7/M8):** admin `features/agency-vetting/types.ts` defines `AgencyApplication` (status `new|review|more|rejected|verified`, tier `listed|verified|proven`, seven checks, references, notes, affiliation, documents). Not approved policy (X-AUTH-03 is OPEN, requirements "MISSING INFORMATION").
- **GuestLink / ProposalLink (NOT IMPLEMENTED):** capability token for "client confirms scope"; lifetime/revocation/scope undecided (X-AUTH-04, UA-23 defers to M13).

---

## 4. Platform foundations (`src/shared/**`, `src/modules/media`, `src/modules/notifications`)

| Entity                                                  | Status                  | Collection                             | Producer                                | Consumer                                       | Decisions                                                  |
| ------------------------------------------------------- | ----------------------- | -------------------------------------- | --------------------------------------- | ---------------------------------------------- | ---------------------------------------------------------- |
| AuditEvent                                              | `IMPLEMENTED`           | `audit_events`                         | every mutation service                  | `GET /staff/audit`, admin audit page           | SA-21…SA-24, AUDIT-01…09                                   |
| JobLease                                                | `IMPLEMENTED`           | `job_leases`                           | job scheduler                           | media sweep, invite-expiry sweep, deletion job | M2-T06, ADR 0001                                           |
| RateLimit                                               | `IMPLEMENTED`           | `rate_limits`                          | per-route limiter factory               | auth/OTP/token routes                          | M2-T11                                                     |
| Media                                                   | `PARTIALLY IMPLEMENTED` | `media`                                | `MediaService.upload`                   | none (no route)                                | X-FILE-01/02 OPEN                                          |
| DeviceToken                                             | `PARTIALLY IMPLEMENTED` | `devicetokens`                         | `DeviceService`                         | none (no route)                                | X-NOT-01 OPEN                                              |
| IdempotencyRecord                                       | `PARTIALLY IMPLEMENTED` | `idempotency_records`                  | idempotency service + opt-in middleware | none (no route)                                | N-DATA-01c, RQ-09                                          |
| Outbox / StaffNotification                              | `PARTIALLY IMPLEMENTED` | `outbox_events`, `staff_notifications` | lifecycle mail producers                | mail handlers; admin bell (read-only feed)     | X-NOT-01 OPEN (no customer in-app store; UA-21 email only) |
| PlatformSetting (legal, templates, FX, calendar, flags) | `PROPOSED`              | —                                      | —                                       | admin `features/settings` (mock)               | X-POL-01, N-FIN-03                                         |

### E-INF-01 · AuditEvent

- **Purpose:** append-only security and staff-management record; the audit trail required by AUDIT-01…09 and SA-21…SA-24.
- **Model:** `AuditEventModel` → `audit_events`, `createdAt` only, `versionKey:false`, `minimize:false`.
- **Fields:** `event` (36 defined names), `actorId`, `actorEmail` (staff only; customer events store `actorEmailHash` — DS-05), `targetType` (`staff|user`), `targetId`, `ip`, `userAgent`, `requestId`, `metadata` (per-event allow-list), `createdAt`.
- **Indexes:** `createdAt -1`; `(event, createdAt)`; `(actorId, createdAt)`; `(targetId, createdAt)`; `(actorEmailHash, createdAt)` sparse.
- **Constraints:** updates and deletes are rejected by schema middleware _and_ by a restricted database role in production (AUDIT-07); written in the same transaction as the state change (SA-24); metadata allow-list enforced in `AuditService` (AUDIT-05).
- **API:** `GET /api/v1/staff/audit` (admin only, AUDIT-08) with `type`/`actorId`/`targetId` filters and opaque cursor paging.
- **Frontend:** admin `features/audit-log` (live, staff + customer tabs).
- **States:** none (immutable). Retention: at least 1 year, no automatic deletion (SA-23).
- **Missing:** no export (not approved), no customer-facing history view, no per-domain event families yet (only `staff.*` and `user.*` exist).
- **Open decisions:** AUDIT-02 (actor identity) is covered by SA-22 and DS-05 (approved G1-02, 2026-12-14); AUDIT-03 (target snapshot) is still `PROPOSED`; new domain events must be added to `audit_event_metadata` before use.

### E-INF-02 · JobLease

- **Purpose:** leader lock + retry bookkeeping for the Mongo-backed scheduler so several API instances never run the same job twice.
- **Model:** `JobLeaseModel` → `job_leases`; `_id` = job name.
- **Fields:** `owner` (null when idle), `nextRunAt`, `lastStartedAt`, `lastFinishedAt`, `lastDurationMs`, `lastStatus` (`success|failure`), `lastError`.
- **States:** idle → leased (owner set, heartbeat renewed) → released; lease loss aborts the run.
- **Missing:** only interval scheduling exists; wall-clock/cron scheduling is a later addition (ADR 0001).

### E-INF-03 · RateLimit

- **Purpose:** shared counter store for per-route limiters when more than one API instance runs.
- **Model:** `RateLimitModel` → `rate_limits`; `_id` = limiter key (IPv6-keyed), `hits`, `resetAt` (TTL index).
- **Constraints:** selected by `RATE_LIMIT_STORE=memory|mongo`; the global limiter stays in memory and skips `/health`.

### E-FIL-01 · Media

- **Purpose:** the record of truth for "what this deployment may delete" in Cloudinary; supports the tombstone sweep.
- **Model:** `MediaModel` → `media`.
- **Fields:** `publicId` (unique), `url` (**public URL**), `scope` (folder, pattern-validated, indexed), `resourceType` (`image|video|raw`), `format`, `bytes`, `width`, `height`, `status` (`active|deleting`), `ownerId` (indexed, optional), timestamps.
- **Indexes:** `publicId` unique; `scope`; `ownerId`; `(status, updatedAt)` for the sweep.
- **States:** `active → deleting` (tombstone) → removed by `mediaCleanupJob`; a crash leaves the tombstone for the sweep.
- **Missing:** no route, no authorization, no resource link (project/agreement/message), no signed/short-lived access, 10 MiB cap only. The stored `url` is a public Cloudinary URL — suitability for confidential documents is `X-FILE-02` (OPEN).

### E-NOT-01 · DeviceToken

- **Purpose:** one push registration per browser/app installation (not per account), so a shared device never receives another person's notification.
- **Model:** `DeviceTokenModel` → `devicetokens` (**collection name deviates from the snake_case convention**; noted in the schema proposals).
- **Fields:** `ownerId` (indexed), `token` (unique), `platform` (`web|android|ios`), `deviceName`, `active`, `lastSeenAt`, timestamps.
- **Missing:** no route, no notification store, no preference model, no outbox (X-NOT-01 OPEN).

---

## 5. EST — discovery and estimation

| Entity                                   | Status            | Evidence of shape                                                                 | Owner (planned)              | Decisions           |
| ---------------------------------------- | ----------------- | --------------------------------------------------------------------------------- | ---------------------------- | ------------------- |
| Brief                                    | `NOT IMPLEMENTED` | web `quick-estimate` state (`brief`, stage machine)                               | `modules/brief` (M9)         | X-AI-02             |
| Answers / question set                   | `NOT IMPLEMENTED` | web `Question`, `Answers`, `QuestionId`                                           | `modules/brief` (M9)         | N-AI-01             |
| ScopeVersion + ScopeItem                 | `PROPOSED`        | web `DerivedScope`, `ScopeItem`; admin `ReviewScopeItem`                          | `modules/scope` (M9)         | RQ-04, EST-06       |
| FeatureLibraryItem                       | `PROPOSED`        | admin `LibraryFeature` (o/m/p hours, mvp), `VersionEntry`                         | `modules/library` (M9)       | N-AI-02             |
| RateCard                                 | `PROPOSED`        | admin `RateKey` (`ux,fe,be,mob,qa,pmPct,blended`), `RateUpdate`                   | `modules/library` (M9)       | N-AI-02, X-FIN-04   |
| EstimateRule                             | `PROPOSED`        | admin `RuleKey` (`med, pctl, contingency`)                                        | `modules/estimation` (M9)    | N-AI-01             |
| Estimate (snapshot)                      | `PROPOSED`        | web `Estimate` (full/mvp ranges, roles, drivers, weeks, year-1, risk, validUntil) | `modules/estimation` (M9)    | RQ-06, N-AI-01      |
| ReviewRequest                            | `PROPOSED`        | admin `ReviewRequest` + drafted contract `openapi.review-queue.proposal.yaml`     | `modules/review-queue` (M5)  | RQ-01…18            |
| Consultation                             | `PROPOSED`        | admin `Consultation` (channel, owner, open questions, outcome)                    | `modules/consultations` (M9) | N-AI-01             |
| AiProposal / AiUsage / CalibrationRecord | `PROPOSED`        | admin `ai-quality`, `calibration` types                                           | `modules/ai` (M9)            | X-AI-01/02, N-AI-02 |

**Notes that matter for schema work**

- An estimate is an **immutable snapshot** referencing the versions it was computed from (feature library, rate card, rules, scope version). RQ-06 owns "estimate ownership"; until it is decided the snapshot field set stays `PROPOSED`.
- The estimation engine currently exists only in `scopewise-web/src/features/quick-estimate/` (client-side). M9-T05 requires server-side parity vectors from that engine; **the web engine is the oracle, not a contract**.
- `ReviewRequest` is the only estimation entity with a written (unapproved) API: list, summary, options, detail, `PATCH`, `approve`, `return`. Its prototype fields include `version`-less optimistic UI, `slaDueAt`, snapshots of project/client/company.
- No AI provider exists in code; `.env.example` names `AI_BASE_URL/AI_API_KEY/AI_MODEL` placeholders that are **not** in the env schema (see environment policy).

---

## 6. CRM (admin-only, M9) — `NOT IMPLEMENTED`

| Entity                                     | Status     | Prototype shape                                                                                                                                                                                                            |
| ------------------------------------------ | ---------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| CrmLead                                    | `PROPOSED` | admin `features/crm/types.ts`: kind, stage (16 client / 7 agency stages), owner, value, SLA, drop-off, lost reason, estimate date, reminder, scope/proposal/bid/conversation/change-request/consultation/account summaries |
| LeadTask / LeadMessage / LeadTimelineEvent | `PROPOSED` | child records nested inside the prototype lead                                                                                                                                                                             |
| LeadOutcome                                | `PROPOSED` | `won                                                                                                                                                                                                                       | lost | reopen` + lost reason/note |
| LeadReminder                               | `PROPOSED` | channel + time                                                                                                                                                                                                             |
| CrmRules                                   | `PROPOSED` | SLA hours, estimate validity, expiry window, forecast probabilities (prototype copy, not policy)                                                                                                                           |

The prototype nests children inside the lead. When this is modelled for real, the CRM policy is `UNKNOWN — INVESTIGATION REQUIRED` (M9-T18). Nothing is approved; no collection exists.

---

## 7. MKT — marketplace projects and listings

| Entity                               | Status            | Prototype shape                                  | Owner (planned)             | Decisions                             |
| ------------------------------------ | ----------------- | ------------------------------------------------ | --------------------------- | ------------------------------------- |
| Project (client project)             | `NOT IMPLEMENTED` | web workspace client state; admin `ScopeSummary` | `modules/projects` (M10)    | MKT-01/08, DEL-02                     |
| Listing                              | `NOT IMPLEMENTED` | web publish step (show budget, mutual NDA)       | `modules/listings` (M10)    | X-MKT-01/02                           |
| NdaRecord                            | `PROPOSED`        | admin `NdaRecord` (moderation → NDA tab)         | `modules/nda` (M10)         | X-MKT-02                              |
| MarketplaceProject (moderation view) | `PROPOSED`        | admin `MarketplaceProject` (status `live         | held                        | removed`)                             | `modules/moderation` (M10)     | X-AUTH-05 |
| ModerationFlag                       | `PROPOSED`        | admin `ModerationFlag` (kind `contact            | price                       | duplicate`, severity, status, action) | `modules/moderation` (M12/M10) | X-MSG-01  |
| SponsoredCampaign                    | `PROPOSED`        | admin `sponsorship` + `crm.agency.sponsorships`  | `modules/sponsorship` (M10) | X-FIN-02, X-MKT-01                    |

**Risks recorded, not resolved:** the fit-score weights (25/20/20/15/10/10), the "partners under 60 are not listed" rule and the labels BEST MATCH / SPONSORED / AFFILIATED are prototype values that only become schema when `X-MKT-01` is approved. Project lifecycle is undefined (`MKT-08`, and no decision row exists for the delivery state machine — M13-T01).

---

## 8. BID — bids and agency selection

| Entity                        | Status            | Prototype shape                                                               | Owner (planned)                           | Decisions          |
| ----------------------------- | ----------------- | ----------------------------------------------------------------------------- | ----------------------------------------- | ------------------ |
| Bid + BidVersion              | `NOT IMPLEMENTED` | web `Agency`/compare, admin `BidSummary` (amount, weeks, fit, leftOut, state) | `modules/bids` (M11)                      | X-MKT-01, X-FIN-02 |
| Shortlist                     | `NOT IMPLEMENTED` | web `client.shortlisted` (max 3 in copy)                                      | `modules/bids` (M11)                      | —                  |
| Connection (contact unlock)   | `NOT IMPLEMENTED` | web `client.approved`                                                         | `modules/connections` (M11)               | X-MSG-01           |
| IntroductionRecord (fee once) | `NOT IMPLEMENTED` | — (fee copy only)                                                             | `modules/connections` (M11) + M14 billing | X-FIN-02, BID-07   |

The **bid form does not exist in the UI** (plan §15 blocker 15); only the comparison/shortlist/select steps do. Schema work cannot start before the bid rules (`M11-T01`) are decided.

---

## 9. MSG — collaboration

| Entity           | Status            | Prototype shape                                                                                                       | Owner (planned)               | Decisions    |
| ---------------- | ----------------- | --------------------------------------------------------------------------------------------------------------------- | ----------------------------- | ------------ |
| Conversation     | `NOT IMPLEMENTED` | web `Conversation` (participants, project, city/timezone/languages, unread, starred, archived, notes, locked, market) | `modules/conversations` (M12) | X-MSG-01     |
| Message          | `PROPOSED`        | web `ConversationMessage` (`text                                                                                      | file                          | offer        | system`, `from: me | them | system`) | `modules/messages` (M12) | X-MSG-01 |
| ParticipantState | `PROPOSED`        | web per-conversation `unread`, `starred`, `archived`, `seenAt`, `notes`                                               | `modules/messages` (M12)      | —            |
| Attachment       | `PROPOSED`        | web `ConversationMessageFile` + `WorkspaceFile`                                                                       | reuses Media (E-FIL-01)       | X-FILE-01/02 |

**Rules the schema must eventually serve (not approved yet):** contact-information blocking before connection approval is enforced server-side across messages, files, profiles and bids (`X-MSG-01`); thread membership derives from a Connection or Quote, so Conversation cannot be created standalone; staff access to threads is `UNKNOWN — INVESTIGATION REQUIRED`.
**No streaming transport exists** (no WebSocket/SSE in the server); typing indicators and real-time delivery are decided in `X-MSG-01`.

---

## 10. DEL — delivery and change management

| Entity                           | Status            | Prototype shape                                                          | Owner (planned)              | Decisions                                                 |
| -------------------------------- | ----------------- | ------------------------------------------------------------------------ | ---------------------------- | --------------------------------------------------------- |
| Agreement (+versions)            | `NOT IMPLEMENTED` | web `clientStep` agreement stage; 6 prototype stages                     | `modules/agreements` (M13)   | legal e-sign approach `UNKNOWN`                           |
| Milestone                        | `NOT IMPLEMENTED` | web milestones step (share %, due weeks)                                 | `modules/milestones` (M13)   | X-FIN-03; no decision row for the state machine (M13-T01) |
| Deliverable                      | `NOT IMPLEMENTED` | web delivery/submit step                                                 | `modules/deliverables` (M13) | —                                                         |
| ChangeRequest                    | `PROPOSED`        | admin `ChangeRequest` (scope version, costCents, weeks, status `awaiting | approved                     | rejected`, notes)                                         | `modules/changes` (M13) | —   |
| Task (kickoff/backlog)           | `NOT IMPLEMENTED` | web `agency.kickoff` booleans only                                       | `modules/tasks` (M13)        | DEL-12 `UNKNOWN`                                          |
| ProjectReview (milestone review) | `NOT IMPLEMENTED` | web `client.approvedMilestone`                                           | `modules/milestones` (M13)   | X-FIN-03                                                  |
| DeliveryActivity                 | `NOT IMPLEMENTED` | web timeline strings                                                     | audit + activity feed (M13)  | AUDIT-*                                                   |

Nothing here has a model, and the milestone money states overlap FIN (§12). The overlap is the reason the plan forbids implementing M13 delivery before the (missing) delivery state-machine decision.

---

## 11. QUO — agency quotes for their own clients

| Entity                             | Status            | Prototype shape                                                                               | Owner (planned)        | Decisions             |
| ---------------------------------- | ----------------- | --------------------------------------------------------------------------------------------- | ---------------------- | --------------------- |
| Quote (+versions)                  | `NOT IMPLEMENTED` | web `agency` state (`quoteTitle`, `client`, `brief`, `currency`, `keys`, `sent`, `confirmed`) | `modules/quotes` (M13) | N-QUOTE-01            |
| ProposalLink (private client link) | `NOT IMPLEMENTED` | web `agency.linkCopied`, `confirmed`                                                          | `modules/quotes` (M13) | X-AUTH-04, N-QUOTE-01 |

Same shape as a client Project + Scope + Estimate, but with no marketplace listing. Whether it shares the project entities or gets its own is part of `N-QUOTE-01`; modelling it twice is the main duplicate-ownership risk in this area (see the ownership map).

---

## 12. FIN — money (all blocked)

| Entity                         | Status            | Prototype shape                                                                                            | Owner (planned)                   | Decisions                |
| ------------------------------ | ----------------- | ---------------------------------------------------------------------------------------------------------- | --------------------------------- | ------------------------ |
| MilestoneFunds / PaymentIntent | `NOT IMPLEMENTED` | admin `FundMilestone` (`status: proc                                                                       | held                              | submitted                | changes                                  | dispute                       | released           | refunded`, `releaseHow`, `splitPercent`, `refundedCents`, `autoReleaseAt`) | `modules/payments` (M14) | X-FIN-01/03 |
| LedgerEntry                    | `PROPOSED`        | admin `Revenue.LedgerEntry` (stream, amount, at, reversal marker)                                          | `modules/ledger` (M14)            | X-FIN-04                 |
| FeeSchedule + FeeVersion       | `PROPOSED`        | admin `FeeVersion` (category, amount, unit, currency, effectiveFrom, tax, region, keepExisting, createdBy) | `modules/fees` (M14)              | X-FIN-02                 |
| Subscription                   | `PROPOSED`        | admin `Subscription` (plan, status `active                                                                 | past_due                          | trial                    | canceled`, method, nextBilling, failure) | `modules/subscriptions` (M14) | X-FIN-02           |
| GatewayEvent                   | `PROPOSED`        | admin `GatewayEvent` (type, reference, amount, currency, status `processed                                 | retrying                          | needs_action`)           | `modules/payments` (M14)                 | X-FIN-01                      |
| Invoice                        | `PROPOSED`        | admin `Invoice` (billedTo, purpose, amountCents, status `paid                                              | failed`)                          | `modules/invoices` (M14) | N-FIN-05                                 |
| Payout / Withdrawal            | `PROPOSED`        | admin `Payout` (method, accountName, businessName, methodVerified, openFlag, status `review                | sent                              | paid                     | failed`, approvedBy, reason)             | `modules/payouts` (M14)       | N-FIN-01, X-FIN-05 |
| PayoutMethod                   | `NOT IMPLEMENTED` | web Payments page shows balances only; withdrawal is disabled                                              | `modules/payouts` (M14)           | N-FIN-01                 |
| Refund                         | `PROPOSED`        | admin `FundRefund` (project, milestone, amountCents, to, why, status)                                      | `modules/refunds` (M14)           | N-FIN-02                 |
| ReconciliationRun              | `NOT IMPLEMENTED` | — (prototype shows a client-money equation in copy only)                                                   | `modules/reconciliation` (M14)    | N-FIN-04                 |
| Wallet (projection)            | `PROPOSED`        | web Payments page: three stats                                                                             | `modules/ledger` read model (M14) | N-FIN-01                 |

**Hard constraints already decided elsewhere and needed by any FIN schema:** all amounts computed server-side from versioned config; integer minor units + ISO-4217 (**X-FIN-04 decided 2026-12-13**, launch scope BDT only; see [ADR 0002](./adr/0002-money-representation.md)); append-only ledger; state change + ledger + audit + idempotency in one transaction (SA-24 pattern); `Idempotency-Key` on money commands (**N-DATA-01c deferred to M2-T05**). The representation is settled; rounding, sign, ledger-direction and FX policy are still deferred, so no money endpoint may be written before those are approved.

---

## 13. REV — reviews and disputes

| Entity                                  | Status            | Prototype shape                                                        | Owner (planned) | Decisions                                                                         |
| --------------------------------------- | ----------------- | ---------------------------------------------------------------------- | --------------- | --------------------------------------------------------------------------------- |
| Review                                  | `PROPOSED`        | admin `ModerationReview` (agency, client, stars, text, status `pending | published       | hidden`, flag); web verified-review step (stars + text)                           | `modules/reviews` (M15) | X-MKT-03                                              |
| Dispute (+Evidence, Ask, Note, Outcome) | `PROPOSED`        | admin `Dispute` (`status: open                                         | info            | resolved`, statements, locked scope, evidence files, ask, notes, outcome `release | refund                  | split`with`agencyPercent`and written reason,`fundId`) | `modules/disputes` (M15) | X-FIN-03, X-FIN-05 |
| Appeal                                  | `NOT IMPLEMENTED` | —                                                                      | —               | N-MKT-04 (UNKNOWN whether wanted)                                                 |

The dispute record is keyed to a milestone fund (`fundId`), so it cannot be modelled before FIN. The prototype has no client-facing dispute UI.

---

## 14. ADM — settings and operations

| Entity                                   | Status     | Prototype shape                                                                                            | Owner (planned)             | Decisions               |
| ---------------------------------------- | ---------- | ---------------------------------------------------------------------------------------------------------- | --------------------------- | ----------------------- |
| LegalPage (versioned)                    | `PROPOSED` | admin `LegalPage` (key, version, at, status `Live                                                          | Draft`, lawyer flag)        | `modules/settings` (M4) | X-POL-01 |
| DeletionRequest (admin view)             | `PROPOSED` | admin `DeletionRequest` (user, what, status) — server side exists as `User.deletionScheduledAt` (E-IAM-06) | `modules/settings` (M4/M16) | DS-02…DS-04             |
| Template (email/WhatsApp)                | `PROPOSED` | admin `Template` (key, channel, text)                                                                      | `modules/settings` (M4)     | X-NOT-01, X-POL-01      |
| FxRate                                   | `PROPOSED` | admin `FxRate` (currency, rate)                                                                            | `modules/settings` (M4/M14) | N-FIN-03                |
| Holiday / Tenant calendar                | `PROPOSED` | admin `Holiday`, `Tenant` (weekend, calendar `Bangladesh                                                   | None`)                      | `modules/settings` (M4) | RQ-13    |
| AccessRecord / isoTest / service toggles | `PROPOSED` | admin `AccessRecord`, `isoTest`, `service` (reviewHours, leadHours, validityDays, deletionDays)            | `modules/settings` (M4)     | X-AUTH-08, RBAC         |
| Overview metrics / search index          | `PROPOSED` | admin `overview` (funnels, KPIs, targets), `global-search` (`lead                                          | review                      | app                     | mproj    | cr`) | read models (M4+) | N-ADM-02, RBAC |

`Tenant` in the prototype is a **demo record** (Platform + one agency workspace). There is no multi-tenant product decision, so no tenant column, key or database is modelled anywhere in the server. Do not introduce one without a decision.

---

## 15. Frontend-only state is not domain ownership

Recorded here because M1-T02 depends on it:

- **Web** (`scopewise-web/src/features/workspace/types.ts`): one `WorkspaceState` object holds role, OTP, 17 client steps and 9 agency steps, conversations, notifications, files and toasts. All of it lives in React memory (`useReducer`); nothing is sent or persisted. It is a **UI walkthrough**, not a data model.
- **Web estimation** (`features/quick-estimate`): the PERT engine, feature set and confidence bands run in the browser. It is the only working estimation logic in the project; M9-T05 treats it as the parity oracle.
- **Admin**: 19 of 21 feature repositories return `API_NOT_CONFIGURED` and fall back to in-memory mocks with `simulate*` helpers. Mock records (review requests, vetting applications, funds, disputes, fees, settings) are **not** domain entities yet.

Any table above marked `PROPOSED` or `NOT IMPLEMENTED` therefore has zero persistence and zero server authority today.

---

## 16. Findings

1. **Only identity and platform entities exist.** 14 of 82 inventoried entities are implemented; every product domain (project → bid → milestone → money → review) is unbuilt, which matches the plan's 19.6 % progress figure.
2. **Two entities are half-built and unreachable:** `Media` and `DeviceToken` have models and services but no route, no authorization and no resource link. They must not be counted as file/notification features.
3. **Audit coverage is identity-only.** `audit_event_metadata` defines 36 events, all `staff.*` or `user.*`. Product domains will need their own event families added before their mutations exist (AUDIT-01 requires it, and `AuditService` rejects an unlisted event).
4. **`devicetokens` breaks the snake_case collection convention** used everywhere else (`audit_events`, `staff_sessions`, …). Renaming later means a migration; decide before M12 writes real rows.
5. **`media.url` stores a public Cloudinary URL.** For NDAs, agreements and scope packs this conflicts with `X-FILE-02` (confidential storage). Flagged again in the schema proposals.
6. **Idempotency and notification stores are infrastructure only.** `idempotency_records`, `outbox_events` and `staff_notifications` exist, but no route uses idempotency and no business event produces a notification; N-DATA-01c, X-NOT-01 and RQ-09 are still open. SA-24 already requires state + audit + idempotency in one transaction, so the idempotency store must be completed atomically with the business write before any money-adjacent route adopts it.
7. **The estimate engine exists twice conceptually** (web now, server in M9) and the prototype's Review Request duplicates its numbers as `items`/`estimate` snapshots. RQ-06 (estimate ownership) must decide which one is authoritative before either is stored.
8. **No entity has a `version` field** for optimistic concurrency (RQ-08 is `PROPOSED`). Adding it later to a populated collection is a data migration, so the decision should land before M5.
9. **`deletionScheduledAt` is the only retention field**; `N-FILE-01` (file/document retention) has no field anywhere.
10. **No model declares a schema version marker**, so any future field rename needs an explicit migration path (index/seed tooling exists, a migration tool does not).

---

## 17. Unresolved decisions referenced by this inventory

| Decision                   | What it blocks in this document                                                                                               |
| -------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| N-DATA-01b (pagination)    | **RESOLVED 2026-12-13:** offset for admin tables, cursor for append-heavy lists; helpers in `src/shared/http/pagination.ts`   |
| N-DATA-01c (idempotency)   | **DEFERRED 2026-12-13 to M2-T05:** route scope and retention undecided; store + opt-in middleware exist, mounted nowhere      |
| N-DATA-01d (error codes)   | **RESOLVED 2026-12-13:** `VERSION_CONFLICT` (409) and `PRECONDITION_FAILED` (412) added; idempotency codes registered, unused |
| RQ-01…18                   | ReviewRequest fields, transitions, `version`, snapshot rules                                                                  |
| X-AUTH-03, X-AUTH-05       | VerificationApplication, Agency tier/eligibility, suspension policy                                                           |
| X-MKT-01/02, X-MKT-03      | Project, Listing, ranking inputs, NDA text, Review                                                                            |
| X-MSG-01                   | Conversation/Message membership, participant state, contact rule                                                              |
| X-FILE-01/02               | Media validation, storage suitability, signed access                                                                          |
| X-NOT-01                   | Notification, preferences, outbox, templates                                                                                  |
| X-FIN-01…05, N-FIN-01…05   | every FIN row (amounts, fees, payouts, refunds, tax, FX, reconciliation)                                                      |
| X-AI-01/02, N-AI-01/02     | Brief, Estimate, AiUsage, CalibrationRecord, provider path                                                                    |
| N-QUOTE-01, X-AUTH-04      | Quote, ProposalLink/guest capability                                                                                          |
| new decision row (M13-T01) | Agreement/Milestone/Deliverable/Task state machine                                                                            |
| N-ADM-01                   | admin user-management surface for User                                                                                        |
| X-POL-01                   | LegalPage, Templates (text ownership)                                                                                         |
| X-OPS-01                   | nothing in this document; required before production storage decisions                                                        |

---

## 18. Method and verification

| Step                         | Command / source                                                                                                                                          | Result                         |
| ---------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------ |
| Model registry               | `src/shared/database/models.ts`                                                                                                                           | 16 models                      |
| Collections                  | temporary `tsx` script printing `model.collection.collectionName` for every registered model (script deleted afterwards; tree clean)                      | names in §4 and §3 headers     |
| Fields, indexes, constraints | direct read of `src/**/models/*.ts`, `src/shared/audit/audit.model.ts`, `src/shared/jobs/job-lease.model.ts`, `src/shared/rate-limit/rate-limit.model.ts` | as documented                  |
| API surface                  | `docs/openapi.json` path list                                                                                                                             | 42 paths                       |
| Audit events                 | `src/shared/audit/audit.events.ts`                                                                                                                        | 37 events, all identity-scoped |
| Admin consumers              | `grep -rl API_NOT_CONFIGURED scopewise-admin/src/features`                                                                                                | 19 of 21 ports still mock      |
| Web consumers                | `grep -r "fetch(" scopewise-web/src`                                                                                                                      | auth BFF only                  |
| Prototype shapes             | `scopewise-admin/src/features/*/types.ts`, `scopewise-web/src/features/{workspace,quick-estimate,agency-journey}/types.ts`                                | every `PROPOSED` row           |
| Baseline health              | `pnpm verify` in `scopewise-server` at HEAD `d34b782`                                                                                                     | 24 files / 217 tests pass      |

No application code, model or configuration was changed to produce this document.
