#!/usr/bin/env node
/* =====================================================================
   Ping a running instance and exit non-zero if it is not ready.

   `pnpm verify` proves the code compiles and the tests pass; it says nothing
   about whether the process that is actually deployed can reach its database.
   This is that check, small enough to run from CI after a deploy or from the
   console while debugging one, and it fails on the first probe that does not
   answer 200 so a broken instance is reported rather than half-probed.

   Usage: node scripts/smoke-health.mjs [baseUrl]
   ===================================================================== */
const base = (process.argv[2] || process.env.SMOKE_BASE_URL || "http://127.0.0.1:3000").replace(
    /\/+$/u,
    "",
);
const probes = ["/health/live", "/health/ready"];
const timeoutMs = 5_000;

let failed = 0;
for (const path of probes) {
    const started = Date.now();
    try {
        const res = await fetch(`${base}${path}`, { signal: AbortSignal.timeout(timeoutMs) });
        const took = Date.now() - started;
        if (res.ok) {
            console.log(`ok   ${path} ${res.status} ${took}ms`);
            continue;
        }
        // A non-200 body usually carries the reason `ready` declined.
        const body = await res.text().catch(() => "");
        console.log(`FAIL ${path} ${res.status} ${took}ms ${body.slice(0, 200)}`);
        failed += 1;
    } catch (error) {
        const took = Date.now() - started;
        console.log(
            `FAIL ${path} ${took}ms ${error instanceof Error ? error.message : String(error)}`,
        );
        failed += 1;
    }
}

if (failed) {
    console.log(`\n${failed} of ${probes.length} probes failed against ${base}`);
    process.exit(1);
}
console.log(`\nall ${probes.length} probes passed against ${base}`);
