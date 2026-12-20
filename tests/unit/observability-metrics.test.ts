import { describe, expect, it } from "vitest";
import { MetricsRegistry } from "@middleware/metrics.middleware.js";

const metricValue = async (name: string, labels: Record<string, string>): Promise<number> => {
    const text = await MetricsRegistry.get().render();
    const wanted = Object.entries(labels)
        .map(([key, value]) => `${key}="${value}"`)
        .join(",");
    for (const line of text.split("\n")) {
        if (line.startsWith(`${name}{`) && line.includes(wanted)) {
            return Number(line.trim().split(/\s+/).pop());
        }
    }
    return 0;
};

describe("auth failure metrics (M2-T10)", () => {
    it("counts a bounded reason exactly once per increment", async () => {
        const before = await metricValue("auth_failures_total", {
            audience: "staff",
            reason: "missing_token",
        });

        MetricsRegistry.get().authFailuresTotal.inc({ audience: "staff", reason: "missing_token" });
        MetricsRegistry.get().authFailuresTotal.inc({ audience: "staff", reason: "missing_token" });

        const after = await metricValue("auth_failures_total", {
            audience: "staff",
            reason: "missing_token",
        });
        expect(after - before).toBe(2);
    });

    it("keeps labels closed: job counters never carry identities or amounts", async () => {
        const text = await MetricsRegistry.get().render();

        for (const line of text.split("\n")) {
            if (
                !line.startsWith("auth_failures_total{") &&
                !line.startsWith("job_retries_total{")
            ) {
                continue;
            }
            expect(line).not.toMatch(/email=|user_id=|staff_id=|amount=|account=/i);
        }
        expect(text).toContain("auth_failures_total");
        expect(text).toContain("job_retries_total");
        expect(text).toContain("job_lease_lost_total");
    });

    it("exposes only the bounded audience/reason combinations", async () => {
        const audiences = new Set<string>();
        const reasons = new Set<string>();
        for (const line of (await MetricsRegistry.get().render()).split("\n")) {
            if (!line.startsWith("auth_failures_total{")) continue;
            const audience = /audience="([^"]+)"/.exec(line)?.[1];
            const reason = /reason="([^"]+)"/.exec(line)?.[1];
            if (audience) audiences.add(audience);
            if (reason) reasons.add(reason);
        }
        for (const audience of audiences) expect(["staff", "user"]).toContain(audience);
        for (const reason of reasons) {
            expect([
                "missing_token",
                "invalid_token",
                "forbidden",
                "bff_auth",
                "invalid_credentials",
                "unavailable",
            ]).toContain(reason);
        }
    });
});

describe("resource concurrency metrics", () => {
    const metricLine = async (name: string): Promise<string | undefined> => {
        const matcher = new RegExp(`^${name}(?:\\{[^}]*\\})?\\s+([-+eE0-9.]+)$`);
        return (await MetricsRegistry.get().render())
            .split("\n")
            .find((line) => matcher.test(line.trim()));
    };

    it("exposes bounded, label-free upload and PDF resource gauges/counters", async () => {
        for (const name of [
            "upload_active_operations",
            "upload_concurrency_rejections_total",
            "pdf_active_renders",
            "pdf_render_queue_depth",
            "pdf_render_queue_rejections_total",
        ]) {
            const line = await metricLine(name);
            expect(line, name).toBeDefined();
            expect(Number(line!.trim().split(/\s+/).pop()), name).toBeGreaterThanOrEqual(0);
        }
        const metrics = MetricsRegistry.get();
        const before = await metricLine("upload_concurrency_rejections_total");
        metrics.uploadConcurrencyRejectionsTotal.inc();
        const after = await metricLine("upload_concurrency_rejections_total");
        expect(Number(after!.trim().split(/\s+/).pop())).toBe(
            Number(before!.trim().split(/\s+/).pop()) + 1,
        );
    });
});

describe("process memory metrics", () => {
    it("exposes the bounded memory kinds with numeric values on scrape", async () => {
        const text = await MetricsRegistry.get().render();
        for (const kind of ["heap_used", "heap_total", "external", "array_buffers", "rss"]) {
            const line = text
                .split("\n")
                .find(
                    (entry) =>
                        entry.startsWith("process_memory_usage_bytes{") &&
                        entry.includes(`kind="${kind}"`),
                );
            expect(line, kind).toBeDefined();
            expect(Number(line!.trim().split(/\s+/).pop()), kind).toBeGreaterThan(0);
        }
    });
});

describe("scheduler metrics (M2-T10)", () => {
    it("counts retries and lease losses per job", async () => {
        const retriesBefore = await metricValue("job_retries_total", { job: "unit-probe" });
        const leaseBefore = await metricValue("job_lease_lost_total", { job: "unit-probe" });

        const metrics = MetricsRegistry.get();
        metrics.jobRetriesTotal.inc({ job: "unit-probe" });
        metrics.jobLeaseLostTotal.inc({ job: "unit-probe" });

        expect(
            (await metricValue("job_retries_total", { job: "unit-probe" })) - retriesBefore,
        ).toBe(1);
        expect(
            (await metricValue("job_lease_lost_total", { job: "unit-probe" })) - leaseBefore,
        ).toBe(1);
    });
});
