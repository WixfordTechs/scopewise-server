# Review Queue — Business Decisions Register

> **Status: open decision register. No rule in this file is approved production policy.**
>
> The `Admin.html` prototype and the Admin mock repository are evidence of intended workflow, not a
> source of approved business rules. Each item below records what the prototype/mock does, what the
> backend needs, why it matters and who must approve it.

Related documents:

- [Review Queue API contract proposal](./backend-contract-review-queue.md)
- [Authentication and RBAC proposal](./authentication-and-rbac-proposal.md)
- [Proposed OpenAPI document](./openapi.review-queue.proposal.yaml)
- Admin integration blueprint: `scopewise-admin/docs/review-queue-api-integration.md`

---

## 1. Prototype baseline (evidence, not policy)

Observed in `ScopeWiseDesign/Admin.html` and the Admin mock repository:

- Review types: medium confidence, custom feature, free scope review.
- Review statuses shown in UI: open, approved, returned.
- Scope item statuses shown: confirmed, assumed, excluded, plus a “needs hours”/review state for
  custom features.
- The prototype sorts open reviews oldest-first and has tabs for all, assigned to me, medium,
  custom, scope.
- “Recently closed” shows approved and returned records.
- Default mock review deadline is 4 hours from creation.
- The estimate formula uses O/M/P hours, a blended rate, overhead, project-management percentage and
  contingency. It is demo logic.
- Approval text says “Approve and release price”; the prototype closes the review and shows a toast.
  It does **not** call payments, funding, publishing or a notification service.
- “Ask the client” requires a note and closes the review as returned.
- The prototype mutates fields immediately; the Admin implementation adds an explicit Save step.
- No approval confirmation dialog exists in the prototype.
- No audit log is visible for Review Queue actions.

These are **prototype observations**, not approvals.

---

## 2. Decision register

Status values: `OPEN`, `PROPOSED`, `APPROVED`, `DEFERRED`.

### D-01 — Review status enum

- **Prototype/mock:** `open`, `approved`, `returned`.
- **Backend need:** one canonical persisted status enum and a stable mapping to UI labels.
- **Why it matters:** controls list filters, transitions, count queries and API compatibility.
- **Options:** (a) adopt the three prototype statuses; (b) add `awaiting_client`, `cancelled`,
  `superseded`, `archived`; (c) separate lifecycle from outcome.
- **Suggested proposal:** start with `open`, `approved`, `returned`; add other states only with a
  documented transition. Do not expose internal states that the UI cannot render.
- **Owner:** Product + Backend.
- **Status:** OPEN.

### D-02 — Allowed transitions and reopening

- **Prototype/mock:** open → approved; open → returned. No reopen action in the UI.
- **Backend need:** explicit transition table; behavior when a client replies to a returned review.
- **Why it matters:** duplicate actions, audit and idempotency depend on a closed state machine.
- **Options:** (a) returned is terminal and a new review is created on resubmission; (b) returned
  reopens to `open`; (c) a separate `reopened` event/status.
- **Suggested proposal:** approved is terminal for this slice; returned may reopen only through an
  explicit future action, not implicitly. Requires product approval.
- **Owner:** Product.
- **Status:** OPEN.

### D-03 — Scope edit restrictions

- **Prototype/mock:** scope, questions, note and owner are editable while status is open; closed
  records are read-only.
- **Backend need:** which fields are editable in which states; whether submitted client content is
  immutable; whether editing a note after save is allowed.
- **Why it matters:** audit and client trust; editing a submitted brief could change the commercial
  basis.
- **Options:** (a) all scope fields editable while open; (b) brief is immutable, scope/notes editable;
  (c) an explicit “scope revision” record.
- **Suggested proposal:** brief is a snapshot and read-only; scope, questions, note and assignment
  are editable only while open. This preserves the current UI while limiting mutation.
- **Owner:** Product.
- **Status:** OPEN.

### D-04 — Custom O/M/P hour validation

- **Prototype/mock:** non-negative integers; O ≤ M ≤ P; a custom feature can be saved with M = 0 but
  approval is blocked until M > 0.
