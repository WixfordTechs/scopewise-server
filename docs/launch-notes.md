# Launch notes — what ships read-only, closed or deferred by decision

**Purpose.** One page a reader can check before launch: which surfaces are deliberately not switched on,
which rule decided it, and where the code reflects that decision. It records **only** decisions the owner
already made in `PRODUCT_DECISIONS.md` and `OWNER_DECISION_REGISTER.md`; it approves nothing and adds no
rule. Where a value is a placeholder, the canonical DEMO source is named instead of quoting a number that
will change.

Written 2026-12-29 for task **R9-06** (workspace `TODO_REMAINING.md`).

## 1. Closed by owner decision (do not build)

| Surface                                         | Decision                         | How the code honours it                                                                           |
| ----------------------------------------------- | -------------------------------- | ------------------------------------------------------------------------------------------------- |
| Admin impersonation / acting as a customer      | **X-AUTH-08**                    | No impersonation route exists; support works through the audited `moderate` screens               |
| Multi-currency, FX rate service, FX fee display | **N-FIN-03**, **X-FIN-04**       | Money is BDT minor units throughout; the admin FX settings section is closed with a truthful note |
| Tenant / multi-tenant model                     | **SA-19**                        | Staff permissions are staff-wide; no tenant scope exists                                          |
| Agency invitations                              | **N-MKT-04**                     | Out of launch scope; `M11-T12` deferred                                                           |
| Appeals of dispute or moderation decisions      | **N-MKT-04**                     | Out of launch scope; `M15-T09` deferred                                                           |
| Agency reviews of clients                       | **N-MKT-04**                     | Not built; only client reviews of agencies exist                                                  |
| WhatsApp / SMS / push notifications             | **X-NOT-01**, `M12-T10` deferred | In-app bell (+ lifecycle email) only                                                              |
| Server-side message drafts and quick replies    | Owner answer **D10**             | Quick replies and drafts live in the browser (`localStorage`) only                                |
| Public SLA promise                              | **N-OPS-02**                     | Internal business-hours calendar only; no public SLA, no SLA/turnaround metric on the dashboard   |
| Realtime transport (WebSocket/SSE)              | **N-MSG-02**                     | 60-second polling; `M12-T07` deferred                                                             |
| AI cost in money                                | **N-AI-03**                      | Token counts only in `ai_usage`; no monetary figure                                               |

## 2. Read-only or deliberately truthful instead of live

| Surface                                                                  | State                                                                             | Decision                                                           |
| ------------------------------------------------------------------------ | --------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| Calibration (actual hours, factors)                                      | Not built; the page states it starts after delivered projects record actual hours | **N-CAL-02** (`M9-T15`, `R7-07`)                                   |
| Review-queue SLA, median turnaround                                      | Unavailable with a stated reason                                                  | **RQ-13** / **N-OPS-02** (owner decision pending)                  |
| Overview key metric, platform targets, estimate accuracy                 | Unavailable with a stated reason                                                  | Definitions pending (`D-OVR-01`, `D-OVR-02`, `D-CAL-01`)           |
| Settings sections: privacy rules, templates, service levels, FX, tenants | Each section states the decision that closes it; mutations refuse                 | **DS-11**, **NOT-08/X-NOT-01**, **RQ-13**, **N-FIN-03**, **SA-19** |
| Revenue and audit export                                                 | No export control is shown (no approved reporting/export contract)                | Not approved                                                       |

## 3. Waiting on the owner, the lawyer, the accountant or an external party

| Item                                                                                                       | Who                     | Reference                                      |
| ---------------------------------------------------------------------------------------------------------- | ----------------------- | ---------------------------------------------- |
| Payment provider, funds-holding model, KYC/AML; live adapter, webhooks, funding, release, payouts, billing | Owner + Finance + Legal | `D-M14-01`, `M14-T01`, `R6-01`                 |
| Real fee, payout, minimum-withdrawal and invoice/tax values                                                | Owner + accountant      | `D-M14-02`, `D-M14-03`, `N-FIN-07`, `N-FIN-05` |
| Final Terms, Privacy, Refund, NDA and consent wording; per-feature prototype-disclosure removal            | Owner + lawyer          | `D-LEG-01`, `X-POL-01`, `N-LEG-03`, `X-UX-02`  |
| Processor and hosting regions in the privacy copy                                                          | Owner + lawyer + ops    | `D-LEG-02`, `N-LEG-02`, `N-OPS-03`             |
| External penetration test and deployed-BFF CSRF review                                                     | External vendor         | `D-OPS-01`, `M16-T07`                          |
| Staging ClamAV check, legacy media privatisation, backup restore drill, launch sign-off                    | Ops + owner             | `M16-T10`, `M16-T16`, `R9-07`                  |

## 4. Placeholder content that is intentional until launch

- **Legal pages, NDA, consent wording, fee and invoice values** are the canonical **DEMO** values in one
  source per repository (`src/modules/money/demo-finance.constants.ts` on the server,
  `src/config/demo-pricing.ts` in web) and are labelled as DEMO wherever they are shown
  (`N-LEG-03`, `N-FIN-07`).
- **The signed-out product preview** keeps its labelled prototype content in development and is removed
  before public launch (`N-UX-04`, `X-UX-02`).
- **Ranking weights** (25/20/20/15/10/10, floor 60) are the approved launch defaults and stay
  admin-editable and versioned (`N-RANK-01`).

## 5. What is _not_ closed

The customer and agency journeys that do not move money — accounts, briefs, estimate and Scope Pack,
marketplace, bids, shortlist, hiring, agreements, milestones, tasks, change requests, files and generated
PDFs, messages, notifications, disputes, cancellation, reviews, quotes and private client links, payouts
_requests_ — are live on the real API. Work that moves real money is the one workflow still blocked, and it
is blocked on `D-M14-01` rather than on engineering.
