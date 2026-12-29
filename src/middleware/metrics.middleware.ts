import type { NextFunction, Request, RequestHandler, Response } from "express";
import { collectDefaultMetrics, Counter, Gauge, Histogram, Registry } from "prom-client";
import { env } from "@config/env.js";
import { service_name } from "@shared/identity.js";

/** Header value for `X-Response-Time`, used by the metrics middleware. */
const responseTimeKey = "__responseTimeMs";

type ResponseWithTiming = Response & { [responseTimeKey]?: number };

/**
 * Prometheus metrics for the service.
 *
 * A single {@link Registry} per process is the correct shape: the default
 * global registry becomes a problem in tests (duplicate metric errors on
 * re-import), so everything is owned explicitly here.
 *
 * The `/metrics` endpoint is intentionally **not** exposed by default — see
 * {@link MetricsMiddleware.isEnabled}. Metrics leak traffic volumes and route
 * structure, so they should be scraped over a private network.
 */
export class MetricsRegistry {
    private static instance: MetricsRegistry | undefined;

    public readonly registry = new Registry();
    public readonly httpRequestsTotal: Counter<"method" | "route" | "status_code">;
    public readonly httpRequestDuration: Histogram<"method" | "route" | "status_code">;
    public readonly httpRequestsInFlight: Gauge<"method">;
    public readonly processUptime: Gauge<"service">;
    /** Process memory by V8/OS kind, refreshed on every scrape (heap, external, array buffers, RSS). */
    public readonly processMemoryUsage: Gauge<"kind">;
    public readonly jobRunsTotal: Counter<"job" | "status">;
    public readonly jobDuration: Histogram<"job">;
    public readonly jobLastSuccess: Gauge<"job">;
    /** Retry attempts (beyond the first) per job — retry pressure signal. */
    public readonly jobRetriesTotal: Counter<"job">;
    /** Heartbeat/release lease losses per job — leader-election disturbance. */
    public readonly jobLeaseLostTotal: Counter<"job">;
    /**
     * Lease operation failures by bounded operation (`acquire|renew|release`).
     * `renew` counts *errors* (throw); a renew that returns false is a lease
     * loss and lands on {@link jobLeaseLostTotal} instead, so the two never
     * double-count the same event.
     */
    public readonly jobLeaseFailuresTotal: Counter<"job" | "operation">;
    /** Stale leases (previous owner's lease had expired) successfully taken over. */
    public readonly jobLeaseRecoveredTotal: Counter<"job">;
    /** Current active job executions in this process (label-free). */
    public readonly jobActive: Gauge<never>;
    /** Lease acquisition outcomes by job and bounded outcome (acquired|recovered|contended|error). */
    public readonly jobLeaseAcquisitionsTotal: Counter<"job" | "outcome">;
    /** Lease renewal outcomes by job and bounded outcome (success|lost|failure). */
    public readonly jobLeaseRenewalsTotal: Counter<"job" | "outcome">;
    /** Job runs aborted by a bounded reason (shutdown|lease_lost|lease_renewal_failed|timeout). */
    public readonly jobAbortsTotal: Counter<"job" | "reason">;
    /** Job runs terminated by their configured timeout. */
    public readonly jobTimeoutsTotal: Counter<"job">;
    /** Scheduler shutdown outcomes by bounded outcome (clean|timed_out). */
    public readonly jobSchedulerShutdownsTotal: Counter<"outcome">;
    /** Outbox rows whose event type has no registered handler (bounded, label-free). */
    public readonly outboxUnhandledPending: Gauge<never>;
    /**
     * Authentication failures by audience and bounded reason. Labels are
     * closed enums only — never email, user id, IP, session or token.
     */
    public readonly authFailuresTotal: Counter<"audience" | "reason">;
    /** Outbox deliveries by event type and outcome. Type is a closed registry; no payload/recipient labels. */
    public readonly outboxDeliveriesTotal: Counter<"type" | "outcome">;
    /** Pending outbox backlog gauge, refreshed by the worker each tick. */
    public readonly outboxPending: Gauge<"type">;
    /** Outbox handler invocations (delivery attempts) by registered event type. */
    public readonly outboxDeliveryAttemptsTotal: Counter<"type">;
    /** Active outbox leases (rows currently processing), label-free. */
    public readonly outboxActiveLeases: Gauge<never>;
    /** Stuck outbox leases recovered by the worker, label-free. */
    public readonly outboxLeaseRecoveriesTotal: Counter<never>;
    /** Outbox handler delivery latency in seconds by capped outcome. */
    public readonly outboxDeliveryDuration: Histogram<"outcome">;
    /** Upload requests currently holding an upload concurrency slot. */
    public readonly uploadActiveOperations: Gauge<never>;
    /** Upload requests rejected because the upload concurrency limit was reached. */
    public readonly uploadConcurrencyRejectionsTotal: Counter<never>;
    /** PDF renders currently holding a Chromium concurrency slot. */
    public readonly pdfActiveRenders: Gauge<never>;
    /** PDF renders waiting for a Chromium concurrency slot. */
    public readonly pdfRenderQueueDepth: Gauge<never>;
    /** PDF renders rejected because the render queue was full. */
    public readonly pdfRenderQueueRejectionsTotal: Counter<never>;