- **Backend need:** exact bounds, whether zero is allowed in draft, whether O/P may equal M, max
  values and whether hours can be edited after approval.
- **Why it matters:** estimate integrity and approval preconditions.
- **Options:** (a) preserve the current draft rule; (b) require M > 0 at save; (c) reject zero at all
  times.
- **Suggested proposal:** preserve non-negative integers, O ≤ M ≤ P, draft may temporarily contain
  zero M; approval requires a most-likely value. Confirm maximum/business bounds.
- **Owner:** Product + Estimation owner.
- **Status:** OPEN.

### D-05 — Estimate calculation ownership

- **Prototype/mock:** Admin mock calculates estimates locally from fixture hours and prototype
  constants.
- **Backend need:** authoritative calculation source, feature-library version, currency, rounding,
  tax/fees (none assumed), and whether the API returns an estimate or the client calculates it.
- **Why it matters:** pricing must not differ between screens; frontend calculations are not
  authoritative.
- **Options:** (a) backend Estimation service stores/returns estimate snapshots; (b) a shared
  calculation library used by both; (c) the frontend displays a server-provided estimate only.
- **Suggested proposal:** server owns the production estimate and returns an immutable estimate
  snapshot with each review; the prototype formula is not approved. The Review Queue never
  recomputes a production price.
- **Owner:** Product + Estimation owner + Backend.
- **Status:** OPEN.

### D-06 — Estimate validity period

- **Prototype/mock:** settings mock shows 30 days.
- **Backend need:** whether validity is displayed/stored; expiry behavior; whether the queue cares.
- **Why it matters:** a client should not rely on an expired commercial range.
- **Suggested proposal:** do not encode a validity period until Product approves it; the Review Queue
  contract has no validity field in Phase 3.
- **Owner:** Product.
- **Status:** OPEN / DEFERRED.

### D-07 — Review SLA and escalation

- **Prototype/mock:** 4-hour review deadline; overdue becomes red; overview shows SLA-at-risk.
- **Backend need:** deadline source, business calendar/timezone, pause conditions, escalation,
  notification and whether SLA is per review type or priority.
- **Why it matters:** metrics, sorting and breach alerts become production policy.
- **Options:** (a) fixed hours from creation; (b) configurable per queue/type; (c) no SLA in Phase 4.
- **Suggested proposal:** server supplies an optional `slaDueAt` from an approved policy; the
  Review Queue UI only renders it. Do not assume 4 hours. The API should allow `slaDueAt: null`.
- **Owner:** Product + Operations.
- **Status:** OPEN.

### D-08 — Assignment rules

- **Prototype/mock:** any analyst staff member can be assigned; unassigned is allowed; “Assigned to
  me” uses the current session.
- **Backend need:** who can assign, whether assignment is required before approval, workload rules,
  reassignment audit, whether assignment grants data access.
- **Why it matters:** permission and accountability boundaries.
- **Suggested proposal:** a staff member with the proposed assign permission may assign any active
  analyst; assignment does not itself grant access; assignment is audited. Confirm role mapping.
- **Owner:** Product + Backend.
- **Status:** OPEN.

### D-09 — Approval preconditions

- **Prototype/mock:** approval is blocked when a non-excluded custom feature has no most-likely hours;
  the prototype checks an `approve` capability but has no real RBAC.
- **Backend need:** final list of preconditions: permission, open status, version match, custom hours,
  open questions, required note, assignment, second approver, estimate completeness.
- **Why it matters:** approval is commercially sensitive and may cause an external release.
- **Options:** (a) only permission + custom hours; (b) all questions answered; (c) two-person approval
  above a threshold; (d) assignment required.
- **Suggested proposal:** enforce permission, open status, version and custom-hour completeness.
  Do not require all questions answered unless Product approves that rule.
- **Owner:** Product + Security.
- **Status:** OPEN.

### D-10 — Meaning of “Approve and release price”

- **Prototype/mock:** closes the review, shows “price released”, sends a mock toast. No payment,
  invoice, funding, ledger, client notification or project publishing occurs.
