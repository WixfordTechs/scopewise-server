// Write-path load against the public Quick Estimate lead capture.
//
//   USER_BFF_SECRET=... node scripts/load-test-write.mjs [baseUrl] [requests] [concurrency] [consentVersion]
//
// Each request creates one CRM lead with a unique email and a distinct forwarded client address, so the
// route limiter does not hide throughput (R8-05). Run it only against a local or staging database that
// has the demo consent wording seeded (`pnpm seed:consent-demo`); it is not safe against production data.
// Only 202 responses count as success; a 412 means the consent version is not the published one.
const base = process.argv[2] ?? "http://127.0.0.1:5013";
const total = Number(process.argv[3] ?? 100);
const workers = Number(process.argv[4] ?? 10);
const consentVersion = Number(process.argv[5] ?? 1);
const secret = process.env.USER_BFF_SECRET;
if (!secret) throw new Error("USER_BFF_SECRET is required");

let next = 0;
const latencies = [];
const statuses = {};
const startedAt = performance.now();

const one = async (n) => {
    const started = performance.now();
    const ip = `10.200.${Math.floor(n / 250) % 250}.${(n % 250) + 1}`;
    const response = await fetch(`${base}/api/v1/auth/leads/quick-estimate`, {
        method: "POST",
        headers: {
            "content-type": "application/json",
            "x-user-bff-key": secret,
            "x-user-client-ip": ip,
            "x-user-user-agent": "scope-wise-load-test",
        },
        body: JSON.stringify({
            name: `Load Test ${n}`,
            email: `load-${Date.now()}-${n}@example.com`,
            project: "R8 write-path load",
            consentVersion,
        }),
    });
    await response.arrayBuffer();
    statuses[response.status] = (statuses[response.status] ?? 0) + 1;
    latencies.push(performance.now() - started);
};

const worker = async () => {
    while (next < total) {
        const n = ++next;
        if (n <= total) await one(n);
    }
};

await Promise.all(Array.from({ length: workers }, () => worker()));
latencies.sort((a, b) => a - b);
const at = (p) =>
    latencies[Math.min(latencies.length - 1, Math.floor(latencies.length * p))]?.toFixed(1);
const elapsedSeconds = (performance.now() - startedAt) / 1000;
const ok = statuses[202] ?? 0;
console.log(
    JSON.stringify(
        {
            base,
            requests: latencies.length,
            concurrency: workers,
            elapsedSeconds: Number(elapsedSeconds.toFixed(2)),
            rps: Math.round(latencies.length / elapsedSeconds),
            ok,
            statuses,
            p50ms: at(0.5),
            p95ms: at(0.95),
            p99ms: at(0.99),
        },
        null,
        2,
    ),
);
process.exitCode = ok === latencies.length ? 0 : 1;