    private constructor() {
        this.registry.setDefaultLabels({ service: service_name });

        // Node process metrics: CPU, heap, GC, event-loop lag, FDs.
        collectDefaultMetrics({
            register: this.registry,
            prefix: "nodejs_",
            // Prevent cardinality explosions from per-version labels.
            labels: { service: service_name },
        });

        this.httpRequestsTotal = new Counter({
            name: "http_requests_total",
            help: "Total number of HTTP requests.",
            labelNames: ["method", "route", "status_code"] as const,
            registers: [this.registry],
        });

        this.httpRequestDuration = new Histogram({
            name: "http_request_duration_seconds",
            help: "HTTP request duration in seconds.",
            labelNames: ["method", "route", "status_code"] as const,
            // Tuned for an API: 5ms … 10s.
            buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
            registers: [this.registry],
        });

        this.jobRunsTotal = new Counter({
            name: "job_runs_total",
            help: "Background job runs by outcome.",
            labelNames: ["job", "status"] as const,
            registers: [this.registry],
        });

        this.jobDuration = new Histogram({
            name: "job_duration_seconds",
            help: "Background job run duration in seconds.",
            labelNames: ["job"] as const,
            buckets: [0.1, 0.5, 1, 5, 15, 60, 300, 900],
            registers: [this.registry],
        });

        this.jobLastSuccess = new Gauge({
            name: "job_last_success_timestamp_seconds",
            help: "Unix time of the last successful run of a background job.",
            labelNames: ["job"] as const,
            registers: [this.registry],
        });

        this.jobRetriesTotal = new Counter({
            name: "job_retries_total",
            help: "Background job retry attempts beyond the first attempt, by job.",
            labelNames: ["job"] as const,
            registers: [this.registry],
        });

        this.jobLeaseLostTotal = new Counter({
            name: "job_lease_lost_total",
            help: "Background job lease losses detected by heartbeat renewal or release, by job.",
            labelNames: ["job"] as const,
            registers: [this.registry],
        });

        this.jobLeaseFailuresTotal = new Counter({
            name: "job_lease_failures_total",
            help: "Background job lease operation failures by job and bounded operation (acquire|renew|release).",
            labelNames: ["job", "operation"] as const,
            registers: [this.registry],
        });

        this.jobLeaseRecoveredTotal = new Counter({
            name: "job_lease_recovered_total",
            help: "Background job leases taken over after the previous owner's lease expired, by job.",
            labelNames: ["job"] as const,
            registers: [this.registry],
        });

        this.jobActive = new Gauge({
            name: "job_active",
            help: "Background job executions currently active in this process, label-free.",
            registers: [this.registry],
        });

        this.jobLeaseAcquisitionsTotal = new Counter({
            name: "job_lease_acquisitions_total",
            help: "Background job lease acquisition outcomes by job (acquired|recovered|contended|error).",
            labelNames: ["job", "outcome"] as const,
            registers: [this.registry],
        });

        this.jobLeaseRenewalsTotal = new Counter({
            name: "job_lease_renewals_total",
            help: "Background job lease renewal outcomes by job (success|lost|failure).",
            labelNames: ["job", "outcome"] as const,
            registers: [this.registry],
        });

        this.jobAbortsTotal = new Counter({
            name: "job_aborts_total",
            help: "Background job runs aborted by a bounded reason (shutdown|lease_lost|lease_renewal_failed|timeout), by job.",
            labelNames: ["job", "reason"] as const,
            registers: [this.registry],
        });

        this.jobTimeoutsTotal = new Counter({
            name: "job_timeouts_total",
            help: "Background job runs terminated by their configured timeout, by job.",
            labelNames: ["job"] as const,
            registers: [this.registry],
        });

        this.jobSchedulerShutdownsTotal = new Counter({
            name: "job_scheduler_shutdowns_total",
            help: "Background job scheduler shutdown outcomes (clean|timed_out).",
            labelNames: ["outcome"] as const,
            registers: [this.registry],
        });

        this.authFailuresTotal = new Counter({
            name: "auth_failures_total",
            help: "Authentication/authorization failures by audience and bounded reason. No identities or credentials are labelled.",
            labelNames: ["audience", "reason"] as const,
            registers: [this.registry],
        });

        this.outboxDeliveriesTotal = new Counter({
            name: "outbox_deliveries_total",
            help: "Outbox delivery outcomes by registered event type: delivered, retry (retryable failure), dead_letter (permanent failure after ceiling), no_handler, superseded, aborted. No payloads, recipients or secrets are labelled.",
            labelNames: ["type", "outcome"] as const,
            registers: [this.registry],
        });

        this.outboxPending = new Gauge({
            name: "outbox_pending",
            help: "Pending outbox rows by registered event type (worker-refreshed gauge).",
            labelNames: ["type"] as const,
            registers: [this.registry],
        });

        this.outboxUnhandledPending = new Gauge({
            name: "outbox_pending_unhandled",
            help: "Pending outbox rows whose event type has no registered handler (deliberately label-free).",
            registers: [this.registry],
        });

        this.outboxDeliveryAttemptsTotal = new Counter({
            name: "outbox_delivery_attempts_total",
            help: "Outbox handler delivery attempts by registered event type.",
            labelNames: ["type"] as const,
            registers: [this.registry],
        });

        this.outboxActiveLeases = new Gauge({
            name: "outbox_active_leases",
            help: "Outbox rows currently leased by a worker (status=processing), label-free.",
            registers: [this.registry],
        });

        this.outboxLeaseRecoveriesTotal = new Counter({
            name: "outbox_lease_recoveries_total",
            help: "Stuck outbox leases released for retry or dead-letter by the worker, label-free.",
            registers: [this.registry],
        });

        this.outboxDeliveryDuration = new Histogram({
            name: "outbox_delivery_duration_seconds",
            help: "Outbox handler delivery latency in seconds by capped outcome.",
            labelNames: ["outcome"] as const,
            buckets: [0.01, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30],
            registers: [this.registry],
        });

        this.httpRequestsInFlight = new Gauge({
            name: "http_requests_in_flight",
            help: "Number of HTTP requests currently being processed.",
            labelNames: ["method"] as const,
            registers: [this.registry],
        });

        this.processUptime = new Gauge({
            name: "process_uptime_seconds",
            help: "Process uptime in seconds.",
            labelNames: ["service"] as const,
            registers: [this.registry],
        });

        this.processMemoryUsage = new Gauge({
            name: "process_memory_usage_bytes",
            help: "Process memory usage in bytes by kind (heap_used, heap_total, external, array_buffers, rss).",
            labelNames: ["kind"] as const,
            registers: [this.registry],
        });

        this.uploadActiveOperations = new Gauge({
            name: "upload_active_operations",
            help: "Upload requests currently holding an upload concurrency slot.",
            registers: [this.registry],
        });
        this.uploadConcurrencyRejectionsTotal = new Counter({
            name: "upload_concurrency_rejections_total",
            help: "Upload requests rejected because upload concurrency was saturated.",
            registers: [this.registry],
        });
        this.pdfActiveRenders = new Gauge({
            name: "pdf_active_renders",
            help: "PDF renders currently holding a Chromium concurrency slot.",
            registers: [this.registry],
        });
        this.pdfRenderQueueDepth = new Gauge({
            name: "pdf_render_queue_depth",
            help: "PDF renders waiting for a Chromium concurrency slot.",
            registers: [this.registry],
        });
        this.pdfRenderQueueRejectionsTotal = new Counter({
            name: "pdf_render_queue_rejections_total",
            help: "PDF renders rejected because the Chromium render queue was full.",
            registers: [this.registry],
        });
        this.uploadActiveOperations.set(0);
        this.jobActive.set(0);
        this.outboxActiveLeases.set(0);
        this.pdfActiveRenders.set(0);
        this.pdfRenderQueueDepth.set(0);
    }

