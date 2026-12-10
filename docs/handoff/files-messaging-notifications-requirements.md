# Files, Messaging and Notifications — Requirements

Legend: see [README.md](./README.md). **Browser-local state in the prototype is not equivalent to production persistence.**
Reload the page and every file, message and notification disappears.

## 1. Files

### 1.1 What exists

| Layer    | Fact                                                                                                                                                                                                                          | Evidence                                                                                           |
| -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| Frontend | Accepts `pdf, doc, docx, txt, png, jpg, jpeg, webp, gif` by **extension** only (`ACCEPTED_FILE_EXTENSIONS`); unsupported types rejected with a message. **No size limit** (none was invented — a 31.5 MB `.txt` is accepted). | `scopewise-web/src/features/workspace/lib/files.ts`                                                |
| Frontend | Preview: images, PDF (iframe of an object URL), text (first **200 KB** shown with an on-screen notice; this bounds _rendering_, not upload). Unreadable file → explicit message; empty file → "This file is empty."           | `DocumentsPage.tsx`, `files.ts` (`TEXT_PREVIEW_BYTES`)                                             |
| Frontend | Object URLs are created on add and revoked on remove (regression test `e2e/final-closure.spec.ts`). Files do not survive reload.                                                                                              | `DocumentsPage.tsx removeFile`                                                                     |
| Frontend | "Download" of seed documents generates a PDF locally (`documentPdf`); uploaded files download from the in-memory Blob.                                                                                                        | `lib/export.ts`, `DocumentsPage.tsx`                                                               |
| Backend  | `MediaDoc` (Cloudinary `publicId`, `url`, `scope`, `resourceType`, `format`, `bytes`, `width`, `height`, `status: active                                                                                                      | deleting`, optional `ownerId`) and a delete-safe lifecycle (tombstone → sweep). **No HTTP route.** | `src/modules/media/**`, `src/shared/media/**` |

### 1.2 Requirements

| Topic                  | Requirement                                                                                                                                                                                                     | Status                                     |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------ |
| Metadata & ownership   | File record: id, owner principal, project/conversation context, name, MIME (server-detected), size, checksum, storage key, status, created/updated, retention marker. `ownerId` becomes required, not optional. | R                                          |
| Upload authorization   | Upload permitted only to members of the target project/conversation; per-role rules (client agreement upload vs. agency deliverable upload). Direct-to-storage signed upload vs. server proxy undecided.        | R · **DECISION OPEN** (Security)           |
| Validation             | Server-side type sniffing (never trust extension/`Content-Type`), **maximum size and per-project quota — no value exists; must be decided**, malware scanning, filename sanitisation, image-dimension limits.   | R · **DECISION OPEN** (Product + Security) |
| Storage provider       | Cloudinary is configured, built for media assets (`resourceType: image                                                                                                                                          | video                                      | raw`). Suitability for contracts/agreements/PDFs/`docx` (confidential documents, access control, signed/expiring URLs, data residency) is **not assessed**. | **DECISION OPEN** (Security + Legal) |
| Download authorization | Authorization per request; short-lived signed URLs or streamed proxy; no public permanent URLs for confidential documents (`MediaDoc.url` is currently a stored URL).                                           | R · SECURITY APPROVAL REQUIRED             |
| Versioning             | "Scope Pack v03" implies document versions; version model and immutability of an agreed document are undefined.                                                                                                 | **DECISION OPEN**                          |
| Deletion & retention   | Tombstone/sweep exists for storage. Retention periods, legal hold and user deletion are undefined.                                                                                                              | **DECISION OPEN** (Legal/Privacy)          |
| Auditability           | Upload/download/delete events recorded with allow-listed metadata.                                                                                                                                              | R                                          |
| Preview                | The frontend text-preview cap (200 KB) is a UI choice; server-provided previews, if any, are a separate decision.                                                                                               | —                                          |

## 2. Messaging

### 2.1 What exists

