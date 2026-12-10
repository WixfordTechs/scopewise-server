# AI and Estimation Requirements

Legend: see [README.md](./README.md). **No provider, model, threshold or number below is approved.**

## 1. What the prototype does today (VERIFIED)

| Capability        | Implementation                                                                                                                                  | Is it AI?                              |
| ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------- |
| Brief analysis    | `quick-estimate/lib/analysis.ts` — keyword lists (English + Banglish + Bangla range detection) mapping text to answers                          | **No.** Deterministic keyword matching |
| Questions & scope | `estimate-rules.ts` fixed questions (`type, seller, team, staff, platform, pay, integ, login, phase`) and `deriveScope` in `estimate-engine.ts` | No                                     |
| Estimate          | `calculateEstimate`: sums per-feature optimistic/likely/pessimistic hours × `HOURLY_RATE = 35`; validity date helper                            | No — rules table of **demo** values    |
| Confidence        | `calculateConfidence` → 0–100 with bands "75–100 draft range · 50–74 analyst review · under 50 consultation" (`ScopePanel.tsx`)                 | No — heuristic                         |
| Human-review path | Result step shows "Send to analyst review" (local; says `Preview: no request sent`) and "Book a free scope consultation"                        | Simulated                              |
| Localization      | English/Bangla UI strings (`localization.ts`)                                                                                                   | —                                      |

The workspace "Interactive Discovery" and "Estimate" steps reuse static sample data (`data/mock.ts`: features with `60 / 90 / 140h`-style ranges).

## 2. Requirements (all PROPOSED — NOT APPROVED unless stated)

| Topic                          | Requirement                                                                                                                                                                                                                            | Decision owner                 |
| ------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------ |
| Brief input contract           | Free text (language auto-detected: `en`/`bn` today), optional attachments, project type hint. Max length, allowed languages, PII/secret handling in briefs, storage and retention.                                                     | Product + Privacy              |
| Feature mapping contract       | Brief → ordered list of features from a **managed Feature Library** (Admin "Feature library" exists as mock) with status per item (`confirmed/assumed/review/excluded` as in the UI), open questions, and a stable library version id. | Product + Estimation           |
| Estimation output contract     | Per-feature O/M/P hours, role split, totals, timeline, currency amounts **calculated server-side** from a versioned rate card; immutable **estimate snapshot** (RQ-06 `OPEN`) with inputs + rule/model versions.                       | Product + Estimation + Finance |
| Confidence representation      | A number and label are shown today. The backend must define _how_ it is derived, store the inputs, and expose the band. **Thresholds (75/50) are prototype values — unapproved.**                                                      | Product + Estimation           |
| Human-review path              | Medium confidence → analyst queue ("4 business hours" target is copy; SLA is `OPEN`, RQ-13). The Review Queue contract (PROPOSED) is the receiving side. Returned reviews go back to the client (RQ-07 `OPEN`).                        | Product + Operations           |
| Model / provider configuration | Provider, model id, parameters, fallbacks, regions. **No provider is selected anywhere.** Secret handling via env; do not commit keys.                                                                                                 | Product + Security + Finance   |
| Prompt / version tracking      | Every AI call records prompt template id+version, model id, parameters, input hash, output, latency; reproducibility policy.                                                                                                           | Backend + Estimation           |
| Cost and usage tracking        | Token/cost per call, per user and per project; budgets and alerts; rate limits.                                                                                                                                                        | Finance + Backend              |
| Error and fallback behaviour   | Timeouts, provider outage, malformed output, refusal → deterministic fallback or "needs analyst review"; never fabricate a price. User-facing copy must say an estimate is not ready.                                                  | Product                        |
| Safety                         | Prompt-injection handling for uploaded briefs/files; output schema validation (Zod) before use; no execution of model output.                                                                                                          | Security                       |
| Data retention                 | How long briefs, prompts, outputs and attachments are retained; whether they may be used for tuning; deletion on request.                                                                                                              | Legal + Privacy                |
| Calibration & quality          | Admin "Calibration" and "AI quality" screens are mock; metrics definitions (accuracy vs. final cost, drift) are undefined.                                                                                                             | Estimation                     |
| Localization                   | Bangla briefs are a first-class input in the prototype; output language policy undefined.                                                                                                                                              | Product                        |

## 3. Do not assume

- The local Quick Estimate numbers are **not** a production price list and must not seed production configuration.
- The prototype's confidence bands, hourly rate and feature hours are **demonstration values** (`estimate-rules.ts` header: "illustrative product-design values, not approved commercial rules").

## 4. Suggested contract sketch (PROPOSED — NOT APPROVED, illustrative only)

```
Brief            { id, ownerId, language, text, createdAt, status }
ScopeItem        { id, briefId, featureId, libraryVersion, status: confirmed|assumed|review|excluded, note }
EstimateSnapshot { id, briefId, ruleVersion, rateCardVersion, items[{featureId,o,m,p}], totals, confidence{score,band,inputs}, createdAt }   // immutable
ReviewRequest    { id, snapshotId, status, assigneeId?, version }   // = Review Queue record (RQ-17 snapshots)
```

Field names are placeholders for the contract-design phase.
