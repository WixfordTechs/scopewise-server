import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import path from "node:path";
import mongoose from "mongoose";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { connectIsolatedDbWithHandle } from "./helpers.js";

/**
 * The demo marketplace seed: it must create the demo content once, be safe to run again, and refuse to run
 * anywhere it was not explicitly pointed at.
 */
const serverRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

const demoPassword = "demo-seed-password-0123456789";

let cleanup: () => Promise<void>;
let seedUri: string;
let dbName: string;

interface RunResult {
    readonly code: number | null;
    readonly output: string;
}

const runSeed = (env: Record<string, string>): Promise<RunResult> =>
    new Promise((resolve, reject) => {
        const child = spawn(
            process.execPath,
            ["--import", "tsx", "scripts/seed-demo-marketplace.ts"],
            {
                cwd: serverRoot,
                env: {
                    PATH: process.env.PATH ?? "",
                    HOME: process.env.HOME ?? "",
                    NODE_ENV: "test",
                    PORT: "5001",
                    LOG_LEVEL: "fatal",
                    MONGODB_URI: seedUri,
                    STAFF_BFF_SECRET: "demo-seed-staff-bff-secret-0123456789abcdef",
                    USER_BFF_SECRET: "demo-seed-user-bff-secret-0123456789abcdefg",
                    GOOGLE_CLIENT_ID: "test-client.apps.googleusercontent.com",
                    SEED_DEMO_PASSWORD: demoPassword,
                    SEED_DEMO_CONFIRM: "yes",
                    ...env,
                },
                stdio: ["ignore", "pipe", "pipe"],
            },
        );
        let output = "";
        child.stdout?.on("data", (chunk: Buffer) => (output += chunk.toString()));
        child.stderr?.on("data", (chunk: Buffer) => (output += chunk.toString()));
        child.on("error", reject);
        child.on("exit", (code) => resolve({ code, output }));
    });

const counts = async (): Promise<Record<string, number>> => {
    const db = mongoose.connection.db;
    if (!db) throw new Error("not connected");
    const out: Record<string, number> = {};
    for (const name of [
        "users",
        "user_roles",
        "agency_profiles",
        "agency_portfolio_items",
        "agency_rate_cards",
        "verification_applications",
        "marketplace_projects",
        "marketplace_bids",
        "marketplace_nda_acceptances",
        "delivery_agreements",
        "delivery_milestones",
        "delivery_disputes",
        "marketplace_reviews",
    ]) {
        out[name] = await db.collection(name).countDocuments();
    }
    return out;
};

beforeAll(async () => {
    const handle = await connectIsolatedDbWithHandle("demo_seed");
    dbName = handle.dbName;
    const url = new URL(handle.uri);
    url.pathname = `/${dbName}`;
    seedUri = url.toString();
    cleanup = handle.cleanup;
});

afterAll(async () => {
    await cleanup();
});

describe("demo marketplace seed", () => {
    it("creates the demo marketplace content once", async () => {
        const first = await runSeed({});
        expect(first.code, first.output).toBe(0);
        const after = await counts();
        expect(after).toMatchObject({
            agency_profiles: 3,
            agency_portfolio_items: 5,
            agency_rate_cards: 3,
            verification_applications: 3,
            marketplace_projects: 4,
            marketplace_bids: 4,
            marketplace_nda_acceptances: 3,
            delivery_agreements: 1,
            delivery_milestones: 3,
            delivery_disputes: 1,
            marketplace_reviews: 1,
        });
        // One demo client plus the three agencies.
        expect(after.users).toBe(4);
        expect(after.user_roles).toBe(4);
        // The states that need seeded data to be seen: one held project, one expired bid, and the two
        // completion notices the closing flow queues.
        const db = mongoose.connection.db!;
        expect(await db.collection("marketplace_projects").countDocuments({ status: "held" })).toBe(
            1,
        );
        expect(
            await db
                .collection("marketplace_bids")
                .countDocuments({ status: "submitted", validUntil: { $lt: new Date() } }),
        ).toBe(1);
        expect(
            await db.collection("outbox_events").countDocuments({
                "payload.kind": "market.project_completed",
            }),
        ).toBe(2);
    });

    it("is idempotent: a second run creates nothing and changes nothing", async () => {
        const before = await counts();
        const second = await runSeed({});
        expect(second.code, second.output).toBe(0);
        expect(await counts()).toEqual(before);
    });

    it("resets the demo password only when it is asked to", async () => {
        const before = await mongoose.connection
            .db!.collection("users")
            .findOne(
                { email: "demo.client@scopewise.example" },
                { projection: { passwordHash: 1 } },
            );
        const unchanged = await runSeed({});
        expect(unchanged.code, unchanged.output).toBe(0);
        const same = await mongoose.connection
            .db!.collection("users")
            .findOne(
                { email: "demo.client@scopewise.example" },
                { projection: { passwordHash: 1 } },
            );
        expect(same?.passwordHash).toBe(before?.passwordHash);

        const reset = await runSeed({
            SEED_DEMO_PASSWORD: "«FREEPI_SECRET:SECRET_1474»",
            SEED_DEMO_RESET_PASSWORD: "yes",
        });
        expect(reset.code, reset.output).toBe(0);
        const after = await mongoose.connection
            .db!.collection("users")
            .findOne(
                { email: "demo.client@scopewise.example" },
                { projection: { passwordHash: 1 } },
            );
        expect(after?.passwordHash).not.toBe(before?.passwordHash);
        expect(after?.passwordHash).toBeTruthy();
    });

    it("refuses to run in production", async () => {
        const before = await counts();
        const result = await runSeed({ NODE_ENV: "production" });
        // Production is refused either by this script's own guard or, earlier, by the env validation it needs.
        expect(result.code).toBe(1);
        expect(await counts()).toEqual(before);
    });

    it("refuses an unconfirmed non-local database", async () => {
        const result = await runSeed({
            MONGODB_URI: "mongodb://db.example.invalid/scopewise",
            SEED_DEMO_CONFIRM: "",
        });
        expect(result.code).toBe(1);
        expect(result.output).toMatch(/without confirmation/i);
    });

    it("refuses to run without a demo password", async () => {
        const result = await runSeed({ SEED_DEMO_PASSWORD: "" });
        expect(result.code).toBe(1);
        expect(result.output).toMatch(/SEED_DEMO_PASSWORD is required/i);
    });
});

// A unique database name keeps a parallel run from colliding with another file's scratch database.
void randomBytes;
