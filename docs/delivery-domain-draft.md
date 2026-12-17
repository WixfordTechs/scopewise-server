# Delivery domain: draft for owner approval (R4-01)

Status: **APPROVED by the owner, 2026-12-17.** The four open questions at the end were answered as drafted (see §9), so this
document is what the delivery code is built against. Where an owner answer already exists it is cited (D5, D6, D7 from the
2026-12-17 answers). Items still marked **proposed** are the agent's shape for parts the owner has not ruled on.

## 1. What already exists (do not redo)

- Hire: `bid.won`, `project.agencyId`, one `IntroductionRecord`.
- Plan: the hired agency proposes 1–10 milestones summing to the won bid; the client accepts once (`planStatus`).
- Milestone states: `planned → in_progress → submitted → approved | changes_requested` (+ `disputed` freeze, `result`).
- Change requests (raise, approve or reject), disputes (open, staff question, decision), reviews, auto-release after 14
  days with reminders on day 7 and 13 (D5), start of the next milestone, project `closed` with `closedReason`.

## 2. Project state diagram (built)

```
draft ──publish──▶ published ──hire──▶ published (agencyId set)
  │                   │                    │
  │                   └─cancel (no agency)─┴─▶ closed (cancelled)
  │                                         │
  │                    all milestones approved ──▶ closed (completed)
  │                    cancel with an agency (D6) ──▶ closed (cancelled)
published ──moderation──▶ held ──release──▶ published     held/published ──▶ removed (final)
```

`closed` keeps its reason: `completed` or `cancelled`. Nothing leaves `closed` or `removed`.

Milestone states (built): `planned`, `in_progress`, `submitted`, `approved`, `changes_requested`, and `cancelled` for a
milestone that never started when its project was cancelled (R4-05).

## 3. Agreement (R4-02, D7)

One agreement per project, **versioned**. Version 1 is created when the client accepts the plan; a new version is created
when a change request is approved (the scope changed). Each version holds the generated text (project, parties, scope,
milestones, price, the platform's demo terms) and a checksum.

Acceptance is a click by each party: `{ party, userId, version, acceptedAt, ip }`. A version is never edited: its text
and checksum are fixed when it is written, and acceptances and the lock are the only things added afterwards.

The **six stages** of DEL-01 are derived from what has been recorded on the current version, never stored:

| stage          | what makes it true                                |
| -------------- | ------------------------------------------------- |
| `required`     | no version exists yet (hired, plan not accepted)  |
| `draft`        | the version exists and neither side has opened it |
| `reviewed`     | both sides have opened this version               |
| `signed`       | one side accepted this version                    |
| `acknowledged` | both sides accepted the same version              |
| `locked`       | a party confirmed the lock after both acceptances |

A new version clears nothing already recorded (the old version keeps its own acceptances and lock) but needs two new
acceptances, so a project goes back to `draft` at the new version. **Locking is what allows funding** (payment is R6;
until then the lock is visible and `isLocked` is what a funding step will read).

## 4. Milestone, deliverable and revisions (R4-03, D6)

- A submission carries a note and up to 5 links (`https` only). Files join in R5.
- Each submission is kept as numbered **deliverable** `n` on the milestone, so history is never overwritten.
- The client approves or asks for changes (note required). Asking for changes is a **revision**; each milestone allows **2
  revisions** (D6). A third request is refused with a pointer to a change request ("a new request, priced").
- 14 days of silence after a submission approves it automatically (D5); a dispute freezes that timer.
- Due weeks: each milestone has `dueWeek` (from project start, set in the plan, editable by the agency until the milestone
  starts). Shown on the schedule; **never enforced** (proposed).

## 5. Completion and cancellation (R4-05, D6)

- **Completion:** when the last milestone is approved the project closes as `completed` (exists). The review prompt follows.
- **Cancellation with an agency, by either party:** finished (approved) milestones stay paid. A milestone that is running
  (`in_progress`, `submitted`, `changes_requested`) with held money goes **to dispute**, opened automatically with the
  cancelling party as the opener, so staff decide the split. Milestones not started are `cancelled` and nothing is held.
  The project closes as `cancelled`. (Money movements are R6.)

## 6. Tasks and kickoff (R4-04, built)

A **task** belongs to a project (optionally to a milestone): title, status `todo | doing | done`, optional assignee
(`client | agency`), optional due week, `kind` (`task | kickoff`). The kickoff checklist is five tasks of kind `kickoff`
created when the agreement locks (kickoff call, access and accounts, tooling, first backlog review, communication rhythm).
Both parties can read; the agency creates and edits; the client can tick tasks assigned to the client.
The **schedule** (Gantt) is a read model over milestones' `dueWeek` and tasks' due weeks. No assignment to individual
agency staff in this phase (DEL-12 stays out).

## 7. Activity timeline (R4-09, built)

An append-only `project_activity` list: `{ projectId, at, actor (client|agency|system), kind, text, refId }`. Written by
the same transaction as the change it describes. Kinds: `hired`, `plan_proposed`, `plan_accepted`, `agreement_created`,
`agreement_accepted`, `agreement_locked`, `milestone_submitted`, `milestone_approved`, `changes_requested`,
`change_raised`, `change_decided`, `dispute_opened`, `project_closed`, `project_cancelled`. Text never contains private
notes. Visible to both parties.

## 8. Quotes, guest links and export (R4-06 to R4-08, N-QUOTE-01, X-AUTH-04, N-INT-01)

> Status: **built** (server `7dfa88e`, `82cedc3`; web `5b51b9e`, `d580ff6`), except that a quote carries lines and a
> total rather than hours and rates — rates per line can join when the estimate side needs them.

- **Quote:** an agency's own proposal for its own client (title, client, company, summary, lines with amounts, note),
  with versions and the status `draft → waiting → client_replied → agreement → active`. The server adds the lines up; the
  total is never taken from the sender. A draft is edited in place; a quote already sent takes a new version on the next
  edit, and the client is shown the version they are answering. `subscriptionGate.canQuote` is asked on send and is off
  (D4).
- **Private client link:** a random token (stored only as a hash), expiring in 14 days, revocable, scoped to one quote,
  rate limited, and replaced whenever a new version is written. The guest reads that quote — the version, the lines, the
  total, the note and the agency's name, nothing else — and answers once: confirm the scope, or ask for a change with a
  note. No account. The web page is `/q/<token>` and is never indexed.
- **Export:** a project's backlog as CSV in our own layout or in the Jira / Linear / ClickUp / Asana column layouts, or as
  JSON. A due week is a week number, so the heading says so in every layout rather than pretending to be a date.

## 9. Open questions for the owner — answered 2026-12-17

1. Is **2 revisions** per milestone counted per submission round, or across the milestone's life?
   → **Across the milestone's life.** A milestone allows two revisions in total; the third request is refused with a pointer
   to a priced change request.
2. Should due dates ever block anything? → **No.** Due weeks are shown on the schedule and drive reminders only; nothing
   refuses a command because a due week passed.
3. Who may cancel: either party, or the client only? → **Either party.**
4. Does a cancelled project's agency still get a review prompt? → **Yes, both parties.**