    /** Process-wide singleton. */
    public static get(): MetricsRegistry {
        MetricsRegistry.instance ??= new MetricsRegistry();
        return MetricsRegistry.instance;
    }

    /** Renders all metrics in Prometheus text exposition format. */
    public async render(): Promise<string> {
        this.processUptime.set({ service: service_name }, process.uptime());
        const usage = process.memoryUsage();
        this.processMemoryUsage.set({ kind: "heap_used" }, usage.heapUsed);
        this.processMemoryUsage.set({ kind: "heap_total" }, usage.heapTotal);
        this.processMemoryUsage.set({ kind: "external" }, usage.external);
        this.processMemoryUsage.set({ kind: "array_buffers" }, usage.arrayBuffers);
        this.processMemoryUsage.set({ kind: "rss" }, usage.rss);
        return this.registry.metrics();
    }

    public get contentType(): string {
        return this.registry.contentType;
    }
}

/**
 * Instruments every request: counts, latency histogram, and in-flight gauge.
 *
 * Route labels use the *matched route pattern* (`/api/v1/users/:id`) rather than
 * the raw URL — otherwise every id becomes a new label and the cardinality
 * explodes, which is the classic Prometheus outage.
 */
export class MetricsMiddleware {
    /** Enabled unless explicitly switched off (see `METRICS_ENABLED`). */
    public static isEnabled(): boolean {
        return env.METRICS_ENABLED;
    }