| Layer    | Fact                                                                                                                                                                                                                                                 | Evidence                                         |
| -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------ |
| Frontend | Inbox: filter chips, conversation list with unread counters, 3-pane layout, bid card, composer, quick replies, attachments (local), detail panel; client↔agency threads and agency↔client threads in seed data. Messages "update this browser only". | `InboxPage.tsx`, `lib/inbox.ts`, `data/inbox.ts` |
| Frontend | Conversation model: `kind: "text" \| "file" \| "offer" \| "system"` messages.                                                                                                                                                                        | `types.ts`                                       |
| Backend  | **Nothing.**                                                                                                                                                                                                                                         | —                                                |

### 2.2 Requirements

| Topic                         | Requirement                                                                                                                                                                                         | Status                                                  |
| ----------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------- |
| Persistence                   | Conversations and messages persisted, ordered by server timestamp, immutable except by defined edit/delete policy (undefined).                                                                      | R · D                                                   |
| Membership                    | A conversation belongs to a project/bid context with explicit participants; authorization per message read/write. Staff access to customer conversations (support/disputes) needs an approved rule. | R · SECURITY + LEGAL                                    |
| Message kinds                 | `text`, `file`, `offer`, `system` need server schemas; **`offer` carries money terms → server validation against project/estimate, never client-trusted.**                                          | R                                                       |
| Read receipts / unread counts | Per-participant read marker; counts derived server-side.                                                                                                                                            | R · D (whether receipts are visible to the other party) |
| Real-time                     | Polling vs. SSE/WebSocket undecided.                                                                                                                                                                | D                                                       |
| Moderation                    | Content reporting, abuse handling and off-platform-contact policy (the prototype hides contact details until unlock) undefined.                                                                     | D · Legal                                               |
| Quick replies                 | Templates are local; whether they are user- or system-owned is undefined.                                                                                                                           | D                                                       |
| Rate limits & size            | Message length, attachment count, send rate.                                                                                                                                                        | D                                                       |
| Search                        | Not in the prototype beyond filters.                                                                                                                                                                | —                                                       |

## 3. Notifications

### 3.1 What exists

| Layer    | Fact                                                                                                                   | Evidence                                                                              |
| -------- | ---------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| Frontend | Bell popover with unread count, per-role lists, mark-read, open-target (jump to the related screen). Local state only. | `WorkspaceDialog.tsx`, `types.ts` `WorkspaceNotification`, `Notifications.module.css` |
| Backend  | `DeviceTokenDoc` (owner, FCM `token` unique, platform `web                                                             | android                                                                               | ios`, deviceName, `active`, `lastSeenAt`) and an FCM `push.service` that retires dead tokens and batches ≤500. **No routes, no in-app store, no preferences, no outbox.** | `src/modules/notifications/**` |
| Backend  | `mailer.ts` optional SMTP. No templates, no queue.                                                                     | `src/utils/mailer.ts`                                                                 |

### 3.2 Requirements

| Topic               | Requirement                                                                                                                                                                                                     | Status         |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------- |
| Creation            | Notifications are created by domain events (new bid, message, milestone state change, review result), stored per recipient with type, target reference, read state, created time.                               | R              |
| Delivery & retries  | In-app (always), push (opt-in), email (opt-in). Delivery must not be coupled to the business transaction: durable **outbox** with retry/backoff and dead-lettering (RQ-12 states "future durable outbox only"). | R · D channels |
| Preferences         | Per-user, per-type, per-channel; defaults; legally required notices that cannot be disabled.                                                                                                                    | D              |
| Idempotency         | An event must not create duplicate notifications on retry.                                                                                                                                                      | R              |
| Truthfulness        | UI must not claim delivery (e.g. "analyst notified") unless the event is persisted and queued. Prototype wording was corrected to "Preview: no request sent".                                                   | R              |
| Auditability        | Sent/failed attempts recorded; PII-minimal payloads.                                                                                                                                                            | R              |
| Admin notifications | Admin notification popover and "operational controls" are mock; event catalogue undefined.                                                                                                                      | D              |
