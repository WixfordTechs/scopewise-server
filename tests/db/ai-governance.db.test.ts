import type { Express } from "express";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { IdempotencyModel } from "@shared/idempotency/idempotency.model.js";
import { AuditEventModel } from "@shared/audit/audit.model.js";
import { StaffLoginAttemptModel } from "@modules/staff-auth/models/staff-login-attempt.model.js";
import { StaffSessionModel } from "@modules/staff-auth/models/staff-session.model.js";
import { StaffTokenModel } from "@modules/staff-auth/models/staff-token.model.js";
import { StaffModel } from "@modules/staff-auth/models/staff.model.js";
import { staffRepository } from "@modules/staff-auth/repositories/staff.repository.js";
import type { StaffRole } from "@modules/staff-auth/constants/staff-auth.constants.js";
import { hashPassword } from "@shared/security/password.service.js";
import { AiConfigVersionModel } from "@modules/ai/models/ai-config-version.model.js";
import { AiEvaluationModel } from "@modules/ai/models/ai-evaluation.model.js";
import { AiGoldenCaseModel } from "@modules/ai/models/ai-golden-case.model.js";
import { AiSettingsModel } from "@modules/ai/models/ai-settings.model.js";
import { AiStateModel } from "@modules/ai/models/ai-state.model.js";
import { AiUsageModel } from "@modules/ai/models/ai-usage.model.js";
import { AiService } from "@modules/ai/services/ai.service.js";
import type { AiTask } from "@modules/ai/ai.constants.js";
import type { CreateGoldenCaseInput, ProposeAiInput } from "@modules/ai/ai.schemas.js";
import type { AiEvaluator } from "@modules/ai/ai-evaluator.js";
import { bindEvaluator } from "@modules/ai/ai-binding.js";
import type { AiProvider } from "@modules/ai/ai-provider.js";
import { LibraryFeatureModel } from "@modules/library/models/library-feature.model.js";
import { connectIsolatedDb } from "./helpers.js";

/**
 * AI governance (M9-T14; N-AI-02, N-AI-03) against a real MongoDB replica set.
 *
 * Evidence: nothing can go live without a recorded passing run on the current golden set; a config version is
 * never edited; the budget switches AI off; every state change is versioned and audited; an unconfigured
 * provider refuses to evaluate instead of inventing a score.
 */

const bff_secret = "test-bff-secret-0123456789-abcdefghijkl";
const password = "Admin@123456";
const prefix = "/api/v1/staff";

let app: Express;
let cleanup: () => Promise<void>;
let ipCounter = 0;
let sequence = 0;
let keyCounter = 0;

beforeAll(async () => {
    cleanup = await connectIsolatedDb("ai-governance");
    await Promise.all([
        StaffModel.init(),
        StaffSessionModel.init(),
        StaffTokenModel.init(),
        StaffLoginAttemptModel.init(),
        IdempotencyModel.init(),
        AuditEventModel.init(),
        AiConfigVersionModel.init(),
        AiEvaluationModel.init(),
        AiGoldenCaseModel.init(),
        AiSettingsModel.init(),
        AiStateModel.init(),
        AiUsageModel.init(),
    ]);
    const { AppFactory } = await import("@app");
    app = AppFactory.create({ rateLimit: false });
});

afterAll(async () => {
    await cleanup();
});

beforeEach(async () => {
    await Promise.all([
        AiConfigVersionModel.deleteMany({}),
        AiEvaluationModel.deleteMany({}),
        AiGoldenCaseModel.deleteMany({}),
        AiSettingsModel.deleteMany({}),
        AiStateModel.deleteMany({}),
        AiUsageModel.deleteMany({}),
    ]);
});

const bff = () => ({
    "x-staff-bff-key": bff_secret,
    "x-staff-client-ip": `10.7.${Math.floor(++ipCounter / 250)}.${(ipCounter % 250) + 1}`,
});

const tokenFor = async (role: StaffRole): Promise<string> => {
    sequence += 1;
    const staff = await staffRepository.create({
        email: `ai.${role}.${sequence}@example.com`,
        role,
        status: "active",
        passwordHash: await hashPassword(password),
    });
    const res = await request(app)
        .post(`${prefix}/auth/login`)
        .set(bff())
        .send({ email: staff.email, password });
    expect(res.status).toBe(200);
    return res.body.data.token as string;
};

