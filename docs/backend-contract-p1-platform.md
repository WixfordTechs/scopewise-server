# Admin Platform Foundations (P1) — Contract Note

> **Status: implemented in `scopewise-server`; evidence is the code and its tests.** This note
> records what changed for clients. It approves nothing: the product decisions behind it are
> `N-NOT-02` and `N-CAL-01` in `PRODUCT_DECISIONS.md` Part M (the owner's own words). The
> authoritative wire contract is [`openapi.json`](./openapi.json); every change below is additive
> (N-DATA-01d), so existing clients keep working.

## 1. Notifications (M4-T04, X-NOT-01, N-NOT-02)

| Endpoint                               | Access  | Notes                                                                                 |
| -------------------------------------- | ------- | ------------------------------------------------------------------------------------- |
| `GET /staff/notifications`             | session | `?limit&cursor`; opaque cursor on `(createdAt,_id)`; `data.meta`; `available` is true |
| `PATCH /staff/notifications/{id}/read` | session | Idempotent by nature; a row that is not yours is a 404; returns the new unread total  |
| `POST /staff/notifications/read-all`   | session | Marks the caller's rows read; returns `updated` and the new unread total              |

- Read state belongs to the recipient. The two mutations declare audit `none` with a reason (own
  read marker, no business effect) and idempotency `repeatable`; the registry tests enforce both.
- `unreadCount` is the caller's total, not the page's.
- Producers (rows are written in the same transaction as the business change, so a rolled-back
  change leaves no notification; `sourceEventId` makes redelivery a no-op):

| Event                                        | Recipient                                 | Link                        |
| -------------------------------------------- | ----------------------------------------- | --------------------------- |
| Review assigned / reassigned to someone else | the new owner (self-assignment is silent) | `/queue?drawer=review&id=…` |
| Agency application submitted or resubmitted  | every active staff member holding `vet`   | `/vetting?drawer=app&id=…`  |
| Staff role changed, suspended, reactivated   | that staff member                         | `/overview`                 |

Rows carry no customer personal data and no free text.

## 2. Business calendar (M4-T10, N-CAL-01)

| Endpoint                         | Access                  | Notes                                                                 |
| -------------------------------- | ----------------------- | --------------------------------------------------------------------- |
| `GET /staff/settings/calendar`   | `settings` (admin only) | Stored calendar, or the default with `version: 0, isDefault: true`    |
| `PATCH /staff/settings/calendar` | `settings` (admin only) | `Idempotency-Key` required; body carries the `version` it was read at |

- Default (owner-approved, editable): Saturday–Thursday, 09:00–18:00, `Asia/Dhaka`, no holiday.
- Compare-and-set on `version` (`0` = first save). Stale version → 409 `VERSION_CONFLICT`; a save that
  changes nothing after the first one → 412. Audit event `settings.calendar_updated` is written in the
  same transaction (changed field names only).
- Internal API for the SLA work: `CalendarService.addBusinessMinutes` / `businessMinutesBetween`
  (pure clock in `business-clock.ts`, DST-safe). Nothing consumes it yet — RQ-13 (SLA targets) is
  still undecided, so `slaAtRisk` stays `pending` in the overview.

## 3. Overview (M4-T03)

`openReviews`, `assignedToMe` and `agenciesToVet` are now `available` with real counts, each only
for a caller who holds the permission of the queue it counts; `sections.oldestReviews` returns the
five oldest open reviews as the same summary rows `GET /staff/reviews` returns. Everything without
a data source (revenue, funnels, SLA, consultations, accuracy) remains `pending` with its milestone.

## 4. Search (M4-T05)

New kinds `review` (audience `review`; matches reference, project and client names, never the
brief) and `app` (audience `vet`; matches the agency name). A caller without the audience gets no
section and no count. `lead`, `mproj` and `cr` stay in `pendingKinds`.

## 5. Quality gates for new staff routes (M4-T08, M4-T09)

- Routers are mounted from one list, `src/routes/staff-routers.ts`; the registry, authorization-matrix
  and audit/idempotency tests all read that list, so a new router cannot be forgotten by a test.
- The admin repository adapters have MSW contract tests (`live-adapters.contract.test.ts`) for every
  live port, including the new mutations; `api:check` and `api:mirror-check` guard the generated types.
- Denied-action counting already exists (`auth_failures_total{reason="forbidden"}`).
