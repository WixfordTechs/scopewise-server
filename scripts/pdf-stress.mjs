// Real Chromium PDF rendering stress test.
//
//   pnpm build
//   CHROMIUM_EXECUTABLE_PATH=/path/to/chrome node scripts/pdf-stress.mjs --concurrency 2
//
// Runs the application's actual `dist/shared/pdf/chromium.js` renderer with the representative document
// templates (Scope Pack, SRS, estimate, invoice). It exercises below/at/above the configured concurrency
// limit, queue overflow, rendering failures, and repeated batches while sampling process memory, render
// queue depth and Chromium process processes. Prints a JSON report; exits non-zero on a bound or cleanup
// violation. If Chromium or the built dist is missing it reports the missing prerequisite and exits 2.
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const options = {
    chromium: process.env.CHROMIUM_EXECUTABLE_PATH ?? "",
    concurrency: Number(process.env.PDF_STRESS_CONCURRENCY ?? 2),
    intervalMs: Number(process.env.PDF_STRESS_INTERVAL_MS ?? 100),
    warmupBatches: Number(process.env.PDF_STRESS_WARMUP_BATCHES ?? 1),
    belowBatches: Number(process.env.PDF_STRESS_BELOW_BATCHES ?? 2),
    atBatches: Number(process.env.PDF_STRESS_AT_BATCHES ?? 2),
    aboveBatches: Number(process.env.PDF_STRESS_ABOVE_BATCHES ?? 3),
    overflowBatches: Number(process.env.PDF_STRESS_OVERFLOW_BATCHES ?? 2),
    failureBatches: Number(process.env.PDF_STRESS_FAILURE_BATCHES ?? 2),
    output: process.env.PDF_STRESS_OUTPUT ?? "",
};

const args = process.argv.slice(2);
for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    const next = () => {
        const value = args[index + 1];
        if (value === undefined) throw new Error(`${arg} needs a value`);
        index += 1;
        return value;
    };
    if (arg === "--chromium") options.chromium = next();
    else if (arg === "--concurrency") options.concurrency = Number(next());
    else if (arg === "--interval-ms") options.intervalMs = Number(next());
    else if (arg === "--warmup-batches") options.warmupBatches = Number(next());
    else if (arg === "--below-batches") options.belowBatches = Number(next());
    else if (arg === "--at-batches") options.atBatches = Number(next());
    else if (arg === "--above-batches") options.aboveBatches = Number(next());
    else if (arg === "--overflow-batches") options.overflowBatches = Number(next());
    else if (arg === "--failure-batches") options.failureBatches = Number(next());
    else if (arg === "--output") options.output = next();
    else throw new Error(`Unknown argument: ${arg}`);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const writeReport = async (report, exitCode = 0) => {
    const text = JSON.stringify(report, null, 2);
    if (options.output) await writeFile(options.output, `${text}\n`);
    console.log(text);
    process.exitCode = exitCode;
};

