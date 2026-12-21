# Admin Platform Foundations (P1) — Contract Note

> **Status: implemented in `scopewise-server`; evidence is the code and its tests.** This note
> records what changed for clients. It approves nothing: the product decisions behind it are
> `N-NOT-02` and `N-CAL-01` in `PRODUCT_DECISIONS.md` Part M (the owner's own words). The
> authoritative wire contract is [`openapi.json`](./openapi.json); every change below is additive
> (N-DATA-01d), so existing clients keep working.

## 1. Notifications (M4-T04, X-NOT-01, N-NOT-02)

| Endpoint                               | Access  | Notes                                                                                 |
| -------------------------------------- | ------- | ------------------------------------------------------------------------------------- |
| `GET /staff/notifications`             | session | `?limit&cursor`; opaque cursor on `(createdAt,_id)`; `data.meta`; `available` is true |
| `PATCH /staff/notifications/{id}/read` | session | Idempotent by nature; a row that is not yours is a 404; returns the new unread total  |
| `POST /staff/notifications/read-all`   | session | Marks the caller's rows read; returns `updated` and the new unread total              |

- Read state belongs to the recipient. The two mutations declare audit `none` with a reason (own
  read marker, no business effect) and idempotency `repeatable`; the registry tests enforce both.
- `unreadCount` is the caller's total, not the page's.
- Producers (rows are written in the same transaction as the business change, so a rolled-back
  change leaves no notification; `sourceEventId` makes redelivery a no-op):

| Event                                        | Recipient                                 | Link                        |
| -------------------------------------------- | ----------------------------------------- | --------------------------- |
| Review assigned / reassigned to someone else | the new owner (self-assignment is silent) | `/queue?drawer=review&id=…` |
| Agency application submitted or resubmitted  | every active staff member holding `vet`   | `/vetting?drawer=app&id=…`  |
| Staff role changed, suspended, reactivated   | that staff member                         | `/overview`                 |

Rows carry no customer personal data and no free text.

## 2. Business calendar (M4-T10, N-CAL-01)

| Endpoint                         | Access                  | Notes                                                                 |
| -------------------------------- | ----------------------- | --------------------------------------------------------------------- |
| `GET /staff/settings/calendar`   | `settings` (admin only) | Stored calendar, or the default with `version: 0, isDefault: true`    |
| `PATCH /staff/settings/calendar` | `settings` (admin only) | `Idempotency-Key` required; body carries the `version` it was read at |

- Default (owner-approved, editable): Saturday–Thursday, 09:00–18:00, `Asia/Dhaka`, no holiday.
- Compare-and-set on `version` (`0` = first save). Stale version → 409 `VERSION_CONFLICT`; a save that
  changes nothing after the first one → 412. Audit event `settings.calendar_updated` is written in the
  same transaction (changed field names only).
- Internal API for the SLA work: `CalendarService.addBusinessMinutes` / `businessMinutesBetween`
  (pure clock in `business-clock.ts`, DST-safe). Nothing consumes it yet — RQ-13 (SLA targets) is
  still undecided, so `slaAtRisk` stays `pending` in the overview.

## 3. Overview (M4-T03)

`openReviews`, `assignedToMe` and `agenciesToVet` are counted, each only for a caller who holds the
permission of the queue it counts; `sections.oldestReviews` returns the five oldest open reviews as
the same summary rows `GET /staff/reviews` returns. The admin dashboard also reports ledger-derived
money metrics (`revenue`, `releasedToAgencies`, `clientMoneyHeld` in BDT minor units, and
`payoutsWaiting` count), plus `activeProjects`, `consultationsToday` and both funnels. Metrics still
without an approved definition or role access return `pending` with a truthful `reason` (never a
fabricated zero) and the admin UI renders that reason instead of a milestone placeholder.

## 4. Search (M4-T05)

New kinds `review` (audience `review`; matches reference, project and client names, never the
brief) and `app` (audience `vet`; matches the agency name). A caller without the audience gets no
section and no count. `lead`, `mproj` and `cr` stay in `pendingKinds`.

## 5. Quality gates for new staff routes (M4-T08, M4-T09)

- Routers are mounted from one list, `src/routes/staff-routers.ts`; the registry, authorization-matrix
  and audit/idempotency tests all read that list, so a new router cannot be forgotten by a test.
- The admin repository adapters have MSW contract tests (`live-adapters.contract.test.ts`) for every
  live port, including the new mutations; `api:check` and `api:mirror-check` guard the generated types.
- Denied-action counting already exists (`auth_failures_total{reason="forbidden"}`).

## 6. AI cost & quality (M9-T14, P3)

Owner decisions: N-AI-02 (propose → test → make live, immutable versions, budget) and N-AI-03 (gate: ≥ 85 % precision **and** ≥ 85 % recall on the current golden set, a code constant).

| Endpoint                                              | Notes                                                                                              |
| ----------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| `GET /staff/ai`                                       | State `version`, limits, budget, live and pending config, runs, 14-day usage, golden-set counts    |
| `GET /staff/ai/golden-cases`                          | Active cases: title, language, feature count, last result. The brief is never returned             |
| `PATCH /staff/ai/settings`                            | `dailyTokenBudget` (0 = AI off) and `perCallTokenCap`; compare-and-set; 412 if nothing changed     |
| `POST /staff/ai/proposals`                            | New immutable config version, pending; needs the state `version`; 412 if identical to live/pending |
| `POST /staff/ai/proposals/discard`                    | Pending change dropped; the version stays in history                                               |
| `POST /staff/ai/proposals/evaluate`, `/live/evaluate` | Golden-set run, recorded immutably. **409 while no provider is configured**                        |
| `POST /staff/ai/proposals/make-live`                  | Needs a passing run on the _current_ golden set; otherwise 409 with the reason                     |
| `POST /staff/ai/golden-cases`, `DELETE .../{caseId}`  | Staff-written cases; archive, never delete                                                         |

All need the `library` permission (admin, analyst). Every state change is an idempotent command except evaluation (`repeatable`: it calls a provider, which must not hold a transaction; a repeat records a new run). Audit events: `ai.settings_updated`, `ai.config_proposed`, `ai.proposal_discarded`, `ai.evaluation_recorded`, `ai.config_live`, `ai.golden_case_added`, `ai.golden_case_archived`.

Seams for M9-T08: `AiEvaluator` (`ai-evaluator.ts`, unconfigured by default), `AiService.recordUsage()` and `AiService.isEnabled()` (live config + budget set + tokens left today).

## 7. Pricing, agency rate card, brief mapping (M9-T04/T07, P3)

- **Pricing (N-RATE-01).** `POST /staff/estimates/preview` and estimate snapshots price from the _published_ platform card. Each priced line (UI/UX, Frontend, Backend, Mobile, QA) is `round half up(hours x rate)` once; the PM/BA line is its share (basis points) of the rounded build lines; the total is the sum of rounded lines. Without a published card the answer is `price: null` with `priceBlocked.row = "rate-card"`. A customer-facing snapshot exposes `lowMinor`/`highMinor`, currency, exponent and `rateCardVersion` only, and only when the confidence gate is `range`.
- **Agency rate card (N-RATE-02).** `GET/PATCH /profile/agency/rates` (BFF + agency session; any member reads, owner/manager saves). Each save is the next immutable version; send the version you read (`0` for the first). Staff read it with `GET /staff/agencies/{agencyId}/rates` (`vet`). Never on a public page.
- **Brief mapping (N-MAP-01).** `POST /staff/library/map` `{ text }` returns the matches in the published library with `strength` (strong: name/alias; weak: category), `via` and the matched `term`. Aliases (`aliases[]` on library features, 12 max, 2-60 chars) are staff-maintained and frozen into each published version. No provider is involved.

## 8. CRM, consultations, consent (M9-T18, P4)

- `GET /staff/crm` (board and list, **no message bodies**), `GET /staff/crm/leads/{id}` (drawer, with the message log). Permission `crm` (admin, support). Value is integer BDT minor units.
- Commands (all need `Idempotency-Key`): `POST /crm/leads`, `PATCH /crm/leads/{id}/stage|owner|note`, `POST /crm/leads/{id}/messages|reminders|tasks|outcome|estimate-refresh`, `PATCH /crm/leads/{id}/tasks/{taskId}`. Messages and reminders are logged, never sent.
- Stages: 16 client, 7 agency; a move may go to any stage of the lead's own kind. Outcome `won`, `lost` (reason from the fixed list required) or `reopen`; the stage is untouched.
- One open lead per (kind, email): a repeat create or capture returns the existing lead.
- Consultations: `GET /staff/consultations`, `POST /consultations` and `PATCH /consultations/{id}/owner` need `crm`; `POST /consultations/{id}/outcome` needs a session and is allowed for the assigned analyst or an admin (anyone else gets 404). No confidence is stored.
- Consent wording: `GET/PATCH /staff/settings/consent` (admin). Blank until legal sets it; web capture is refused until then.
- Public capture (web BFF): `GET /api/v1/auth/leads/consent` and `POST /api/v1/auth/leads/quick-estimate` `{ name, email, company?, project?, consentVersion }`. Always `202` with the same body for a new or known email; `412` when no wording is set or `consentVersion` is stale; `429` rate limited.

## 9. Customer notifications and marketplace operations (P5, P6)

- Customer bell (session-scoped, X-NOT-01): `GET /api/v1/auth/notifications`, `PATCH /notifications/{id}/read`, `POST /notifications/read-all`. Rows come from outbox handlers `verification.decided` and `marketplace.notice`, once per event, with fixed display text and never the staff reason. No email.
- Moderation (`moderate`): `GET /staff/marketplace/moderation` (flags, projects, bids, NDA acceptances; each list capped at 200 and `truncated` says so). Commands need `Idempotency-Key`: `POST /marketplace/flags/{id}/resolve {action, reason?}`, `POST /marketplace/projects/{id}/hold|remove {reason}`, `.../release`, `POST /marketplace/bids/{id}/hide {reason from the fixed list}`, `.../restore`, `.../remove`.
- Rules (N-MKT-05): hold and hide are reversible and remember where they came from; remove is final; a bid is removed only after being hidden; a won bid cannot be hidden and a project with a won bid cannot be removed here; a flag resolves once; `suspend` suspends the agency in the same transaction; strikes are the count of resolved warn/suspend flags and trigger nothing automatically.
- Sponsorship (`sponsor`, admin): `GET /staff/sponsorship`, `POST /sponsorship/campaigns/{id}/approve`, `.../reject {reason}`, `.../stop {reason}`. Approve needs an agency that may bid today. Final states; one open campaign per agency. No charge, no effect on the fit score.
- Money is BDT minor units. `fit` is null until the ranking service exists. Records are created today only by services (`raiseFlag`, `SponsorshipService.apply`) and tests; the customer publish and bid routes are later work.

## 10. Delivery operations (P7)

- Change requests (`moderate`): `GET /staff/change-requests`, `POST /change-requests/{id}/notes {text}`, `POST /change-requests/{id}/nudge` (409 with the hours left inside 24 hours). Staff never approve or reject; the other party decides through the `ChangeRequestService.decide` service, and approval bumps the project scope version.
- Disputes (`moderate`): `GET /staff/disputes`, `POST /disputes/{id}/ask {who, question}`, `POST /disputes/{id}/decide {kind: release|refund|split, agencyPercent, reason}` (reason 20+ characters, split 5–95). Opening freezes the milestone; a decision is final, unfreezes it with a non-monetary label, audits, and enqueues `dispute.decided {disputeId, milestoneId, fundId, kind, agencyPercent}` for the money phase. No ledger entry is written and no money moves.
- Reviews: the moderation snapshot now carries `reviews`. `POST /marketplace/reviews/{id}/publish|hide {reason}|restore|remove`. Reviews start `pending`; hide and restore are reversible; remove is final and only from hidden.
- Customer-side services exist but have no route yet: `raise`/`decide` for changes, `open`/`answer` for disputes, `submit` for reviews (hired client, completed project or approved milestone, one per project).

## 11. Money (P8, N-FIN-06)

BDT only, integer minor units. No payment partner is chosen (X-FIN-01), so nothing calls one: `recordFunding` and `failPayout` are internal commands the future webhook handler will use; no staff route can fund a milestone.

- **Ledger** (`money_ledger_entries`): append-only double entry; a posting must balance and has a unique `txKey`, so a replay writes nothing. Update/delete are refused at model level. Invariant checked daily: debits = credits and `partner_cash = client_held + agency_owed + fees_unswept + payout_in_transit + refund_in_transit + revenue`.
- **Release**: agency amount = `amount × percent` half-up; fee = half-up(agency × bps / 10 000) from the fee version in force, held in `fees_unswept`. No transaction fee scheduled → 412, nothing moves. Paths: client approval (service only, customer route not built), auto-release 14 days after submission (daily job, after 06:00 Asia/Dhaka, in-app reminders day 7 and 13, never for a disputed milestone), dispute decision (outbox `dispute.decided` → release / refund / split; refund carries no fee).
- **Payouts**: request ≥ minimum (placeholder ৳2,000) and ≤ available; `send` needs all four server-computed checks (agency eligible, method verified, account name matches the agency, no open red flag). The payout-method store is not built, so `methodVerified` is false unless set by the (future) request path.
- **Staff routes**: view `revenue` (`GET /staff/funds|revenue|payments`), fee versions `fees` (`GET /staff/fees`, `POST /staff/fees/schedule`), money actions `payouts` (admin): remind, release-run, sweep, refund confirm, payout send/reject/ask/paid. Statement entry and discrepancy resolve are `revenue` (finance). All idempotent and audited.
- **Payments** view is read-only with `providerConfigured: false`; invoices/credit notes come from `money_invoices` (M14-T13, DEMO issuer/VAT placeholders until accountant values), while subscriptions and gateway events stay empty until a provider is chosen.
- **Dev only**: `pnpm seed:fees-demo` schedules placeholder fee versions; refuses in production.

## 12. Settings content and cutover (P9, N-OPS-01)

- `GET /staff/settings` now reports each section as `live`, `readonly`, `closed` or `pending`: legal = live; privacy, templates and service levels = read-only; FX and tenants = closed (BDT only; no tenant model). Notification text stays in code; the template section lists the registered event types.
- Legal pages (`settings` permission, admin): `GET /staff/settings/legal`; `PATCH /staff/settings/legal/{page}/draft` (compare-and-set on `revision`, 0 for the first draft); `POST /staff/settings/legal/{page}/publish` (the revision must match; publishing clears the draft and appends an immutable version). Pages: privacy, terms, ranking, fees, nda. Audited as `settings.legal_draft_saved` / `settings.legal_published`.
- Public read: `GET /api/v1/auth/legal/{page}` (user BFF key) returns the latest published version in English and Bangla, or 404 until one exists. A draft is never served.
- No legal text is seeded by engineering.

## 13. Customer marketplace journey (P10, N-CJ-01)

All routes live under `/api/v1/auth/market/...`, need the customer BFF key and a customer session, and every command needs an `Idempotency-Key`. A role-scoped route answers 403 to the other role; a record that is not yours answers 404 (never 403), so an id never confirms that someone else's record exists.

| Who    | Route                                                                                                                | What it does                                                                                                                                                 |
| ------ | -------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| client | `POST /market/projects`, `PATCH /market/projects/{id}`                                                               | Create or edit a draft (title, scope lines, budget). Contact details are refused with a field error.                                                         |
| client | `POST /market/projects/{id}/publish`                                                                                 | Needs a title, at least one scope line and a budget above zero.                                                                                              |
| client | `GET /market/projects`                                                                                               | Own projects.                                                                                                                                                |
| agency | `GET /market/browse`                                                                                                 | Published projects with no agency yet. Needs verified, not suspended (412 otherwise). Never shows client contact details.                                    |
| agency | `POST /market/projects/{id}/bids`, `POST /market/bids/{id}/withdraw`, `GET /market/my-bids`                          | One live bid per project. Note (500 characters) and left-out lines are contact-filtered. Withdraw only while `submitted`.                                    |
| client | `GET /market/projects/{id}/bids`, `POST /market/bids/{id}/shortlist\|reject\|hire`                                   | Hire sets the agency on the project, marks the bid `won` and rejects the other live bids in one transaction. Others get a notice.                            |
| agency | `POST /market/projects/{id}/plan`                                                                                    | 1 to 10 milestones that add up exactly to the won bid. It can be sent again until the client accepts.                                                        |
| client | `POST /market/projects/{id}/plan/accept`                                                                             | Once. Milestone 1 becomes `in_progress`; later ones stay `planned`.                                                                                          |
| agency | `POST /market/milestones/{id}/submit`                                                                                | Needs a delivery note and a held payment (412 while there is none, because no payment partner exists yet).                                                   |
| client | `POST /market/milestones/{id}/approve`, `.../changes`                                                                | Approve calls the P8 release, then the next milestone starts; when the last is approved the project becomes `closed`. The 14-day auto-release does the same. |
| both   | `GET /market/projects/{id}`, `GET .../changes`, `GET .../disputes`, change-request raise/decide, dispute open/answer | Membership is checked first.                                                                                                                                 |
| client | `POST /market/projects/{id}/review`                                                                                  | One review, after the project is `closed`.                                                                                                                   |

Differences from the proposal wording: "hired" is recorded by the project's `agencyId` (status stays `published`), because status `closed` already means completed; milestones have a new `planned` state; project has `planStatus` (`none|proposed|accepted`) and `hiredAt`.

## 14. Estimation rules (P11, N-EST-03)

- `GET /staff/estimation/rules` (`library`): the draft, the published version, the history, the limits. Version 1 is the built-in launch values and has no row.
- `PATCH /staff/estimation/rules` (`settings`, admin only): the changed rules and the draft `version` (0 creates it). Whole numbers inside each rule's limits; a medium line at or above the high line is refused. A stale version is a 409.
- `POST /staff/estimation/rules/publish` (`settings`): creates the next immutable version. The admin who last saved the draft cannot publish it (409), unless they are the only active admin and the draft is at least 24 hours old (P12); that publish is audited with `selfPublished: true`; a draft equal to the published rules is refused (409).
- The engine reads the newest published version. Each estimate preview and each stored snapshot records `rulesVersion` in its coefficients, so an issued estimate never changes when a rule does.
- The ten rules map to coefficients: six confidence deductions, the high and medium lines, `contingency` (risk base = 1 + value/100) and `pctl` (the upper-range sigma multiple; 85 keeps the launch 1.04, any other value uses the normal quantile).

## 15. Paging, wallet, sponsorship and messages (P13)

**Cursor paging (N-DATA-01b).** A cursor is opaque. Pass the `next` from the previous page as `cursor`; `null` means the last page. Newest first, ties broken by id, so nothing repeats or is skipped. A bad cursor is a 400.

- Customer: `GET /market/projects`, `/market/browse`, `/market/my-bids`, `/market/projects/{id}/bids` (`limit` 1–50, default 20; response `next`), `/market/wallet` (payouts), `/market/projects/{id}/messages`.
- Staff: `GET /staff/disputes?cursor=` and `/staff/change-requests?cursor=` return the next 200. `GET /staff/funds?list=funds|payouts|refunds&cursor=` swaps one older list into the snapshot (the response's `next` has one cursor per list).

**Wallet (agency).** `GET /market/wallet` (available balance, the minimum, the methods, the agency's own requests). `POST /market/withdrawals {amountMinor, method, accountName}`: below the minimum or above the available balance is a 409; the request waits in `review` for staff and `methodVerified` stays false until a payment partner verifies the method, so nothing is sent without staff. The minimum is `money_settings` (default ৳1,000, a recommendation, admin-editable): `GET`/`PATCH /staff/money/settings` (`PATCH` is `payouts`, admin only).

**Sponsorship (agency).** `GET /market/sponsorship`, `POST /market/sponsorship {categories, affiliated, affiliationDisclosed}`. Needs an agency that may bid (412 otherwise), known library categories, and a disclosed affiliation. One open campaign per agency (409).

**Messages.** One conversation per project and agency (`message_threads` with an unread counter per side). A client names the `agencyId`; an agency sees only its own. Strangers get 404. Contact details are refused (400 with a field error) until the agency is hired. One bell notice per unread run. `GET /market/messages/unread` is the badge count; `GET /market/inbox` lists every conversation the caller is in (an agency sees "The client" until it is hired, N-PROF-01).

## 16. CRM drawer related records and agency completed-project stats (2026-12-21)

- `GET /staff/crm/leads/{id}` (`crm` permission) now includes a bounded `related` object alongside the CRM message log:
  - `scope` (latest locked Scope Pack + current estimate confidence/price if any), `projects` (newest up to 20),
    `proposal` (won bid → Accepted, otherwise latest visible bid → Bids in), `bids` (up to 50 across the related
    projects), `conversation` (newest 20 message summaries without file payloads), `changeRequests` (up to 50),
    `consultations` (up to 20), and for agency leads `account` (latest verification application, profile-derived
    verification/tier, sponsorship campaigns up to 10, flags up to 20).
  - `unavailable` names why a section could not be matched (no linked customer account/brief, or lead without a
    brief for scope); genuinely empty collections are empty arrays. `truncated` is true when any cap was hit.
  - Queries are batched by project id/user id (no N+1, no unbounded reads, no message file hydration) and reuse
    the existing `crm` permission; analyst/finance/support without `crm` cannot reach the route (`403`).
- Agency completed projects are counted from authoritative project lifecycle records:
  `status: "closed"` **and** `closedReason: "completed"` for the agency user id (cancelled projects and
  active/disputed/incomplete projects are excluded). The same helper feeds vetting Proven decisions, the owner
  profile view (`GET/PATCH /auth/profile/agency`), staff agency profile view, and the new public
  `GET /auth/market/agencies/{slug}` (`agencyProfilePublicSchema`, includes `completedProjects`, no staff-only
  rate/verification internals). No duplicate counter is stored; the query uses the existing
  `{ status, agencyId }` index prefix.
