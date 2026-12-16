// A small read-only load test: `node scripts/load-test.mjs [baseUrl] [seconds] [concurrency]`.
// It hits public, unauthenticated endpoints only, so it is safe against any environment, and it prints
// throughput and latency percentiles. Rate limiting (429) is counted separately from real failures.
const base = process.argv[2] ?? "http://127.0.0.1:5013";
const seconds = Number(process.argv[3] ?? 20);
const workers = Number(process.argv[4] ?? 10);
const paths = ["/health", "/health/ready"];
const latencies = [];
const counts = { ok: 0, limited: 0, failed: 0 };
const stopAt = Date.now() + seconds * 1000;

const worker = async (id) => {
    for (let i = id; Date.now() < stopAt; i++) {
        const started = performance.now();
        try {
            const res = await fetch(base + paths[i % paths.length]);
            await res.arrayBuffer();
            latencies.push(performance.now() - started);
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
            requests: latencies.length,
            rps: Math.round(latencies.length / seconds),
            ...counts,
            p50ms: at(0.5),
            p95ms: at(0.95),
            p99ms: at(0.99),
        },
        null,
        2,
    ),
);
process.exitCode = counts.failed > 0 ? 1 : 0;
