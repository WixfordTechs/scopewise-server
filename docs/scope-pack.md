# Scope Pack versions and lock (M9-T10)

A **Scope Pack** is the numbered, locked document a customer confirms: the answers they gave, the scope derived
from them (confirmed / assumed / excluded / review items) and the open questions still worth answering. It is what
the estimate snapshot (M9-T11), the Review Queue (M9-T12) and agency bids (M11) read, so it must not change under
them.

## Rules

| Rule                                                                                                                                                                         | Where                                                                                                        |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| Confirming locks the next number: `v01`, `v02`… (`label`), and returns the snapshot                                                                                          | `POST /api/v1/auth/briefs/{briefId}/scope-pack/confirm` (idempotent command, operation `scope_pack.confirm`) |
| A locked version is **immutable** — no route edits a pack row                                                                                                                | `scope_packs` rows are only inserted, or flipped `locked → superseded`                                       |
| **A change creates a new version.** Confirming with different answers writes `v02` and marks `v01` `superseded`; confirming with nothing changed is a `412`, not a duplicate | `packChecksum` compares answers + items + features + open questions                                          |
| There is at most **one locked pack per brief** — enforced by a partial unique index, not only by code                                                                        | `one_locked_pack_per_brief` index on `scope_packs`                                                           |
| Confirming needs a derived scope: no answers means `412`                                                                                                                     | `ScopePackService.confirm`                                                                                   |
| The pack snapshots the **stored derived scope** (what the confirmation screen showed), so locking cannot change what the customer agreed to                                  | `ScopePackService.confirm`                                                                                   |
| Writing the new version, superseding the old one and the audit event happen in **one transaction**                                                                           | `withTransaction` / the idempotent command's session                                                         |

Until the change-request flow (M12/M13) exists, a change is reachable on a **draft** brief: answers stay editable
until the brief is submitted, and each confirmation locks a new version. After submit the brief and its answers are
frozen, so confirming again is refused with `412`.

## Routes (customer session + client role, ownership enforced as 404)

| Method | Path                                                         | Returns                                                                             |
| ------ | ------------------------------------------------------------ | ----------------------------------------------------------------------------------- |
| `GET`  | `/api/v1/auth/briefs/{briefId}/scope-pack`                   | `current` (locked pack or `null`), `latestNumber`, `nextNumber`, `pendingChange`    |
| `GET`  | `/api/v1/auth/briefs/{briefId}/scope-pack/versions`          | version history, newest first (number, label, status, counts, checksum, timestamps) |
| `GET`  | `/api/v1/auth/briefs/{briefId}/scope-pack/versions/{number}` | one snapshot exactly as confirmed                                                   |
| `POST` | `/api/v1/auth/briefs/{briefId}/scope-pack/confirm`           | the newly locked pack (requires `Idempotency-Key`)                                  |

## Audit

`scope_pack.locked` — metadata allow-list: `briefId`, `number`, `items`, `features`, `openQuestions`, `supersedes`.
The answers and scope text are not copied into the audit event (AUDIT-05); the pack row holds the snapshot.

## DS-11 — retention and erasure row for this module

| Data                                    | Retention                                                                                                                                                                 | Erasure (DS-11)                                                                                                                                                                        |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Locked / superseded Scope Pack versions | Kept: they are the record of what was confirmed (no purge date)                                                                                                           | Nothing to anonymise: a pack row carries **no user id** and no contact data — it belongs to a brief, and erasure anonymises the brief while keeping the scope (`docs/brief-intake.md`) |
| Packs of a **draft** brief              | Deleted with the draft: `briefService.remove` deletes them on request and the 12-month `purgeAbandoned` sweep deletes abandoned drafts with their packs (no orphan scope) | —                                                                                                                                                                                      |
