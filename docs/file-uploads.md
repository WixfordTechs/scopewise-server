# File uploads and storage (M2-T09 evidence)

Status: **built** (R5-01, R5-02, R5-03, R5-04, R5-07, 2026-12-17). Owner decisions X-FILE-01, X-FILE-02 and
N-FILE-01 are recorded in `PRODUCT_DECISIONS.md`; the routes below are mounted on the customer router
(`/api/v1/auth/market/...`) and appear in `docs/openapi.json`.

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

**The address is not the secret.** Cloudinary returns a public URL and the owner kept that adapter for now with the
risk recorded (X-FILE-02). Authorization therefore happens on the record (`media_attachments`), and the code says so
plainly rather than claiming signed URLs. Moving to private delivery with short-lived signed URLs is the remaining
X-FILE-02 follow-up, and it is the only thing between this and "confidential documents are private".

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

## Approval boundaries (not implemented here)

| Decision                                                         | ID               | Status             |
| ---------------------------------------------------------------- | ---------------- | ------------------ |
| Public vs private file policy, signed-URL authorization          | X-FILE-01        | **NEEDS APPROVAL** |
| File retention/deletion periods, data residency                  | X-FILE-02        | **NEEDS APPROVAL** |
| Malware scanning provider                                        | (policy)         | **NEEDS APPROVAL** |
| Storage quota policy beyond the existing 10 MiB per-file ceiling | (policy)         | **NEEDS APPROVAL** |
| Upload route(s) and who may write to which scope                 | (scope)          | **NEEDS APPROVAL** |
| Storage provider replacement                                     | X-OPS-01 / owner | **BLOCKED**        |

No provider was added, no quota or retention number was invented, and
no authorization semantics were changed.
