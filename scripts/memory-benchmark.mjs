// Repeatable memory measurement for a local ScopeWise API server.
//
//   node scripts/memory-benchmark.mjs [--seconds 30] [--warmup 10] [--concurrency 10]
//
// With no `--base-url` (or BENCH_BASE_URL), it starts a throwaway single-node replica set with
// mongodb-memory-server, boots `server.ts` against it with metrics enabled, warms up, then runs the
// workload while sampling `/metrics`. With `--base-url`, it measures an already-running local server
// that exposes `/metrics` (METRICS_ENABLED=true outside production).
//
// Workload paths default to `/health/live,/health/ready,/api/v1/auth/leads/consent`; override with
// `--paths` or `BENCH_PATHS`, and pass request headers with `--headers` or `BENCH_HEADERS` (JSON).
// The script prints a JSON report with request counts and heap, external, array-buffer and RSS samples.
// It does not assert a specific RSS value; memory varies by runtime and operating system.
import { spawn } from "node:child_process";
import net from "node:net";
import { fileURLToPath } from "node:url";
import path from "node:path";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const options = {
    baseUrl: process.env.BENCH_BASE_URL ?? "",
    seconds: Number(process.env.BENCH_SECONDS ?? 30),
    warmup: Number(process.env.BENCH_WARMUP ?? 10),
    concurrency: Number(process.env.BENCH_CONCURRENCY ?? 10),
    intervalMs: Number(process.env.BENCH_INTERVAL_MS ?? 1_000),
    settleMs: Number(process.env.BENCH_SETTLE_MS ?? 500),
    paths: (process.env.BENCH_PATHS ?? "/health/live,/health/ready,/api/v1/auth/leads/consent")
        .split(",")
        .map((entry) => entry.trim())
        .filter(Boolean),
    headers: process.env.BENCH_HEADERS ? JSON.parse(process.env.BENCH_HEADERS) : {},
    output: process.env.BENCH_OUTPUT ?? "",
    entry: process.env.BENCH_ENTRY ?? "server.ts",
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
    if (arg === "--base-url") options.baseUrl = next();
    else if (arg === "--seconds") options.seconds = Number(next());
    else if (arg === "--warmup") options.warmup = Number(next());
    else if (arg === "--concurrency") options.concurrency = Number(next());
    else if (arg === "--interval-ms") options.intervalMs = Number(next());
    else if (arg === "--settle-ms") options.settleMs = Number(next());
    else if (arg === "--paths")
        options.paths = next()
            .split(",")
            .map((v) => v.trim())
            .filter(Boolean);
    else if (arg === "--headers") options.headers = JSON.parse(next());
    else if (arg === "--output") options.output = next();
    else if (arg === "--entry") options.entry = next();
    else throw new Error(`Unknown argument: ${arg}`);
}

if (!(options.seconds > 0) || !(options.warmup >= 0) || !(options.concurrency > 0)) {
    throw new Error("seconds must be > 0, warmup >= 0, concurrency > 0");
}
if (options.paths.length === 0) throw new Error("paths must not be empty");
if (
    typeof options.headers !== "object" ||
    options.headers === null ||
    Array.isArray(options.headers)
) {
    throw new Error("headers must be a JSON object");
}
if (options.baseUrl) options.baseUrl = options.baseUrl.replace(/\/+$/, "");

const parseMetrics = (text) => {
    const values = {};
    for (const line of text.split("\n")) {
        if (line.startsWith("#") || line.trim() === "") continue;
        const match = /^([a-zA-Z_:][a-zA-Z0-9_:]*)(?:\{([^}]*)\})?\s+([-+eE0-9.]+)$/.exec(
            line.trim(),
        );
        if (!match) continue;
        const [, name, labels, raw] = match;
        const parsed = Number(raw);
        if (!Number.isFinite(parsed)) continue;
        if (name === "process_memory_usage_bytes") {
            const kind = /kind="([^"]+)"/.exec(labels ?? "")?.[1];
            if (kind) values[`memory_${kind}`] = parsed;
        }
        values[name] = parsed;
    }
    return values;
};