const main = async () => {
    if (options.chromium) options.chromium = path.resolve(options.chromium);
    if (!options.chromium || !existsSync(options.chromium)) {
        await writeReport(
            {
                ok: false,
                missingPrerequisite: "CHROMIUM_EXECUTABLE_PATH",
                message:
                    "Set CHROMIUM_EXECUTABLE_PATH (or pass --chromium) to a real Chromium executable; real PDF stress verification was not run.",
            },
            2,
        );
        return;
    }
    const distChromium = path.join(root, "dist/src/shared/pdf/chromium.js");
    if (!existsSync(distChromium)) {
        await writeReport(
            {
                ok: false,
                missingPrerequisite: "dist/src/shared/pdf/chromium.js",
                message: "Run `pnpm build` before the real PDF stress script.",
            },
            2,
        );
        return;
    }
    if (
        !Number.isInteger(options.concurrency) ||
        options.concurrency < 1 ||
        options.concurrency > 8
    ) {
        throw new Error("concurrency must be an integer between 1 and 8");
    }
    for (const key of [
        "warmupBatches",
        "belowBatches",
        "atBatches",
        "aboveBatches",
        "overflowBatches",
        "failureBatches",
    ]) {
        if (!Number.isInteger(options[key]) || options[key] < 0) {
            throw new Error(`${key} must be a non-negative integer`);
        }
    }

    process.env.CHROMIUM_EXECUTABLE_PATH = options.chromium;
    process.env.PDF_RENDER_CONCURRENCY = String(options.concurrency);
    process.env.NODE_ENV = "test";
    process.env.LOG_LEVEL = "silent";
    process.env.MONGODB_URI ??= "mongodb://127.0.0.1:1/never_connected";

    const [
        { renderPdf },
        { scopePackHtml, srsHtml, estimateHtml },
        { invoiceHtml },
        { MetricsRegistry },
    ] = await Promise.all([
        import(pathToFileURL(distChromium).href),
        import(pathToFileURL(path.join(root, "dist/src/modules/documents/documents.html.js")).href),
        import(pathToFileURL(path.join(root, "dist/src/modules/documents/invoice.html.js")).href),
        import(pathToFileURL(path.join(root, "dist/src/middleware/metrics.middleware.js")).href),
    ]);

    const concurrency = options.concurrency;
    const queueBound = concurrency * 4;

    const htmlTemplates = [
        scopePackHtml({
            pack: {
                number: 2,
                items: Array.from({ length: 12 }, (_, index) => ({
                    itemId: `i${index}`,
                    featureKey: `feature-${index}`,
                    name: `Booking flow step ${index + 1}`,
                    status: index % 3 === 0 ? "included" : "optional",
                    questionId: `q${index}`,
                    note: index % 2 === 0 ? "Confirmed with the client" : null,
                    mvp: index < 4,
                })),
                openQuestions: [
                    { questionId: "q1", text: "Who reschedules after the first reminder?" },
                    { questionId: "q2", text: "Should refunds be partial or full?" },
                ],
                checksum: "a".repeat(64),
                lockedAt: new Date("2026-12-16T10:00:00.000Z"),
            },
            project: "Clinic booking platform",
            briefLanguage: "bn",
        }),
        srsHtml({
            project: "Clinic booking platform",
            client: "Rahim Traders",
            agency: "Studio One",
            scope: ["Booking", "Reminders", "Admin console", "Reports"],
            milestones: [
                {
                    number: 1,
                    scope: "Booking flow",
                    amountMinor: 30_000_000,
                    dueWeek: 4,
                    state: "approved",
                },
                {
                    number: 2,
                    scope: "Admin console",
                    amountMinor: 20_000_000,
                    dueWeek: 8,
                    state: "in_progress",
                },
                {
                    number: 3,
                    scope: "Reports",
                    amountMinor: 10_000_000,
                    dueWeek: null,
                    state: "planned",
                },
            ],
            totalMinor: 60_000_000,
            agreementVersion: 2,
            checksum: "b".repeat(64),
        }),
        estimateHtml({
            project: "Clinic booking platform",
            snapshot: {
                number: 7,
                roles: [
                    { name: "Backend", hours: 70 },
                    { name: "Frontend", hours: 40 },
                    { name: "QA", hours: 10 },
                ],
                price: {
                    currency: "BDT",
                    low: { totalMinor: 12_000_000 },
                    high: { totalMinor: 18_000_000 },
                },
                priceBlocked: null,
                issuedAt: new Date("2026-12-16T00:00:00.000Z"),
                validityDays: 30,
                full: { lowHours: 90, expectedHours: 120, highHours: 160 },
                mvp: { lowHours: 60, expectedHours: 80, highHours: 110 },
                confidence: { level: "med", score: 78, reason: "Some answers are open." },
                scopePackNumber: 2,
                libraryVersion: 3,
                rateCardVersion: 1,
            },
        }),
        invoiceHtml({
            number: "INV-ABC123-01",
            kind: "invoice",
            billedTo: "Rahim Traders",
            purpose: "M1 · Booking flow",
            amountMinor: 30_000_000,
            netMinor: 25_000_000,
            vatMinor: 5_000_000,
            vatRateBps: 2_000,
            vatLabel: "VAT (5%)",
            issuer: "ScopeWise",
            issuerBin: "DEMO-BIN",
            retentionYears: 5,
            issuedAt: "2026-12-16T00:00:00.000Z",
        }),
    ];
    const failureHtml =
        "<!doctype html><html><body><h1>forced render failure</h1><script>window.close()</script></body></html>";

    const chromiumDir = path.dirname(options.chromium);
    const countChromiumProcesses = async () => {
        if (process.platform !== "linux") return null;
        let count = 0;
        let entries;
        try {
            entries = await readdir("/proc");
        } catch {
            return null;
        }
        for (const entry of entries) {
            if (!/^\d+$/.test(entry)) continue;
            const pid = Number(entry);
            if (pid === process.pid) continue;
            try {
                const cmdline = await readFile(`/proc/${entry}/cmdline`, "utf8");
                // Match only argv[0] (the executable), never the shell command string that launched this
                // script with CHROMIUM_EXECUTABLE_PATH=... in its arguments.
                const executable = cmdline.split("\0")[0] ?? "";
                if (
                    executable === options.chromium ||
                    executable.startsWith(`${chromiumDir}${path.sep}chrome`)
                ) {
                    count += 1;
                }
            } catch {
                // process exited while scanning /proc
            }
        }
        return count;
    };

    const parseMetrics = (text) => {
        const values = {};
        for (const line of text.split("\n")) {
            if (line.startsWith("#") || line.trim() === "") continue;
            const match = /^([a-zA-Z_:][a-zA-Z0-9_:]*)(?:\{([^}]*)\})?\s+([-+eE0-9.]+)$/.exec(
                line.trim(),
            );
            if (!match) continue;
            const [, name, labels, raw] = match;
            const value = Number(raw);
            if (!Number.isFinite(value)) continue;
            if (name === "process_memory_usage_bytes") {
                const kind = /kind="([^"]+)"/.exec(labels ?? "")?.[1];
                if (kind) values[`memory_${kind}`] = value;
            } else if (name === "pdf_active_renders") values.activeRenders = value;
            else if (name === "pdf_render_queue_depth") values.queueDepth = value;
            else if (name === "pdf_render_queue_rejections_total") values.queueRejections = value;
        }
        return values;
    };

    const readState = async (phase, label) => {
        const metrics = parseMetrics(await MetricsRegistry.get().render());
        const chromiumProcesses = await countChromiumProcesses();
        return {
            phase,
            label,
            at: new Date().toISOString(),
            heapUsedBytes: metrics.memory_heap_used ?? null,
            heapTotalBytes: metrics.memory_heap_total ?? null,
            externalBytes: metrics.memory_external ?? null,
            arrayBuffersBytes: metrics.memory_array_buffers ?? null,
            rssBytes: metrics.memory_rss ?? null,
            activeRenders: metrics.activeRenders ?? 0,
            queueDepth: metrics.queueDepth ?? 0,
            queueRejections: metrics.queueRejections ?? 0,
            chromiumProcesses,
        };
    };

    const observations = [];
    const maxima = {
        activeRenders: 0,
        queueDepth: 0,
        chromiumProcesses: 0,
    };
    const record = (sample) => {
        observations.push(sample);
        maxima.activeRenders = Math.max(maxima.activeRenders, sample.activeRenders);
        maxima.queueDepth = Math.max(maxima.queueDepth, sample.queueDepth);
        if (typeof sample.chromiumProcesses === "number") {
            maxima.chromiumProcesses = Math.max(maxima.chromiumProcesses, sample.chromiumProcesses);
        }
        return sample;
    };

    let phase = "warmup";
    let sampling = true;
    const sampler = (async () => {
        while (sampling) {
            await record(await readState(phase, "periodic"));
            await sleep(options.intervalMs);
        }
    })();

    const failures = [];
    const assert = (condition, message) => {
        if (!condition) failures.push(message);
    };
    const waitForSettled = async (timeoutMs = 10_000) => {
        const startedAt = Date.now();
        while (Date.now() - startedAt < timeoutMs) {
            const sample = await readState(phase, "settled");
            if (
                sample.activeRenders === 0 &&
                sample.queueDepth === 0 &&
                (sample.chromiumProcesses === 0 || sample.chromiumProcesses === null)
            ) {
                record(sample);
                return { settled: true, sample };
            }
            await sleep(50);
        }
        const sample = record(await readState(phase, "settle-timeout"));
        return { settled: false, sample };
    };

    const phaseStats = {};
    const totals = {
        attempts: 0,
        successes: 0,
        steadySuccesses: 0,
        renderFailures: 0,
        overflowRejections: 0,
        pdfBytes: 0,
    };
    let templateCursor = 0;

    const recordPhase = (name, stats) => {
        phaseStats[name] = phaseStats[name] ?? {
            batches: 0,
            attempts: 0,
            successes: 0,
            renderFailures: 0,
            overflowRejections: 0,
            durationMs: 0,
        };
        const entry = phaseStats[name];
        entry.batches += 1;
        entry.attempts += stats.attempts;
        entry.successes += stats.successes;
        entry.renderFailures += stats.renderFailures;
        entry.overflowRejections += stats.overflowRejections;
        entry.durationMs += stats.durationMs;
    };

    const runBatch = async (name, count, htmlFor, expected) => {
        const startedAt = performance.now();
        const tasks = Array.from({ length: count }, (_, index) => {
            const html = htmlFor(index);
            return renderPdf(html).then(
                (buffer) => ({ kind: "fulfilled", buffer }),
                (error) => ({ kind: "rejected", error }),
            );
        });
        // Active/queue gauges update synchronously; take an immediate in-flight observation.
        record(await readState(name, "inflight"));
        const results = await Promise.all(tasks);
        const durationMs = Number((performance.now() - startedAt).toFixed(1));
        const settled = await waitForSettled();
        assert(settled.settled, `${name}: active renders / queue / browsers did not settle`);

        let successes = 0;
        let renderFailures = 0;
        let overflowRejections = 0;
        for (let index = 0; index < results.length; index += 1) {
            const result = results[index];
            if (result.kind === "fulfilled") {
                successes += 1;
                const pdf = Buffer.from(result.buffer);
                const header = pdf.subarray(0, 5).toString("ascii");
                if (!header.startsWith("%PDF-") || pdf.length < 500) {
                    failures.push(`${name}: render ${index} did not produce a valid PDF`);
                }
                totals.pdfBytes += pdf.length;
            } else {
                const error = result.error;
                const message = error instanceof Error ? error.message : String(error);
                const httpStatus = error?.httpStatus;
                if (
                    expected === "overflow" &&
                    index >= concurrency + queueBound &&
                    httpStatus === 503
                ) {
                    overflowRejections += 1;
                    if (!/busy/i.test(message)) {
                        failures.push(`${name}: overflow rejection message was not the busy 503`);
                    }
                } else if (
                    expected === "failure" &&
                    httpStatus === 503 &&
                    /rendered/i.test(message)
                ) {
                    renderFailures += 1;
                } else {
                    failures.push(
                        `${name}: unexpected render result at ${index}: ${message} (status ${httpStatus ?? "none"})`,
                    );
                }
            }
        }
        totals.attempts += count;
        totals.successes += successes;
        if (phase !== "warmup") totals.steadySuccesses += successes;
        totals.renderFailures += renderFailures;
        totals.overflowRejections += overflowRejections;
        recordPhase(name, {
            attempts: count,
            successes,
            renderFailures,
            overflowRejections,
            durationMs,
        });
        return { successes, renderFailures, overflowRejections, durationMs, settled };
    };

    const templateFor = (index) => {
        const html = htmlTemplates[templateCursor % htmlTemplates.length];
        templateCursor += 1;
        return html + `<!-- render ${index} -->`;
    };

    const concurrencyForBelow = Math.max(1, concurrency - 1);

    // Warm-up, kept separate from steady-state memory measurements.
    phase = "warmup";
    for (let batch = 0; batch < options.warmupBatches; batch += 1) {
        await runBatch("warmup", concurrency, () => templateFor(templateCursor), "success");
    }
    const warmup = await waitForSettled();
    assert(warmup.settled, "warmup did not return active renders / browsers to zero");
    const baseline = record(await readState("warmup", "baseline"));
    const steadySamplesStart = observations.length;

    phase = "steady";
    for (let batch = 0; batch < options.belowBatches; batch += 1) {
        await runBatch(
            "belowLimit",
            concurrencyForBelow,
            () => templateFor(templateCursor),
            "success",
        );
    }
    for (let batch = 0; batch < options.atBatches; batch += 1) {
        await runBatch("atLimit", concurrency, () => templateFor(templateCursor), "success");
    }
    const aboveCount = concurrency + Math.max(1, Math.floor(queueBound / 2));
    for (let batch = 0; batch < options.aboveBatches; batch += 1) {
        await runBatch("aboveLimit", aboveCount, () => templateFor(templateCursor), "success");
    }
    const overflowCount = concurrency + queueBound + 2;
    const rejectionsBefore = (await readState("steady", "before-overflow")).queueRejections;
    for (let batch = 0; batch < options.overflowBatches; batch += 1) {
        await runBatch("overflow", overflowCount, () => templateFor(templateCursor), "overflow");
    }
    const rejectionsAfter = (await readState("steady", "after-overflow")).queueRejections;

    // Real rendering failures (Chromium page detached by window.close) followed by a successful render
    // each round, proving failure paths release browser processes and concurrency slots.
    for (let round = 0; round < options.failureBatches; round += 1) {
        await runBatch(
            "failure",
            Math.min(concurrency + 1, concurrency + queueBound),
            () => failureHtml,
            "failure",
        );
        await runBatch("postFailureSuccess", 1, () => templateFor(templateCursor), "success");
    }
    const finalSettle = await waitForSettled();
    assert(finalSettle.settled, "final settle did not return active renders / browsers to zero");

    sampling = false;
    await sampler;
    const finalSample = record(await readState("steady", "final"));

    const steadyObservations = observations.slice(steadySamplesStart);
    const memoryKeys = [
        "heapUsedBytes",
        "heapTotalBytes",
        "externalBytes",
        "arrayBuffersBytes",
        "rssBytes",
    ];
    const slopePerSecond = (samples, key) => {
        const points = samples.filter((row) => typeof row[key] === "number");
        if (points.length < 2) return 0;
        const start = Date.parse(points[0].at);
        const xs = points.map((row) => (Date.parse(row.at) - start) / 1000);
        const ys = points.map((row) => row[key]);
        const meanX = xs.reduce((sum, value) => sum + value, 0) / xs.length;
        const meanY = ys.reduce((sum, value) => sum + value, 0) / ys.length;
        let numerator = 0;
        let denominator = 0;
        for (let index = 0; index < xs.length; index += 1) {
            numerator += (xs[index] - meanX) * (ys[index] - meanY);
            denominator += (xs[index] - meanX) ** 2;
        }
        return denominator === 0 ? 0 : Number((numerator / denominator).toFixed(1));
    };
    const summarizeMemory = (samples) =>
        Object.fromEntries(
            memoryKeys.map((key) => {
                const values = samples
                    .map((row) => row[key])
                    .filter((value) => typeof value === "number");
                return [
                    key,
                    values.length === 0
                        ? null
                        : {
                              first: values[0],
                              last: values[values.length - 1],
                              min: Math.min(...values),
                              max: Math.max(...values),
                              netBytes: values[values.length - 1] - values[0],
                              slopeBytesPerSecond: slopePerSecond(samples, key),
                          },
                ];
            }),
        );

    const expectedOverflowRejections = options.overflowBatches * 2;
    assert(
        maxima.activeRenders <= concurrency,
        `active renders ${maxima.activeRenders} exceeded concurrency ${concurrency}`,
    );
    assert(
        maxima.queueDepth <= queueBound,
        `queue depth ${maxima.queueDepth} exceeded bound ${queueBound}`,
    );
    assert(
        maxima.chromiumProcesses > 0,
        "no Chromium browser process was observed during real renders",
    );
    assert(
        rejectionsAfter - rejectionsBefore === expectedOverflowRejections,
        `overflow metric delta ${rejectionsAfter - rejectionsBefore} did not equal ${expectedOverflowRejections}`,
    );
    assert(
        totals.overflowRejections === expectedOverflowRejections,
        `overflow rejections ${totals.overflowRejections} did not equal ${expectedOverflowRejections}`,
    );
    assert(finalSample.activeRenders === 0, "PDF active render gauge did not return to 0");
    assert(finalSample.queueDepth === 0, "PDF queue depth did not return to 0");
    assert(
        finalSample.chromiumProcesses === 0 || finalSample.chromiumProcesses === null,
        `Chromium processes remained after the run: ${finalSample.chromiumProcesses}`,
    );
    assert(
        finalSample.queueRejections - rejectionsBefore === expectedOverflowRejections,
        "queue rejection counter did not match overflow attempts",
    );

    const steadyDurationMs = steadyObservations.reduce((sum, sample, index) => {
        if (index === 0) return sum;
        const previous = steadyObservations[index - 1];
        return sum + Math.max(0, Date.parse(sample.at) - Date.parse(previous.at));
    }, 0);

    const report = {
        ok: failures.length === 0,
        measuredAt: new Date().toISOString(),
        node: process.version,
        chromiumExecutable: options.chromium,
        chromiumVersion: execFileSync(options.chromium, ["--version"], { encoding: "utf8" }).trim(),
        environment: {
            platform: process.platform,
            concurrencyConfigured: concurrency,
            queueBound,
            intervalMs: options.intervalMs,
            warmupBatches: options.warmupBatches,
            belowBatches: options.belowBatches,
            atBatches: options.atBatches,
            aboveBatches: options.aboveBatches,
            overflowBatches: options.overflowBatches,
            failureBatches: options.failureBatches,
            templates: ["scopePackHtml", "srsHtml", "estimateHtml", "invoiceHtml"],
        },
        assertions: { failures },
        limits: {
            maxActiveRendersObserved: maxima.activeRenders,
            maxQueueDepthObserved: maxima.queueDepth,
            maxChromiumProcessesObserved: maxima.chromiumProcesses,
            finalActiveRenders: finalSample.activeRenders,
            finalQueueDepth: finalSample.queueDepth,
            finalChromiumProcesses: finalSample.chromiumProcesses,
        },
        outcomes: totals,
        phases: phaseStats,
        timing: {
            steadyObservedDurationSeconds: Number((steadyDurationMs / 1000).toFixed(2)),
            steadyThroughputSuccessfulPdfsPerSecond:
                steadyDurationMs > 0
                    ? Number(((totals.steadySuccesses / steadyDurationMs) * 1000).toFixed(2))
                    : 0,
        },
        memory: {
            baselineAfterWarmup: baseline,
            steadySummary: summarizeMemory(steadyObservations),
            steadySamples: steadyObservations,
        },
        chromiumProcessSamples: steadyObservations.map((sample) => ({
            at: sample.at,
            processes: sample.chromiumProcesses,
            activeRenders: sample.activeRenders,
            queueDepth: sample.queueDepth,
        })),
    };
    await writeReport(report, failures.length === 0 ? 0 : 1);
};

main().catch(async (error) => {
    await writeReport(
        {
            ok: false,
            error: error instanceof Error ? error.message : String(error),
        },
        1,
    );
});