- **Backend need:** exact side effects, whether client notification is sent, whether project records
  are updated, whether a quote/estimate becomes visible.
- **Why it matters:** the label implies an external commercial effect.
- **Suggested proposal:** Phase 4 approval changes review state and records an audit event only.
  Price release/notification/project publication require separate approved workflows.
- **Owner:** Product + Finance + Backend.
- **Status:** OPEN. Explicitly **not** a payment-release rule.

### D-11 — Return vs clarification request

- **Prototype/mock:** “Ask the client” requires a note and closes the review as returned. There is no
  separate clarification object.
- **Backend need:** whether asking a question is a status transition, a message thread, or both;
  whether a returned review stays in the queue; whether the client can reply into the same review.
- **Why it matters:** current UI conflates “send questions” with “return the review”.
- **Options:** (a) returned status plus a note; (b) separate clarification request while review stays
  open; (c) both notes and a new message resource.
- **Suggested proposal:** for Phase 4, use the current UI semantics: a required note and returned
  status. Record a future separate message/clarification design as out of scope.
- **Owner:** Product.
- **Status:** OPEN.

### D-12 — Duplicate actions and idempotency

- **Prototype/mock:** clicking twice would transition the local mock again; second action fails once
  the status is closed.
- **Backend need:** idempotency key policy, duplicate key storage, TTL, response replay, behavior
  under retries, concurrent duplicate requests.
- **Why it matters:** approval/return may trigger notifications and audit events.
- **Options:** (a) require `Idempotency-Key` on approve/return; (b) rely only on status/version
  conflict; (c) both.
- **Suggested proposal:** support `Idempotency-Key` for approve/return; same key + same actor +
  same operation returns the original result; different payload under the same key is a conflict.
  Version checks remain mandatory.
- **Owner:** Backend + Product.
- **Status:** OPEN.

### D-13 — Concurrent edits

- **Prototype/mock:** last write wins in the local mock.
- **Backend need:** optimistic concurrency field/version, conflict response, merge behavior and UI
  refresh.
- **Why it matters:** two analysts can overwrite each other’s scope changes.
- **Options:** (a) numeric `version` in body; (b) `If-Match` ETag; (c) both.
- **Suggested proposal:** required numeric `version` on PATCH/approve/return; 409 `CONFLICT` with
  current version in `details`; frontend prompts reload. ETag may be added later.
- **Owner:** Backend + Product.
- **Status:** OPEN.

### D-14 — Audit retention and visibility

- **Prototype/mock:** mock calls an `audit()` helper but there is no backend audit store.
- **Backend need:** event schema, retention, actor/target, before/after scope, IP/request id,
  immutable storage, who can view it, export/legal hold.
- **Why it matters:** commercial approvals and permission changes need accountability.
- **Suggested proposal:** append-only audit records with staff actor, review id, action, changed field
  summary, request id, timestamp; retention and visibility require approval.
- **Owner:** Product + Security + Operations.
- **Status:** OPEN.

### D-15 — Notification responsibilities

- **Prototype/mock:** toast messages only; no real email or push.
- **Backend need:** which events notify the client, which channel, template ownership, retry/failure
  behavior, whether notification is inside the approval transaction.
- **Why it matters:** approval may promise a client notification; false success is harmful.
- **Suggested proposal:** do not send notifications in Phase 4 unless a separate approved workflow
  exists. If added, delivery must be outbox-based and must not make the API claim success before the
  notification is durably queued.
- **Owner:** Product + Operations.
- **Status:** OPEN.

### D-16 — Queue default sort and pagination

- **Prototype/mock:** oldest-first; all open mock items shown.
- **Backend need:** default sort, page size, maximum items, whether SLA priority overrides creation
  order, cursor vs page.
- **Why it matters:** the UI currently has no pagination controls; a growing queue can silently hide
  records.
- **Options:** (a) page/limit with default createdAt asc; (b) SLA due first; (c) cursor.
- **Suggested proposal:** page/limit, default `createdAt:asc`; frontend must add pagination before
  production. Page size requires Product approval.
- **Owner:** Product + Backend.
- **Status:** OPEN.

### D-17 — Search scope

