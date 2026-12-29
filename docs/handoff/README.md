# Frontend → Backend Implementation Handoff

> **Status: evidence-based handoff. Nothing in this directory approves a contract, policy, security
> design or financial rule.**
>
> **Historical (2026-12-10).** This directory records the state _before_ implementation. Backend
> feature work has since shipped — see `docs/openapi.json` (260 paths) and the workspace
> `BACKEND_IMPLEMENTATION_PLAN.md` §14/§17. Do not read the status lines below as current.

Prepared at the end of the frontend closure phase. Inspected states:

| Repository         | Branch  | HEAD inspected                                                                                                               | Notes                                                                                                          |
| ------------------ | ------- | ---------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `scopewise-server` | `mahin` | `f156ebe docs: add phase 10 decision approval register`                                                                      | Uncommitted `.env.example` change (AI test-key placeholders, unrelated to this handoff) was left untouched.    |
| `scopewise-web`    | `mahin` | `8ff405d test: verify final public website acceptance` (code: `976fd56 fix: close remaining public website acceptance gaps`) | Public site + embedded workspace prototype. Makes **no network requests** and stores **nothing** persistently. |
| `scopewise-admin`  | `mahin` | `5d555e0 fix: refine admin scrolling and scrollbar styling`                                                                  | Read-only inspection. Uncommitted `next.config.ts` dev-origin change left untouched.                           |

> **Update 2026-12-10:** a root-level master plan now supersedes the ordering in `backend-implementation-roadmap.md`: [`/BACKEND_IMPLEMENTATION_PLAN.md`](../../../../BACKEND_IMPLEMENTATION_PLAN.md) (single source of truth for progress) and [`/PRODUCT_DECISIONS.md`](../../../../PRODUCT_DECISIONS.md). Supporting evidence and corrections (decision count 35/26/0 rather than 36/27; conflict register; full screen inventories): [investigation-2026-12-10.md](./investigation-2026-12-10.md). The documents below are kept as historical evidence.

## Reading order

| #   | Document                                                                                         | Purpose                                                                   |
| --- | ------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------- |
| 1   | [frontend-feature-inventory.md](./frontend-feature-inventory.md)                                 | Every product journey, what the frontend does today, what is missing.     |
| 2   | [api-contract-gap-analysis.md](./api-contract-gap-analysis.md)                                   | Implemented conventions vs. what clients will need.                       |
| 3   | [frontend-backend-integration-map.md](./frontend-backend-integration-map.md)                     | Where each frontend seam meets the backend.                               |
| 4   | [auth-rbac-approval-gaps.md](./auth-rbac-approval-gaps.md)                                       | Identity, session, RBAC, audit decisions that gate implementation.        |
| 5   | [financial-and-marketplace-requirements.md](./financial-and-marketplace-requirements.md)         | Money, ledger, fees, disputes — requirements only.                        |
| 6   | [ai-estimation-requirements.md](./ai-estimation-requirements.md)                                 | Brief → features → estimate requirements.                                 |
| 7   | [files-messaging-notifications-requirements.md](./files-messaging-notifications-requirements.md) | Files, conversations, notifications.                                      |
| 8   | [backend-implementation-roadmap.md](./backend-implementation-roadmap.md)                         | Dependency-ordered plan.                                                  |
| 9   | [open-product-decisions.md](./open-product-decisions.md)                                         | Consolidated decision list with owners.                                   |
| 10  | [frontend-acceptance-report.md](./frontend-acceptance-report.md)                                 | Final frontend acceptance evidence and limitations.                       |
| 11  | [investigation-2026-12-10.md](./investigation-2026-12-10.md)                                     | Master-plan investigation: reconciliation, conflicts, screen inventories. |

## Evidence vocabulary (used in every document)

| Tag                             | Meaning                                                                                              |
| ------------------------------- | ---------------------------------------------------------------------------------------------------- |
| **VERIFIED**                    | Observed in a repository file or by running the frontend; the file is cited.                         |
| **IMPLEMENTED CONVENTION**      | Exists in `scopewise-server` code today (envelope, error codes, validation). Not a product approval. |
| **PROPOSED — NOT APPROVED**     | A written proposal exists (or is made here). No approval record exists.                              |
| **DECISION OPEN**               | No value has been proposed or approved. A named owner must decide.                                   |
| **SECURITY APPROVAL REQUIRED**  | Authentication, session, authorization, audit or data-protection behaviour.                          |
| **LEGAL / COMMERCIAL APPROVAL** | Policy text, fees, prices, terms, money handling.                                                    |
| **MISSING INFORMATION**         | The source needed to answer is not in any repository; recorded rather than guessed.                  |

**No approval record exists in any of the three repositories** (`docs/phase-10-decision-register.md` §2:
"No row below is `APPROVED`: no approval record was found in either repository"). That statement was
re-checked during this phase and still holds.

## Ground rules carried into backend work

1. Backend-owned OpenAPI is the source of truth; frontend clients are generated from the approved contract.
2. Money, fees, estimates and eligibility are computed **server-side**. Frontend values are never trusted.
3. Nothing security-sensitive or financial is implemented before its decision rows are `APPROVED` by an
   identified authority.
4. Local prototype behaviour (browser-only state, demo OTP, sample estimates, generated PDFs) is **not**
   evidence of production behaviour.
