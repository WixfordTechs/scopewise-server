// A small read-only load test: `node scripts/load-test.mjs [baseUrl] [seconds] [concurrency]`.
// Defaults to the public health endpoints, so it is safe against any environment. Set
// LOAD_PATHS (comma-separated paths) and LOAD_HEADERS (a JSON object) to exercise authenticated
// read lists; every request sends the same headers (a fresh token can be produced by signing in
// first). It prints throughput, latency percentiles and counts; 429 is counted separately from
// real failures.
const base = process.argv[2] ?? "http://127.0.0.1:5013";
const seconds = Number(process.argv[3] ?? 20);
const workers = Number(process.argv[4] ?? 10);
const paths = (process.env.LOAD_PATHS ?? "/health,/health/ready")
    .split(",")
    .map((path) => path.trim())
    .filter(Boolean);
const headers = process.env.LOAD_HEADERS ? JSON.parse(process.env.LOAD_HEADERS) : {};
if (paths.length === 0) throw new Error("LOAD_PATHS has no paths");
if (typeof headers !== "object" || headers === null || Array.isArray(headers)) {
    throw new Error("LOAD_HEADERS must be a JSON object");
}
const latencies = [];
const counts = { ok: 0, limited: 0, failed: 0 };
const statuses = {};
const stopAt = Date.now() + seconds * 1000;

const worker = async (id) => {
    for (let i = id; Date.now() < stopAt; i++) {
        const started = performance.now();
        try {
            const res = await fetch(base + paths[i % paths.length], { headers });
            await res.arrayBuffer();
            latencies.push(performance.now() - started);
            statuses[res.status] = (statuses[res.status] ?? 0) + 1;
            if (res.status === 429) counts.limited++;
            else if (res.ok) counts.ok++;
            else counts.failed++;
        } catch {
            counts.failed++;
        }
    }
};

await Promise.all(Array.from({ length: workers }, (_, id) => worker(id)));
latencies.sort((a, b) => a - b);
const at = (p) =>
    latencies[Math.min(latencies.length - 1, Math.floor(latencies.length * p))]?.toFixed(1);
console.log(
    JSON.stringify(
        {
            base,
            seconds,
            workers,
            paths,
            requests: latencies.length,
            rps: Math.round(latencies.length / seconds),
            ...counts,
            statuses,
            p50ms: at(0.5),
            p95ms: at(0.95),
            p99ms: at(0.99),
        },
        null,
        2,
    ),
);
process.exitCode = counts.failed > 0 ? 1 : 0;
