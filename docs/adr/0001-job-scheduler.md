# ADR 0001: Job scheduler

Status: accepted (M2-T06) · Date: 2026-12-12

## Context

The server needs recurring background work (media tombstone sweep now; auto-release, reminders and outbox delivery later). It may run as several instances, and no queue or Redis is in the stack. MongoDB (replica set) is already required.

## Decision

An in-process scheduler (`src/shared/jobs`) coordinated through a MongoDB lease collection (`job_leases`).

- One document per job. `nextRunAt` is both the next due time and the lease expiry.
- Every instance polls (default 10s). `findOneAndUpdate({_id, nextRunAt <= now})` with upsert acquires atomically; a duplicate-key error means another instance holds it.
- A heartbeat renews the lease every `leaseMs / 3`. If renewal fails the run's `AbortSignal` fires.
- A crashed owner is replaced once its lease lapses.
- On finish the lease is released with `nextRunAt = finishedAt + intervalMs` (fixed delay, no overlap) and the outcome is stored.
- Failed attempts retry in-process with exponential backoff and jitter (`maxAttempts`, `retryBaseDelayMs`). After the last attempt the failure is recorded and the job waits for its next interval.
- Metrics: `job_runs_total{job,status}`, `job_duration_seconds{job}`, `job_last_success_timestamp_seconds{job}`.
- Shutdown aborts running jobs and waits for them to settle.

## Consequences

- No new infrastructure; works with one or many instances.
- Jobs must be idempotent: a run can be aborted or repeated after lease loss.
- Interval scheduling only. Wall-clock schedules (e.g. daily 06:00) need a cron-style `nextRunAt` calculation; add it when the auto-release job lands.
- Durable per-item work (notifications, payments) belongs in the outbox (M2-T07), not here. This scheduler triggers sweeps.

## Alternatives rejected

- BullMQ/Redis: new infrastructure for current needs.
- Agenda/Bree: extra dependency and its own data model for a small requirement.
- Plain `setInterval` per instance: duplicate runs with several instances.