- **Prototype/mock:** searches request id, project, client and company in memory.
- **Backend need:** indexed fields, case-insensitive behavior, tokenization, PII exposure, whether
  full-text search is needed.
- **Why it matters:** naive regex scans can be slow or leak data through timing.
- **Suggested proposal:** bounded prefix/substring search over approved fields only; add indexes;
  no client brief search in Phase 4. Confirm whether company should be searchable.
- **Owner:** Backend + Product.
- **Status:** OPEN.

### D-18 — “Assigned to me” and viewer identity

- **Prototype/mock:** current mock has no session, so the filter is empty; prototype uses a mock
  user.
- **Backend need:** authenticated staff id, unassigned behavior, whether `mine` means owner only.
- **Why it matters:** counts and filters must not silently show other people’s queues.
- **Suggested proposal:** `assignee=me` resolves from the authenticated session; unassigned records
  are not included in `mine`.
- **Owner:** Backend + Product.
- **Status:** OPEN until auth is implemented.

### D-19 — Client/project relationship and snapshots

- **Prototype/mock:** project, client and company are flat strings.
- **Backend need:** references to client/project records, immutable submission snapshot, handling
  renames/deletions, multi-project clients.
- **Why it matters:** a review must preserve what was submitted, even if the client profile changes.
- **Options:** (a) reference only; (b) snapshot only; (c) references plus snapshot.
- **Suggested proposal:** store optional `clientId`/`projectId` plus immutable display snapshot
  (names, company, brief, language). Confirm source records and retention.
- **Owner:** Product + Backend.
- **Status:** OPEN.

### D-20 — Final permissions and role mapping

- **Prototype/mock:** roles and nav permission strings are demo metadata; no enforcement.
- **Backend need:** final permission identifiers, role mapping, admin overrides, two-person rules.
- **Why it matters:** approval, assignment and PII visibility are authorization decisions.
- **Suggested proposal:** see [authentication-and-rbac-proposal.md](./authentication-and-rbac-proposal.md);
  all identifiers there are draft.
- **Owner:** Product + Security.
- **Status:** OPEN.

### D-21 — Suspended/deactivated staff and historical attribution

- **Prototype/mock:** staff are mock records; no suspension flow.
- **Backend need:** whether suspended staff still appear in assignment options, how their historical
  approvals display, data retention.
- **Why it matters:** audit integrity and assignment safety.
- **Suggested proposal:** suspended/deactivated staff cannot authenticate or be newly assigned;
  historical actor names remain displayable from a snapshot or safe join.
- **Owner:** Product + Security.
- **Status:** OPEN.

### D-22 — Financial side effects

- **Prototype/mock:** none.
- **Backend need:** explicit confirmation that Review Queue approval does not touch ledgers, payments,
  invoices, escrow or project funding.
- **Why it matters:** the phrase “release price” can be misread.
- **Suggested proposal:** Review Queue approval is a review workflow only; all financial effects
  require separate approved APIs and designs.
- **Owner:** Product + Finance.
- **Status:** OPEN / recommended confirmation.

---

## 3. Decisions already safe to treat as constraints

These are constraints for the proposal, not business rules:

- Do not implement financial behavior in the Review Queue.
- Do not approve or reject a review based on frontend-only checks.
- Do not claim a client notification from a toast.
- Do not use the prototype estimate formula as production pricing.
- Do not use the 4-hour mock SLA as a production SLA.
- Do not expose closed review records as editable.
- Do not trust client-supplied scope names/hours without server validation.

---

## 4. Minimum approvals before Phase 4 coding

1. D-01/D-02 review status and transitions.
2. D-03 scope edit restrictions.
3. D-04 custom-hour rules.
4. D-05 estimate ownership.
5. D-09 approval preconditions and D-10 side effects.
6. D-11 return/clarification semantics.
7. D-12/D-13 idempotency and concurrency.
8. A-01/A-02 auth/session and deployment origin.
9. A-07/A-08 RBAC and approval authority.
10. D-14 audit retention and D-15 notification scope.

Until these are approved, the Review Queue API contract remains a proposal and production
integration remains disabled.