const readMetrics = async (baseUrl) => {
    const response = await fetch(`${baseUrl}/metrics`);
    if (!response.ok) {
        throw new Error(
            `/metrics returned ${response.status}; enable METRICS_ENABLED=true on the measured server`,
        );
    }
    return parseMetrics(await response.text());
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const freePort = () =>
    new Promise((resolve, reject) => {
        const server = net.createServer();
        server.once("error", reject);
        server.listen(0, "127.0.0.1", () => {
            const address = server.address();
            const port = typeof address === "object" && address ? address.port : 0;
            server.close((error) => (error ? reject(error) : resolve(port)));
        });
    });

const waitForServer = async (baseUrl, child, logs, timeoutMs = 60_000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (child && child.exitCode !== null) {
            throw new Error(`server exited early (${child.exitCode})\n${logs()}`);
        }
        try {
            // A spawned server listens just before it marks startup complete; wait for readiness so warm-up
            // does not measure the tiny startup window.
            const response = await fetch(`${baseUrl}${child ? "/health/ready" : "/health/live"}`);
            await response.arrayBuffer();
            if (response.ok) return;
        } catch {
            // not listening yet
        }
        await sleep(100);
    }
    throw new Error(`server did not become live within ${timeoutMs} ms\n${logs()}`);
};

const runPhase = async (baseUrl, phase, durationSeconds) => {
    const deadline = Date.now() + durationSeconds * 1_000;
    const counts = { ok: 0, failed: 0, statuses: {} };
    let requestIndex = 0;
    let failureSamples = [];

    const worker = async () => {
        while (Date.now() < deadline) {
            const target = options.paths[requestIndex % options.paths.length];
            requestIndex += 1;
            try {
                const response = await fetch(`${baseUrl}${target}`, { headers: options.headers });
                await response.arrayBuffer();
                counts.statuses[response.status] = (counts.statuses[response.status] ?? 0) + 1;
                if (response.ok || response.status === 404) counts.ok += 1;
                else counts.failed += 1;
            } catch (error) {
                counts.failed += 1;
                if (failureSamples.length < 3) failureSamples.push(String(error));
            }
        }
    };
    const startedAt = Date.now();
    await Promise.all(Array.from({ length: options.concurrency }, () => worker()));
    return {
        phase,
        durationSeconds: Number(((Date.now() - startedAt) / 1000).toFixed(2)),
        requests: counts.ok + counts.failed,
        ok: counts.ok,
        failed: counts.failed,
        statuses: counts.statuses,
        ...(failureSamples.length > 0 && { failureSamples }),
    };
};

const sample = (phase, metrics) => ({
    phase,
    at: new Date().toISOString(),
    heapUsedBytes: metrics.memory_heap_used ?? metrics.nodejs_nodejs_heap_size_used_bytes ?? null,
    heapTotalBytes:
        metrics.memory_heap_total ?? metrics.nodejs_nodejs_heap_size_total_bytes ?? null,
    externalBytes: metrics.memory_external ?? metrics.nodejs_nodejs_external_memory_bytes ?? null,
    arrayBuffersBytes: metrics.memory_array_buffers ?? null,
    rssBytes: metrics.memory_rss ?? metrics.nodejs_process_resident_memory_bytes ?? null,
});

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

