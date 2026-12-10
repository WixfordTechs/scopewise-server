# Backend Implementation Roadmap

> **Superseded for ordering by [`/BACKEND_IMPLEMENTATION_PLAN.md`](../../../../BACKEND_IMPLEMENTATION_PLAN.md) (2026-12-10).** Kept as historical evidence; do not update progress here.

Legend: see [README.md](./README.md). Ordered by **dependency and risk**, not by screen order.
**Nothing in a blocked track may start before its gate is satisfied.** Gates reference rows in
[open-product-decisions.md](./open-product-decisions.md).

Gate key: 🟢 can start now · 🟡 needs a named decision · 🔴 blocked on security/legal/commercial approval.

## Phase A — Foundation

| #   | Work                                                                                                                      | Gate                    | Depends on                       | Output                                                |
| --- | ------------------------------------------------------------------------------------------------------------------------- | ----------------------- | -------------------------------- | ----------------------------------------------------- |
| A1  | Architecture and DB review (module layout, repository pattern, transactions, indexes, test topology for replica sets)     | 🟢                      | —                                | Written review; test-infra gaps list                  |
| A2  | OpenAPI contract baseline: error-code additions, version/idempotency/pagination conventions, money & id conventions       | 🟡 (money/id decisions) | A1                               | Approved conventions doc + generated OpenAPI skeleton |
| A3  | Error/validation conventions applied to existing code; regenerate `docs/openapi.json`                                     | 🟢                      | A2                               | Code + tests                                          |
| A4  | **Authentication design approval** (staff + customers + guests)                                                           | 🔴                      | register §8 packet; X-AUTH-01…08 | Signed-off design                                     |
| A5  | **RBAC & authorization approval** (roles, permissions, resource rules)                                                    | 🔴                      | A4                               | Signed-off matrix                                     |
| A6  | Audit logging design + implementation (append-only, transactional)                                                        | 🔴 (AUDIT-01/04/06/09)  | A4/A5                            | Audit module                                          |
| A7  | Test infrastructure: Mongo replica-set integration tests, contract tests from OpenAPI, factories                          | 🟢                      | A1                               | CI-runnable suite                                     |
| A8  | Observability/ops readiness already present (metrics, health, logging) — extend with auth-failure and money-event metrics | 🟢                      | —                                | Dashboards/alerts spec                                |

## Phase B — Core product

| #   | Work                                                                          | Gate                                    | Depends on |
| --- | ----------------------------------------------------------------------------- | --------------------------------------- | ---------- |
| B1  | Identity & profiles (clients, agencies, staff)                                | 🔴                                      | A4–A6      |
| B2  | Brief + discovery + estimation service (server-owned estimate snapshot)       | 🟡 (AI/provider, thresholds, rate card) | B1, A2     |
| B3  | Scope Pack (entity, versions, review status)                                  | 🟡 (RQ-04/05)                           | B2         |
| B4  | Projects & marketplace (publish, visibility, eligibility, ranking read model) | 🟡 + LEGAL (ranking policy)             | B1, B3     |
| B5  | Agency verification & bids                                                    | 🟡 (X-AUTH-03)                          | B1, B4     |
| B6  | Workspace: projects, milestones (non-monetary state), tasks                   | 🟡                                      | B4, B5     |
| B7  | Messaging & conversations                                                     | 🟡 (membership, retention)              | B1, B4     |
| B8  | Files (upload authorization, validation, storage decision)                    | 🟡 + SECURITY                           | B1, A5     |
| B9  | Notifications (in-app store, outbox, push/email)                              | 🟡                                      | B7, B1     |

## Phase C — Delivery and money

| #   | Work                                                              | Gate                 | Depends on            |
| --- | ----------------------------------------------------------------- | -------------------- | --------------------- |
| C1  | Milestone state machine & deliverables / change requests          | 🟡                   | B6, B8                |
| C2  | Reviews (verified engagement, moderation)                         | 🟡                   | C1, B1                |
| C3  | Disputes (case, freeze, decision, evidence)                       | 🔴 LEGAL             | C1, A5                |
| C4  | **Ledger** (immutable, double-entry)                              | 🔴 LEGAL/COMMERCIAL  | A6, money conventions |
| C5  | **Payment provider integration** (intents, webhooks, idempotency) | 🔴 provider + LEGAL  | C4                    |
| C6  | Fees engine (versioned configuration, server-side calculation)    | 🔴 COMMERCIAL values | C4                    |
| C7  | Payout, refunds, reconciliation                                   | 🔴                   | C5, C6                |
| C8  | Subscriptions, sponsorship, introduction fees                     | 🔴 COMMERCIAL        | C5, C6, B4            |

## Phase D — Admin operations

| #   | Work                                                  | Gate                | Depends on |
| --- | ----------------------------------------------------- | ------------------- | ---------- |
| D1  | **Review Queue** (proposed contract exists)           | 🔴 RQ-01…18 + A4–A6 | B3         |
| D2  | Moderation (flags, reviews, projects, bids, NDA)      | 🔴 policy           | A5, B4–B5  |
| D3  | Verification operations (vetting queue)               | 🟡                  | B5         |
| D4  | Disputes console                                      | 🔴                  | C3         |
| D5  | Financial visibility (funds, payments, revenue, fees) | 🔴                  | C4–C8      |
| D6  | Audit & operational tools, staff management           | 🔴                  | A4–A6      |

## Phase E — Integration

| #   | Work                                                                                                                   | Gate              | Depends on |
| --- | ---------------------------------------------------------------------------------------------------------------------- | ----------------- | ---------- |
| E1  | Generate typed frontend client from **approved + implemented** OpenAPI                                                 | 🟡                | each slice |
| E2  | Contract tests (provider/consumer) in CI                                                                               | 🟢 once E1 exists | E1         |
| E3  | Public workspace data layer (repository ports, mock ↔ API) and removal of each prototype disclosure _with_ its feature | 🟡                | E1         |
| E4  | Admin integration (replace `API_NOT_CONFIGURED`)                                                                       | 🔴                | D1         |
| E5  | End-to-end tests across web/admin/server                                                                               | 🟡                | E3, E4     |
| E6  | Production-readiness & security review (threat model, pen-test, backups, secrets, rate limits)                         | 🔴                | all        |

## Recommended first slice

1. **A1, A3, A7, A8** — all 🟢, zero product risk, create the safety net.
2. Convene the approval meeting for the register's **minimum approval packet** + X-AUTH-01…04 (security owners).
3. In parallel, Product/Legal/Finance decide: money & id conventions, fee model ownership, file storage/retention, AI provider path.
4. First vertical slice after approvals: **staff auth → audit → Review Queue** (contract already drafted), because it exercises auth, RBAC,
   audit, idempotency, optimistic concurrency and transactions _without_ moving money.
5. Customer identity → brief/estimate → project/marketplace → messaging/files, then Phase C last.

## What this roadmap deliberately does not do

It does not pick a payment provider, AI provider, hosting topology, session mechanism or fee value, and does not schedule
dates — those depend on the open decisions.
