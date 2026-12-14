# File uploads and storage (M2-T09 evidence)

Status: **library-level validation DONE; the upload route and file
policy remain approval-dependent.** No upload HTTP route is mounted in
`src/routes/index.ts` today, so nothing here changes an API contract.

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