const summarize = (samples) => {
    const keys = [
        "heapUsedBytes",
        "heapTotalBytes",
        "externalBytes",
        "arrayBuffersBytes",
        "rssBytes",
    ];
    return Object.fromEntries(
        keys.map((key) => {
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
};

let replSet;
let child;
let childLogs = "";
try {
    if (!options.baseUrl) {
        const { MongoMemoryReplSet } = await import("mongodb-memory-server");
        replSet = await MongoMemoryReplSet.create({
            binary: { version: process.env.MONGOMS_VERSION ?? "8.2.6" },
            replSet: { count: 1, storageEngine: "wiredTiger", ip: "127.0.0.1" },
        });
        const mongoUri = replSet.getUri("scopewise_memory_benchmark");
        const port = await freePort();
        options.baseUrl = `http://127.0.0.1:${port}`;
        const env = {
            ...process.env,
            NODE_ENV: "test",
            HOST: "127.0.0.1",
            PORT: String(port),
            MONGODB_URI: mongoUri,
            LOG_LEVEL: process.env.BENCH_LOG_LEVEL ?? "error",
            METRICS_ENABLED: "true",
            RATE_LIMIT_STORE: "memory",
            RATE_LIMIT_MAX: "1000000",
            REQUEST_TIMEOUT_MS: "15s",
            INDEX_CHECK_ON_START: "false",
            STAFF_BFF_SECRET: "memory-benchmark-staff-bff-secret-0000",
            USER_BFF_SECRET: "memory-benchmark-user-bff-secret-00000",
            GOOGLE_CLIENT_ID: "memory-benchmark.apps.googleusercontent.com",
        };
        options.headers = {
            "x-user-bff-key": env.USER_BFF_SECRET,
            "x-user-client-ip": "127.0.0.1",
            "x-user-user-agent": "scope-wise-memory-benchmark",
            ...options.headers,
        };
        const entryArgs = options.entry.endsWith(".ts")
            ? ["--import", "tsx", options.entry]
            : [options.entry];
        child = spawn(process.execPath, entryArgs, {
            cwd: root,
            env,
            stdio: ["ignore", "pipe", "pipe"],
        });
        const capture = (chunk) => {
            childLogs = `${childLogs}${chunk.toString()}`.slice(-16_000);
        };
        child.stdout.on("data", capture);
        child.stderr.on("data", capture);
    } else if (!/^https?:\/\//.test(options.baseUrl)) {
        throw new Error("base URL must start with http:// or https://");
    }

    await waitForServer(options.baseUrl, child, () => childLogs);
    const initial = sample("initial", await readMetrics(options.baseUrl));

    const warmup = await runPhase(options.baseUrl, "warmup", options.warmup);
    const baseline = sample("baseline", await readMetrics(options.baseUrl));

    const steadySamples = [baseline];
    const steadyStartedAt = Date.now();
    const steadyDeadline = steadyStartedAt + options.seconds * 1_000;
    const steadyPromise = runPhase(options.baseUrl, "steady", options.seconds);
    while (Date.now() < steadyDeadline) {
        await sleep(Math.min(options.intervalMs, Math.max(0, steadyDeadline - Date.now())));
        steadySamples.push(sample("steady", await readMetrics(options.baseUrl)));
    }
    const steady = await steadyPromise;
    await sleep(options.settleMs);
    steadySamples.push(sample("settled", await readMetrics(options.baseUrl)));

    const report = {
        measuredAt: new Date().toISOString(),
        node: process.version,
        target: options.baseUrl,
        methodology: {
            mode: child
                ? `spawned server (${options.entry}) with throwaway MongoDB replica set`
                : "external server",
            entry: options.entry,
            warmupSeconds: options.warmup,
            steadySeconds: options.seconds,
            concurrency: options.concurrency,
            intervalMs: options.intervalMs,
            paths: options.paths,
            note: "Each sample is /metrics process_memory_usage_bytes by kind (heap_used, heap_total, external, array_buffers, rss).",
        },
        requests: {
            warmup,
            steady,
            total: warmup.requests + steady.requests,
        },
        ...(warmup.failed + steady.failed > 0 && {
            serverLogTail: childLogs.slice(-4000),
        }),
        memory: {
            initial,
            baseline,
            steadySamples,
            steadySummary: summarize(steadySamples),
            settled: steadySamples[steadySamples.length - 1],
            netFromBaseline: {
                heapUsedBytes:
                    (steadySamples[steadySamples.length - 1].heapUsedBytes ?? 0) -
                    (baseline.heapUsedBytes ?? 0),
                externalBytes:
                    (steadySamples[steadySamples.length - 1].externalBytes ?? 0) -
                    (baseline.externalBytes ?? 0),
                arrayBuffersBytes:
                    (steadySamples[steadySamples.length - 1].arrayBuffersBytes ?? 0) -
                    (baseline.arrayBuffersBytes ?? 0),
                rssBytes:
                    (steadySamples[steadySamples.length - 1].rssBytes ?? 0) -
                    (baseline.rssBytes ?? 0),
            },
        },
    };
    const text = JSON.stringify(report, null, 2);
    if (options.output) {
        const { writeFile } = await import("node:fs/promises");
        await writeFile(options.output, `${text}\n`);
    }
    console.log(text);
    process.exitCode = steady.failed > 0 ? 1 : 0;
} finally {
    if (child && child.exitCode === null) {
        child.kill("SIGTERM");
        const exited = new Promise((resolve) => child.once("exit", resolve));
        await Promise.race([exited, sleep(10_000)]);
        if (child.exitCode === null) child.kill("SIGKILL");
    }
    await replSet?.stop({ doCleanup: true, force: true });
}