const auth = (token: string, withKey = false) => ({
    ...bff(),
    authorization: `Bearer ${token}`,
    ...(withKey && { "idempotency-key": `ai-key-${++keyCounter}` }),
});

const routing = (model = "model-a"): { task: AiTask; model: string }[] => [
    { task: "brief_analysis", model },
    { task: "question_suggestions", model: "model-small" },
    { task: "scope_srs_writing", model },
    { task: "bangla_briefs", model },
];

const proposal = (overrides: Record<string, unknown> = {}): ProposeAiInput => ({
    version: 0,
    prompt: "p-1",
    primary: "model-a",
    fallback: "model-b",
    routing: routing(),
    ...overrides,
});

const goldenCase = (n: number): CreateGoldenCaseInput => ({
    title: `Clinic booking ${n}`,
    language: "en" as const,
    brief: "A clinic wants patients to book visits online and receive reminders by SMS.",
    expectedFeatures: ["appointment-booking", "sms-reminders"],
});

const snapshot = async (token: string) =>
    (await request(app).get(`${prefix}/ai`).set(auth(token)).expect(200)).body.data;

/** A fake provider: scores are decided by the test, never by a model. */
const evaluatorScoring = (precision: number, recall: number): AiEvaluator => ({
    configured: true,
    evaluate: (_config, cases) =>
        Promise.resolve({
            precision,
            recall,
            results: cases.map((c) => ({ number: c.number, passed: precision >= 85 })),
        }),
});

describe("AI governance: reads and permissions", () => {
    it("starts empty and off: no live config, no budget, nothing seeded", async () => {
        const token = await tokenFor("admin");
        const data = await snapshot(token);

        expect(data).toMatchObject({
            version: 0,
            live: null,
            pending: null,
            evaluatorConfigured: false,
            defaultModel: null,
            gate: { precision: 85, recall: 85 },
            settings: { dailyTokenBudget: 0, isSet: false },
            goldenSet: { active: 0, failing: 0 },
        });
        expect(data.usage.daily).toHaveLength(14);
        expect(data.tasks.map((t: { key: string }) => t.key)).toEqual([
            "brief_analysis",
            "question_suggestions",
            "scope_srs_writing",
            "bangla_briefs",
        ]);
    });

    it("lets analysts (library) in and keeps support and finance out", async () => {
        await request(app)
            .get(`${prefix}/ai`)
            .set(auth(await tokenFor("analyst")))
            .expect(200);
        await request(app)
            .get(`${prefix}/ai`)
            .set(auth(await tokenFor("support")))
            .expect(403);
        await request(app)
            .get(`${prefix}/ai`)
            .set(auth(await tokenFor("finance")))
            .expect(403);
        await request(app)
            .post(`${prefix}/ai/proposals`)
            .set(auth(await tokenFor("support"), true))
            .send(proposal())
            .expect(403);
    });
});

describe("AI governance: limits", () => {
    it("saves limits with a version, audits it, refuses a stale or unchanged save", async () => {
        const token = await tokenFor("admin");

        const saved = await request(app)
            .patch(`${prefix}/ai/settings`)
            .set(auth(token, true))
            .send({ version: 0, dailyTokenBudget: 500_000, perCallTokenCap: 24_000 })
            .expect(200);
        expect(saved.body.data.settings).toMatchObject({
            dailyTokenBudget: 500_000,
            perCallTokenCap: 24_000,
            version: 1,
            isSet: true,
        });

        await request(app)
            .patch(`${prefix}/ai/settings`)
            .set(auth(token, true))
            .send({ version: 0, dailyTokenBudget: 1 })
            .expect(409);
        await request(app)
            .patch(`${prefix}/ai/settings`)
            .set(auth(token, true))
            .send({ version: 1, dailyTokenBudget: 500_000 })
            .expect(412);

        const event = await AuditEventModel.findOne({ event: "ai.settings_updated" })
            .sort({ _id: -1 })
            .lean();
        expect(event?.metadata).toMatchObject({ version: 1, fromVersion: 0 });
    });

    it("turns the budget into an on/off switch and counts usage on the live calendar day", async () => {
        const token = await tokenFor("admin");
        const service = new AiService();
        await service.saveSettings("64b7f0c2a1b2c3d4e5f60718", {
            version: 0,
            dailyTokenBudget: 1000,
            perCallTokenCap: 500,
        });
        await service.recordUsage({
            task: "brief_analysis",
            configVersion: 1,
            promptTokens: 600,
            completionTokens: 300,
            ok: true,
        });
        await service.recordUsage({
            task: "brief_analysis",
            configVersion: 1,
            promptTokens: 50,
            completionTokens: 0,
            ok: false,
        });

        const data = await snapshot(token);
        expect(data.budget).toEqual({ dailyTokenBudget: 1000, usedToday: 950, exhausted: false });
        const brief = data.usage.byTask.find((t: { task: string }) => t.task === "brief_analysis");
        expect(brief).toMatchObject({ calls: 2, failedCalls: 1, avgTokens: 475 });

        await service.recordUsage({
            task: "bangla_briefs",
            configVersion: 1,
            promptTokens: 100,
            completionTokens: 0,
            ok: true,
        });
        expect((await snapshot(token)).budget.exhausted).toBe(true);
        expect(await service.isEnabled()).toBe(false);
    });
});

