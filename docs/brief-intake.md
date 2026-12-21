# Brief intake (M9-T06)

The customer's own project brief: validation, storage, and the two retention rules DS-11 requires.

## Contract

Customer surface, under `/api/v1/auth`, guarded by the customer session and the **client** role.

| Method   | Path                       | What it does                                                                                                        |
| -------- | -------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `POST`   | `/briefs`                  | Save a brief as a draft (validated: ≥3 words, ≤600 chars)                                                           |
| `GET`    | `/briefs`                  | Your briefs, newest first, cursor-paginated (`limit` 1–100, default 20, opaque `cursor`; returns `briefs` + `meta`) |
| `GET`    | `/briefs/{briefId}`        | One of your briefs                                                                                                  |
| `PATCH`  | `/briefs/{briefId}`        | Edit a draft, compare-and-set on `version`                                                                          |
| `POST`   | `/briefs/{briefId}/submit` | Draft → submitted (clears the purge date)                                                                           |
| `DELETE` | `/briefs/{briefId}`        | Delete a draft (a submitted brief is a record)                                                                      |

Limits are the prototype's quick-estimate limits (EST-01): at least **3 words**, at most **600 characters**.
The server counts them the same way the web form does. The language (`en` | `bn`) is **detected** from Bangla
script instead of trusting a client claim.

## Retention row (DS-11, approved 2026-12-15)

| Data            | When                                    | What happens                                                                      | Where                                                                     |
| --------------- | --------------------------------------- | --------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| Draft brief     | 12 months after creation (`purgeAfter`) | deleted by the retention sweep (registered job, 6 h, batched 100 per transaction) | `briefService.purgeAbandoned`, `briefRetentionJob` (via `server-jobs.ts`) |
| Submitted brief | never on its own                        | kept; a submitted brief has no `purgeAfter`                                       | —                                                                         |
| Any brief       | account erasure                         | **anonymised, not deleted**: `userId` → null, `anonymisedAt` set, text kept       | `briefService.eraseStep`, called inside `userDataService.erase`           |

The erase step runs inside the account-erasure transaction, so a failure rolls the whole erase back instead of
leaving a half-anonymised account. A draft also has its `purgeAfter` brought forward to the erasure moment.

The retention sweep (`brief-retention`) is registered on the server scheduler every six hours. It deletes
expired drafts in bounded batches (`brief_purge_batch_size = 100`), each batch in one transaction with its
scope row, Scope Packs and estimate snapshots, and stops between batches when the scheduler's abort signal
fires so the next tick resumes the remaining rows.

## List paging (N-DATA-01b)

`GET /briefs` uses the shared cursor contract (`meta: { limit, hasNext, cursor }`). Ordering is always
`createdAt` descending with `_id` descending as the tie-breaker, backed by `{ userId: 1, createdAt: -1, _id: -1 }`.
A malformed or stale-shape cursor is `400 BAD_REQUEST`; another account's rows are never included. The web
`PlanJourney` asks for the next page with `?cursor=...` and shows "Load older ideas" until `meta.cursor` is null.

## Ownership rules

- Every read and write is scoped by the session's `userId`; another account's brief id is a **404**, not a 403.
- A submitted brief cannot be edited (412), deleted (412) or submitted twice (409).
- Publishing a marketplace project made from a draft brief submits that brief inside the same publish transaction
  (clears `purgeAfter`, sets `submittedAt`, bumps `version`, audits `brief.submitted`), so the brief, its scope,
  Scope Pack versions and estimate history cannot be purged as an abandoned draft while the project exists. An
  already-submitted brief is left untouched, and a refused publish leaves the brief as a draft.
- Audit records ids, counts and language — **never the brief text**: `brief.created`, `brief.updated`,
  `brief.submitted`, `brief.deleted`, `brief.anonymised`.

## Not in this task

Deriving scope from the brief (M9-T09), the Scope Pack (M9-T10), estimate snapshots (M9-T11). This module only
stores what the customer wrote, safely and with a retention answer.
