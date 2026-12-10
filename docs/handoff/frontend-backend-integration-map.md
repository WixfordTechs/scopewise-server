# Frontend ↔ Backend Integration Map

Legend: see [README.md](./README.md).

## 1. The integration boundary today

```
scopewise-web (5014)      — no network calls. React state only.
scopewise-admin (5015)    — repository ports over mocks; HTTP client exists but is unused in production
        └─ src/lib/api/client.ts, envelope.ts, errors.ts   parses the backend envelope → ApiError
        └─ src/lib/data/index.ts                           composition root choosing mock vs API repositories
        └─ src/features/review-queue/api/repository.ts     returns API_NOT_CONFIGURED
scopewise-server          — /health* only; /api/v1 empty
```

VERIFIED: `rg fetch` over `scopewise-web/src` finds no network call; `scopewise-admin/docs/review-queue-api-integration.md` §1
states the production adapter rejects with `API_NOT_CONFIGURED`.

## 2. Seam table: public website + workspace

| Frontend seam (file)                                    | What it does locally                                | Becomes (once approved)                                                                                                                                 | Notes                                                                                                                                     |
| ------------------------------------------------------- | --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `features/workspace/lib/reducer.ts` (`WorkspaceAction`) | Pure reducer holding _all_ workspace state          | Split: server-owned domain state (projects, scope, bids, milestones, conversations, files, notifications) vs. UI state (`view`, `sidebarOpen`, `toast`) | Actions map to **commands** (e.g. `step` navigation is UI; `scope confirmed`, `publish`, `fund`, `submit`, `approve` are server commands) |
| `AccessScreens.tsx` (`request-otp`, `verify`)           | Generates a demo code shown on screen               | Identity + verification API                                                                                                                             | Remove "demo code" display when real delivery exists; keep honest copy until then                                                         |
| `features/quick-estimate/lib/*`                         | Keyword analysis + rule engine + `HOURLY_RATE = 35` | Estimation API (server-owned numbers)                                                                                                                   | Keep local engine only as an explicitly labelled preview, or remove                                                                       |
| `workspace/data/mock.ts`, `inbox.ts`, `steps.ts`        | Seed agencies, files, conversations, notifications  | Server reads                                                                                                                                            | `steps.ts` (step titles/copy) is presentation, stays                                                                                      |
| `workspace/lib/files.ts`                                | Type allow-list, object URLs, 200 KB text excerpt   | Upload/download authorisation + metadata API                                                                                                            | Frontend preview cap is a _rendering_ bound, not an upload policy                                                                         |
| `workspace/lib/export.ts`                               | Generates PDF/CSV in the browser                    | Either keep client-side from server data, or server export                                                                                              | **DECISION OPEN**                                                                                                                         |
| `prototype-overlay/PrototypeOverlayProvider.tsx`        | `#workspace` hash and reader history                | Unchanged; routing is a frontend concern                                                                                                                | The workspace is a hash-driven overlay, not a route — a real app will likely need real routes                                             |
| `policy-reader/content.ts`                              | Draft legal copy                                    | Versioned policy content (CMS or API)                                                                                                                   | Text is Legal-owned; engineering must not edit                                                                                            |
| `PricingSection.tsx`, `content.ts` fees                 | Illustrative prices                                 | Server-side fee configuration (versioned)                                                                                                               | Display must come from the approved fee config                                                                                            |

## 3. Seam table: admin console

| Admin area                                                                      | Current data source                                 | Backend need                                                           |
| ------------------------------------------------------------------------------- | --------------------------------------------------- | ---------------------------------------------------------------------- |
| Review Queue                                                                    | `features/review-queue/mock` → port `repository.ts` | Proposed contract (7 operations) — gated by auth/RBAC                  |
| Overview, Revenue, Funds, Payments, Fees                                        | `src/mocks/handlers.ts`, in-memory                  | Aggregations over ledger/payments — **blocked** by financial decisions |
| Vetting, Moderation, Disputes, CRM, Consultations, Sponsorship, Change requests | In-memory repositories                              | Domain APIs not yet designed                                           |
| Estimation (feature library, calibration, AI quality)                           | In-memory                                           | Feature library + estimation config — see AI doc                       |
| Platform (staff, audit, settings, AI)                                           | In-memory                                           | Staff/RBAC/audit — **blocked**                                         |

## 4. Environments and cross-origin facts (VERIFIED)

- Dev ports: web `5014`, admin `5015` (admin scripts force 5015). Server port from env (`PORT`).
- Server CORS is an allow-list from `CORS_ORIGINS` with `credentials: true`. Cookie sessions across origins require the
  deployment-topology decision AUTH-15 / COOKIE-04 (`OPEN`).
- Both frontends already whitelist a tunnel hostname as a dev origin (`allowedDevOrigins`); this is dev-only.

## 5. Integration principles

1. **Generate, don't hand-write.** Typed clients come from the approved backend OpenAPI.
2. **Server is the owner of derived numbers** (estimate ranges, fees, totals, fit scores, eligibility). The frontend renders them.
3. **Keep the repository-port pattern** (admin already has it) and introduce the same in the public workspace so mock and API
   implementations stay swappable and tests stay deterministic.
4. **Local prototype disclosures stay until the real behaviour exists.** Each disclosure (`Nothing was uploaded`, `Preview: no request sent`,
   `Illustrative pricing · not live`) must be removed _with_ the feature that makes it untrue, never before.
5. **No optimistic money UI.** Funding/release states render only from server confirmation.

## 6. Verification hooks to keep

- `scopewise-web/e2e/*` (Playwright, 46+ tests) assert the honest-prototype disclosures; they will intentionally fail when a
  disclosure is removed and must be updated in the same change.
- `scopewise-web/tests/unit` (Vitest) covers the local estimate engine; contract tests should replace it for server numbers.