describe("AI governance: propose, test, make live", () => {
    it("proposes an immutable version, keeps live untouched, and audits it", async () => {
        const token = await tokenFor("analyst");
        const res = await request(app)
            .post(`${prefix}/ai/proposals`)
            .set(auth(token, true))
            .send(proposal())
            .expect(200);

        expect(res.body.data.version).toBe(1);
        expect(res.body.data.live).toBeNull();
        expect(res.body.data.pending.config).toMatchObject({
            version: 1,
            prompt: "p-1",
            primary: "model-a",
        });
        expect(res.body.data.known.models).toContain("model-small");
        const event = await AuditEventModel.findOne({ event: "ai.config_proposed" })
            .sort({ _id: -1 })
            .lean();
        expect(event?.metadata).toMatchObject({ version: 1 });
    });

    it("refuses an incomplete routing table and a fallback equal to the primary", async () => {
        const token = await tokenFor("admin");
        await request(app)
            .post(`${prefix}/ai/proposals`)
            .set(auth(token, true))
            .send(proposal({ routing: routing().slice(0, 3) }))
            .expect(400);
        await request(app)
            .post(`${prefix}/ai/proposals`)
            .set(auth(token, true))
            .send(proposal({ fallback: "model-a" }))
            .expect(400);
    });

    it("refuses a stale state version and a proposal identical to the pending one", async () => {
        const token = await tokenFor("admin");
        await request(app)
            .post(`${prefix}/ai/proposals`)
            .set(auth(token, true))
            .send(proposal())
            .expect(200);

        // The page was read at version 0; the state has moved on.
        await request(app)
            .post(`${prefix}/ai/proposals`)
            .set(auth(token, true))
            .send(proposal({ prompt: "p-2" }))
            .expect(409);
        await request(app)
            .post(`${prefix}/ai/proposals`)
            .set(auth(token, true))
            .send(proposal({ version: 1 }))
            .expect(412);
    });

    it("discards a pending change without ever making it live", async () => {
        const token = await tokenFor("admin");
        await request(app)
            .post(`${prefix}/ai/proposals`)
            .set(auth(token, true))
            .send(proposal())
            .expect(200);
        const res = await request(app)
            .post(`${prefix}/ai/proposals/discard`)
            .set(auth(token, true))
            .send({ version: 1 })
            .expect(200);

        expect(res.body.data.pending).toBeNull();
        expect(res.body.data.live).toBeNull();
        expect(await AiConfigVersionModel.countDocuments()).toBe(1);
        await request(app)
            .post(`${prefix}/ai/proposals/discard`)
            .set(auth(token, true))
            .send({ version: 2 })
            .expect(409);
    });

    it("refuses to evaluate while no provider is configured, and records nothing", async () => {
        const token = await tokenFor("admin");
        await request(app)
            .post(`${prefix}/ai/golden-cases`)
            .set(auth(token, true))
            .send(goldenCase(1))
            .expect(200);
        await request(app)
            .post(`${prefix}/ai/proposals`)
            .set(auth(token, true))
            .send(proposal())
            .expect(200);

        const res = await request(app)
            .post(`${prefix}/ai/proposals/evaluate`)
            .set(auth(token))
            .expect(409);
        expect(res.body.error.message).toMatch(/No AI provider/);
        expect(await AiEvaluationModel.countDocuments()).toBe(0);

        // And make-live has nothing to stand on.
        const live = await request(app)
            .post(`${prefix}/ai/proposals/make-live`)
            .set(auth(token, true))
            .send({ version: 1 })
            .expect(409);
        expect(live.body.error.message).toMatch(/Run the golden set/);
    });

    describe("with a provider that scores", () => {
        const actor = "64b7f0c2a1b2c3d4e5f60718";

        const setup = async (precision: number, recall: number) => {
            const service = new AiService(undefined, evaluatorScoring(precision, recall));
            await service.addGoldenCase(actor, goldenCase(1));
            await service.addGoldenCase(actor, goldenCase(2));
            await service.propose(actor, proposal());
            return service;
        };

        it("goes live after a run at 85% / 85%, and records who and what", async () => {
            const service = await setup(85, 85);
            const run = await service.evaluate(actor, "pending");
            expect(run.pending?.evaluation).toMatchObject({
                precision: 85,
                recall: 85,
                passes: true,
                stale: false,
            });

            const live = await service.makeLive(actor, { version: 1 });
            expect(live.live).toMatchObject({ version: 1, prompt: "p-1" });
            expect(live.pending).toBeNull();
            const event = await AuditEventModel.findOne({ event: "ai.config_live" })
                .sort({ _id: -1 })
                .lean();
            expect(event?.metadata).toMatchObject({
                version: 1,
                previousVersion: 0,
                precision: 85,
                recall: 85,
            });
        });

        it("refuses make-live when either measure is below the gate", async () => {
            const service = await setup(90, 84.9);
            await service.evaluate(actor, "pending");
            await expect(service.makeLive(actor, { version: 1 })).rejects.toThrow(/85%/);
            expect((await service.snapshot()).live).toBeNull();
        });

        it("refuses make-live when the golden set changed after the run", async () => {
            const service = await setup(95, 95);
            await service.evaluate(actor, "pending");
            await service.addGoldenCase(actor, goldenCase(3));

            expect((await service.snapshot()).pending?.evaluation?.stale).toBe(true);
            await expect(service.makeLive(actor, { version: 1 })).rejects.toThrow(
                /golden set changed/,
            );

            await service.evaluate(actor, "pending");
            await expect(service.makeLive(actor, { version: 1 })).resolves.toMatchObject({
                live: { version: 1 },
            });
        });

        it("refuses a second make-live on a stale version and an evaluation with no cases", async () => {
            const service = await setup(95, 95);
            await service.evaluate(actor, "pending");
            await service.makeLive(actor, { version: 1 });
            await expect(service.makeLive(actor, { version: 1 })).rejects.toThrow();

            const empty = new AiService(undefined, evaluatorScoring(95, 95));
            await AiGoldenCaseModel.deleteMany({});
            await empty.propose(actor, proposal({ version: 2, prompt: "p-2" }));
            await expect(empty.evaluate(actor, "pending")).rejects.toThrow("Validation failed");
        });

        it("keeps the first configuration intact when a second one goes live", async () => {
            const service = await setup(95, 95);
            await service.evaluate(actor, "pending");
            await service.makeLive(actor, { version: 1 });
            const first = await AiConfigVersionModel.findOne({ version: 1 }).lean();

            await service.propose(actor, proposal({ version: 2, prompt: "p-2" }));
            await service.evaluate(actor, "pending");
            const second = await service.makeLive(actor, { version: 3 });

            expect(second.live?.version).toBe(2);
            expect(await AiConfigVersionModel.findOne({ version: 1 }).lean()).toEqual(first);
            const event = await AuditEventModel.findOne({
                event: "ai.config_live",
                "metadata.version": 2,
            })
                .sort({ _id: -1 })
                .lean();
            expect(event?.metadata).toMatchObject({ previousVersion: 1 });
        });
    });
});

