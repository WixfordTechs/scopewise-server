# File uploads and storage (M2-T09 evidence)

Status: **built** (R5-01, R5-02, R5-03, R5-04, R5-07, R5-08, 2026-12-17; private signed delivery added
2026-12-18). Owner decisions X-FILE-01, X-FILE-02 and N-FILE-01 are recorded in `PRODUCT_DECISIONS.md`; the
routes below are mounted on the customer router (`/api/v1/auth/market/...`) and appear in `docs/openapi.json`.

**Malware scanning is still the one open item in X-FILE-01** (no tool chosen yet) — every file is stored and
returned as `unscanned`.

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
even though the API hands out a signed, expiring link for it. Converting those old assets to `private` (Cloudinary
re-type) is a deployment step, not something existing rows can do themselves.

**Nothing scans for malware yet.** X-FILE-01 requires a scanner before launch and names no tool, so every file is
stored as `unscanned` and the API returns that state; the quarantine path and the seven-day orphan sweep (N-FILE-01,
`file-sweep` job) are in place.

## What is enforced today

| Control                                                                  | Where                                        |
| ------------------------------------------------------------------------ | -------------------------------------------- |
| Storage configured or `503` (never a fake success)                       | `MediaService.upload`                        |
| Scope must be a lowercase slug (`avatars`, `review-files`)               | `media_scope_pattern`                        |
| Empty file rejected before storage                                       | `MediaService.upload`                        |
| Size ceiling 10 MiB (existing approved policy)                           | `max_upload_bytes`                           |
| Actual bytes identified by magic number                                  | `sniffKind`                                  |
| Content must match the declared extension                                | `validateFileBytes`                          |
| Extension outside the allowlist rejected (`.exe`, `.html`, `.svg`, …)    | `validateFileBytes` + `hasExtension`         |
| Unknown/binary content rejected                                          | `sniffKind` → `unknown`                      |
| Owner id validated when supplied                                         | `Types.ObjectId.isValid`                     |
| Row-write failure destroys the uploaded asset (no untracked leak)        | `MediaService.upload` rollback               |
| Delete marks a tombstone and retries via cleanup when Cloudinary fails   | `MediaService.delete`, `MediaCleanupService` |
| Destructive calls only inside this deployment's folder, no traversal     | `isOwnedPublicId`                            |
| Project files stored `private` (no open address)                         | `FileService.upload`, `CloudinaryStorage`    |
| Every delivered link is signed, expires in `FILE_URL_TTL_SECONDS`        | `CloudinaryStorage.signedDownloadUrl`        |
| Logs carry only `publicId`/counts — never file bytes or URLs with tokens | `media.service`, `cloudinary.storage`        |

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
- `tests/db/files.db.test.ts` — uploads are stored `private`, the returned link is signed with
  `expires_at`/`type=private`, cross-tenant reads are 404, and a message thread mints a fresh signed link.
- `tests/unit/cloudinary-storage.test.ts` — private upload option, signed link expiry window, raw-id format
  handling.

## Open items (not implemented here)

| Item                                                              | ID / owner          | Status                                        |
| ----------------------------------------------------------------- | ------------------- | --------------------------------------------- |
| Malware scanning provider and scan on upload                      | X-FILE-01           | open — no tool chosen; files stay `unscanned` |
| Convert pre-existing public (`upload`) project files to `private` | X-FILE-02 follow-up | deployment step, no migration script yet      |
| File retention periods, data residency, processor regions         | N-LEG-02            | owner / legal before launch                   |
| Storage provider replacement                                      | X-OPS-01 / owner    | deferred (Cloudinary kept)                    |

No provider was added, no quota or retention number was invented, and no authorization semantics were changed.