    public static instrument(): RequestHandler {
        const metrics = MetricsRegistry.get();

        return (req: Request, res: Response, next: NextFunction): void => {
            if (!MetricsMiddleware.isEnabled()) {
                next();
                return;
            }

            const method = req.method;
            const startedAt = process.hrtime.bigint();

            metrics.httpRequestsInFlight.inc({ method });

            // `finish` covers success; `close` covers aborted clients.
            let recorded = false;
            const record = (): void => {
                if (recorded) return;
                recorded = true;

                const elapsedNs = process.hrtime.bigint() - startedAt;
                const elapsedSeconds = Number(elapsedNs) / 1e9;

                (res as ResponseWithTiming)[responseTimeKey] = elapsedSeconds * 1_000;

                // `req.route` is populated once a handler matches; fall back to
                // a coarse bucket so unmatched traffic still lands somewhere.
                const route = (req.route as { path?: string } | undefined)?.path ?? "unmatched";
                const labels = {
                    method,
                    route: `${req.baseUrl}${route === "unmatched" ? "" : route}` || route,
                    status_code: String(res.statusCode),
                };

                metrics.httpRequestsTotal.inc(labels);
                metrics.httpRequestDuration.observe(labels, elapsedSeconds);
                metrics.httpRequestsInFlight.dec({ method });
            };

            res.once("finish", record);
            res.once("close", record);

            next();
        };
    }
}

/** Exposes the Prometheus scrape endpoint. Mount at `/metrics`. */
export const metricsHandler: RequestHandler = (_req, res, next): void => {
    MetricsRegistry.get()
        .render()
        .then((body) => {
            res.setHeader("Content-Type", MetricsRegistry.get().contentType);
            res.send(body);
        })
        .catch(next);
};