describe("AI governance: golden set", () => {
    it("adds and archives staff-written cases, and never lists the brief", async () => {
        const token = await tokenFor("analyst");
        const added = await request(app)
            .post(`${prefix}/ai/golden-cases`)
            .set(auth(token, true))
            .send(goldenCase(1))
            .expect(200);

        expect(added.body.data.items).toHaveLength(1);
        expect(added.body.data.items[0]).toMatchObject({
            key: "GB-001",
            language: "en" as const,
            features: 2,
            last: null,
        });
        expect(JSON.stringify(added.body.data)).not.toMatch(/book visits online/);

        const id = added.body.data.items[0].id as string;
        const archivedBefore = await AuditEventModel.countDocuments({
            event: "ai.golden_case_archived",
        });
        await request(app)
            .delete(`${prefix}/ai/golden-cases/${id}`)
            .set(auth(token, true))
            .expect(200);
        await request(app)
            .delete(`${prefix}/ai/golden-cases/${id}`)
            .set(auth(token, true))
            .expect(200);
        await request(app)
            .delete(`${prefix}/ai/golden-cases/not-an-id`)
            .set(auth(token, true))
            .expect(400);

        const list = await request(app)
            .get(`${prefix}/ai/golden-cases`)
            .set(auth(token))
            .expect(200);
        expect(list.body.data.items).toHaveLength(0);
        // Archived, not deleted: an old run can still be explained.
        expect(await AiGoldenCaseModel.countDocuments()).toBe(1);
        // The second archive was a no-op, so exactly one more event than before.
        expect(await AuditEventModel.countDocuments({ event: "ai.golden_case_archived" })).toBe(
            archivedBefore + 1,
        );
    });

    it("rejects a case with no expected features or a too-short brief", async () => {
        const token = await tokenFor("admin");
        await request(app)
            .post(`${prefix}/ai/golden-cases`)
            .set(auth(token, true))
            .send({ ...goldenCase(1), expectedFeatures: [] })
            .expect(400);
        await request(app)
            .post(`${prefix}/ai/golden-cases`)
            .set(auth(token, true))
            .send({ ...goldenCase(1), brief: "too short" })
            .expect(400);
    });
});

