# File uploads and storage (M2-T09 evidence)

Status: **built** (R5-01, R5-02, R5-03, R5-04, R5-07, R5-08, 2026-12-17; private signed delivery added
2026-12-18; malware scanning added 2026-12-19). Owner decisions X-FILE-01, X-FILE-02 and N-FILE-01 are recorded in
`PRODUCT_DECISIONS.md`; the routes below are mounted on the customer router (`/api/v1/auth/market/...`) and appear
in `docs/openapi.json`.

## The routes as built

| Route                                 | Who                              | What                                                                                                                                                                        |
| ------------------------------------- | -------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /market/projects/{id}/files`    | either party of the project      | One file as its own bytes (`Content-Type` is the file's type, the name travels percent-encoded in `x-file-name`). 10 MB ceiling, validated by magic bytes against the name. |
| `GET /market/projects/{id}/files`     | either party                     | The project's files, newest first, with `mine` and `scan`.                                                                                                                  |
| `GET /market/files/{id}`              | party of the record it hangs off | One file's record. A stranger gets a 404; the file is reached through its record, never by guessing an id.                                                                  |
| `POST /market/files/{id}/remove`      | the uploader only                | Marks the file gone and destroys the bytes through the media lifecycle. A decided dispute keeps its evidence.                                                               |
| message send with `fileId`            | either party                     | Moves a project upload onto the message, in the sending transaction.                                                                                                        |
| `POST /market/disputes/{id}/evidence` | either party                     | Moves a project upload onto the dispute as evidence; the customer view names it.                                                                                            |

**Uploads are not wrapped in `idempotentCommand`**: its contract excludes files, and a retried upload makes a second
file rather than a second state. A failed attachment row rolls the stored bytes back, so storage is never left with a
file nobody tracks.

**Project files are private and delivered by a short-lived signed link (X-FILE-02).** A project upload is stored in
Cloudinary as delivery type `private` — there is no open CDN address. Authorization still happens first on the record
(`media_attachments`): only after the caller is shown to be a party of the project, message or dispute does the server
ask Cloudinary for a signed download link (`private_download_url` with `expires_at`). The link is minted per read and
its life is `FILE_URL_TTL_SECONDS` (default 300 s); the file view carries `url` plus `urlExpiresAt`, and a message
thread re-mints the link on every read rather than storing a usable address. Nothing is stored for a link — a copied
one simply stops working.

Rows written before this change have no delivery type and default to `upload`, so their stored asset is still public
even though the API hands out a signed, expiring link for it. `pnpm media:privatize` (`scripts/migrate-legacy-public-files.ts`,
service in `src/modules/media/services/legacy-public-migration.ts`) moves each legacy asset to Cloudinary `private`
without changing its public id (rename `to_type: private`) and updates the attachment and media rows. It is a dry run
unless `--apply` is passed, can be capped with `--limit=N`, skips quarantined and deleted rows, reports per-file
failures, and is safe to rerun: an asset already private in Cloudinary is reported as `already_private` and the rows
are still corrected.

**Every upload is scanned for malware before it is stored (X-FILE-01, decided 2026-12-19: self-hosted ClamAV).**
The server streams the upload buffer directly from memory to `clamd` using its `INSTREAM` protocol over a Unix socket
(`CLAMD_SOCKET`) or TCP (`CLAMD_HOST` + `CLAMD_PORT`, with `CLAMD_TIMEOUT_MS`, default 10 s). The adapter is
`src/modules/media/services/malware-scanner.ts`; no npm package and no third-party processor were added.

- **Clean** → the bytes are uploaded private to Cloudinary and the attachment row gets `scan: "clean"`.
- **Infected** → the bytes are never uploaded to Cloudinary. A `quarantined` row is written (owner, filename, size,
  content type, `scan: "quarantined"`, no `mediaId`/`publicId`/`url`, `resourceType`/`resourceId` null), an audit
  event `file.quarantined` is recorded with the signature, and the uploader gets a generic 422 (`UNPROCESSABLE_ENTITY`,
  "This file failed our security check."). Quarantined rows are never listed, fetched, linked or attachable.
- **Scanner unavailable** (no answer, timeout, an error reply, or production with no `CLAMD_*` configured) → the
  upload is refused with 503 and nothing is stored (fail closed; it is never marked clean). The `file-sweep` job
  deletes quarantine rows after 30 days (`quarantine_days = 30`, N-FILE-01) and the seven-day orphan sweep skips them.
- **Development/tests** without a configured `clamd` use a deterministic EICAR-only scanner so the upload and
  infected paths stay testable; it is never selected in production.

`unscanned` remains in the schema only for rows created before scanning existed.

## What is enforced today

| Control                                                                      | Where                                        |
| ---------------------------------------------------------------------------- | -------------------------------------------- |
| Storage configured or `503` (never a fake success)                           | `MediaService.upload`                        |
| Scope must be a lowercase slug (`avatars`, `review-files`)                   | `media_scope_pattern`                        |
| Empty file rejected before storage                                           | `MediaService.upload`                        |
| Size ceiling 10 MiB (existing approved policy)                               | `max_upload_bytes`                           |
| Actual bytes identified by magic number                                      | `sniffKind`                                  |
| Content must match the declared extension                                    | `validateFileBytes`                          |
| Extension outside the allowlist rejected (`.exe`, `.html`, `.svg`, …)        | `validateFileBytes` + `hasExtension`         |
| Unknown/binary content rejected                                              | `sniffKind` → `unknown`                      |
| Owner id validated when supplied                                             | `Types.ObjectId.isValid`                     |
| Row-write failure destroys the uploaded asset (no untracked leak)            | `MediaService.upload` rollback               |
| Delete marks a tombstone and retries via cleanup when Cloudinary fails       | `MediaService.delete`, `MediaCleanupService` |
| Destructive calls only inside this deployment's folder, no traversal         | `isOwnedPublicId`                            |
| Project files stored `private` (no open address)                             | `FileService.upload`, `CloudinaryStorage`    |
| Every delivered link is signed, expires in `FILE_URL_TTL_SECONDS`            | `CloudinaryStorage.signedDownloadUrl`        |
| Every upload is scanned by ClamAV before storage; clean only on `OK`         | `FileService.upload`, `malware-scanner.ts`   |
| Infected uploads leave no bytes in Cloudinary; quarantined row only          | `FileService.quarantine`                     |
| Scanner unavailable / unconfigured in production = `503`, nothing stored     | `FileService.upload`, `malware-scanner.ts`   |
| Quarantine rows hidden from every read/attach path and deleted after 30 days | `FileService`, `file-sweep` job              |
| Logs carry only `publicId`/counts — never file bytes or URLs with tokens     | `media.service`, `cloudinary.storage`        |

Content sniffing recognises PNG, JPEG, GIF, WebP, PDF, ZIP (and
DOCX/XLSX/PPTX as ZIP), and heuristic text; anything else is `unknown`
and rejected. Nameless files (no dot, or a dotfile) are validated on
content alone.

## Evidence

- `tests/unit/file-sniff.test.ts` — magic-byte identification, spoofed
  extension, unsupported-extension rejection (renamed payload, `.html`,
  `.svg`), nameless/dotfile acceptance, case-insensitive suffixes.
- `tests/unit/media-service.test.ts` — empty/oversized/mismatched
  uploads, rollback after row failure, delete tombstones, cleanup.
- `tests/db/files.db.test.ts` — uploads are stored `private` with `scan: "clean"`, the returned link is signed with
  `expires_at`/`type=private`, cross-tenant reads are 404, a message thread mints a fresh signed link, an infected
  upload is quarantined without storage (audited, hidden, deleted after 30 days, untouched by the 7-day orphan
  sweep), and an unavailable scanner refuses the upload with 503 and stores nothing.
- `tests/unit/malware-scanner.test.ts` — a fake `clamd` TCP server covers the `zINSTREAM` framing (exact bytes
  received), `OK`, `FOUND`, `ERROR`, early close, connection refused and timeout; the factory tests the production
  fail-closed and development EICAR-only selection; `parseClamdReply` strictness.
- `tests/unit/env-schema.test.ts` — `CLAMD_*` defaults, socket vs TCP config and the both-set rejection.
- `tests/unit/cloudinary-storage.test.ts` — private upload option, signed link expiry window, raw-id format
  handling, and `makePrivate` (rename to private, already-private rerun, failure and folder fence).
- `tests/db/file-migration.db.test.ts` — legacy public rows (including a raw row with no delivery type) are listed
  by a dry run, converted with both attachment and media rows updated, skipped when private/quarantined/deleted,
  idempotent on rerun, capped by `--limit`, and one failed asset does not stop the others.

## Open items (not implemented here)

| Item                                                              | ID / owner          | Status                                                         |
| ----------------------------------------------------------------- | ------------------- | -------------------------------------------------------------- |
| Convert pre-existing public (`upload`) project files to `private` | X-FILE-02 follow-up | built 2026-12-19: `pnpm media:privatize` (dry run) / `--apply` |
| File retention periods, data residency, processor regions         | N-LEG-02            | owner / legal before launch                                    |
| Storage provider replacement                                      | X-OPS-01 / owner    | deferred (Cloudinary kept)                                     |

No provider was added, no quota or retention number was invented, and no authorization semantics were changed.