describe("M9-T08 provider path end to end: evaluate, meter usage, go live", () => {
    const actor = "64b7f0c2a1b2c3d4e5f60718";

    it("calls the configured provider adapter, logs tokens, and makes the config live at the gate", async () => {
        await LibraryFeatureModel.deleteMany({}).exec();
        await LibraryFeatureModel.create([
            {
                key: "appointment-booking",
                name: "Appointment booking",
                category: "Operations",
                subcategory: "Scheduling",
                hours: { optimistic: 40, mostLikely: 60, pessimistic: 90 },
                mvp: true,
                aliases: [],
                version: 1,
            },
            {
                key: "sms-reminders",
                name: "SMS reminders",
                category: "Integrations",
                subcategory: "Messaging",
                hours: { optimistic: 12, mostLikely: 18, pessimistic: 30 },
                mvp: true,
                aliases: [],
                version: 1,
            },
        ]);
        const calls: string[] = [];
        const provider: AiProvider = {
            configured: true,
            defaultModel: "model-a",
            chat: (request) => {
                calls.push(request.model);
                // A code fence and an unknown key prove the output is parsed and schema-filtered.
                return Promise.resolve({
                    text: '```json\n{"features":["appointment-booking","sms-reminders","not-in-library"]}\n```',
                    promptTokens: 120,
                    completionTokens: 30,
                });
            },
        };
        const service = new AiService(undefined, bindEvaluator(provider));
        await service.addGoldenCase(actor, goldenCase(1));
        await service.addGoldenCase(actor, goldenCase(2));
        await service.propose(actor, proposal());

        const evaluated = await service.evaluate(actor, "pending");
        expect(evaluated.pending?.evaluation).toMatchObject({
            precision: 100,
            recall: 100,
            passes: true,
        });
        expect(calls).toEqual(["model-a", "model-a"]);
        const usage = await AiUsageModel.find({ task: "brief_analysis" }).lean();
        expect(usage.length).toBeGreaterThanOrEqual(2);
        expect(usage.at(-1)).toMatchObject({
            promptTokens: 120,
            completionTokens: 30,
            ok: true,
            configVersion: 1,
        });

        const live = await service.makeLive(actor, { version: 1 });
        expect(live.live).toMatchObject({ version: 1, prompt: "p-1" });
        expect(live.pending).toBeNull();
    });
});
