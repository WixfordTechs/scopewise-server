import type { Express } from "express";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AuditEventModel } from "@shared/audit/audit.model.js";
import { StaffLoginAttemptModel } from "@modules/staff-auth/models/staff-login-attempt.model.js";
import { StaffModel } from "@modules/staff-auth/models/staff.model.js";
import { StaffSessionModel } from "@modules/staff-auth/models/staff-session.model.js";
import { StaffTokenModel } from "@modules/staff-auth/models/staff-token.model.js";
import { staffRepository } from "@modules/staff-auth/repositories/staff.repository.js";
import type { StaffRole } from "@modules/staff-auth/constants/staff-auth.constants.js";
import { LegalPageModel } from "@modules/settings/models/legal-page.model.js";
import { hashPassword } from "@shared/security/password.service.js";
import { connectIsolatedDb } from "./helpers.js";

/**
 * P9 S-01: legal pages are drafted and published by an admin only, versions are immutable, a draft never reaches the
 * public, and nothing is served until something is published.
 */
const bff_secret = "test-bff-secret-0123456789-abcdefghijkl";
const user_bff = { "x-user-bff-key": "test-user-bff-secret-0123456789-abcdefgh" };
const password = "Staff@123456";
const prefix = "/api/v1/staff";
const body = (n: number) => `Placeholder legal wording number ${n}, long enough to be valid.`;

let app: Express;
let cleanup: () => Promise<void>;
let ip = 0;
let seq = 0;

beforeAll(async () => {
    cleanup = await connectIsolatedDb("legal");
    await Promise.all([
        AuditEventModel.init(),
        StaffModel.init(),
        StaffSessionModel.init(),
        StaffTokenModel.init(),
        StaffLoginAttemptModel.init(),
        LegalPageModel.init(),
    ]);
    const { AppFactory } = await import("@app");
    app = AppFactory.create({ rateLimit: false });
});
afterAll(async () => {
    await cleanup();
});

const bff = () => ({
    "x-staff-bff-key": bff_secret,
    "x-staff-client-ip": `10.8.${Math.floor(++ip / 250)}.${(ip % 250) + 1}`,
});
const token = async (role: StaffRole): Promise<string> => {
    const email = `legal${++seq}@example.test`;
    await staffRepository.create({
        email,
        role,
        status: "active",
        passwordHash: await hashPassword(password),
    });
    const res = await request(app)
        .post(`${prefix}/auth/login`)
        .set(bff())
        .send({ email, password });
    return res.body.data.token as string;
};
const as = (t: string) => ({
    ...bff(),
    authorization: `Bearer ${t}`,
    "idempotency-key": `6f1b3c4d-3333-4333-8444-${String(++seq).padStart(12, "0")}`,
});
const save = (t: string, page: string, revision: number, n: number) =>
    request(app)
        .patch(`${prefix}/settings/legal/${page}/draft`)
        .set(as(t))
        .send({ revision, en: body(n), bn: body(n) });
const publish = (t: string, page: string, revision: number) =>
    request(app)
        .post(`${prefix}/settings/legal/${page}/publish`)
        .set(as(t))
        .send({ revision, note: "first" });
const pub = (page: string) => request(app).get(`/api/v1/auth/legal/${page}`).set(user_bff);

describe("legal pages (P9 S-01)", () => {
    it("serves nothing until an admin publishes, and a draft is never public", async () => {
        const admin = await token("admin");
        expect((await pub("terms")).status).toBe(404);
        expect((await save(admin, "terms", 0, 1)).status).toBe(200);
        expect((await pub("terms")).status).toBe(404);
        expect((await pub("nonsense")).status).toBe(404);
    });

    it("publishes immutable versions and keeps the earlier text", async () => {
        const admin = await token("admin");
        const first = await save(admin, "privacy", 0, 1);
        const rev = first.body.data.pages.find((p: { page: string }) => p.page === "privacy").draft
            .revision;
        expect((await publish(admin, "privacy", rev)).status).toBe(200);
        expect((await publish(admin, "privacy", rev)).status).toBe(409); // no draft left
        const live = await pub("privacy");
        expect(live.body.data).toMatchObject({ version: 1, en: body(1) });

        const list = await request(app).get(`${prefix}/settings/legal`).set(as(admin));
        const row = list.body.data.pages.find((p: { page: string }) => p.page === "privacy");
        expect(row).toMatchObject({ publishedVersion: 1, draft: null });
        expect((await save(admin, "privacy", row.revision, 2)).status).toBe(200);
        expect((await pub("privacy")).body.data.version).toBe(1); // draft not yet public
        const next = (
            await request(app).get(`${prefix}/settings/legal`).set(as(admin))
        ).body.data.pages.find((p: { page: string }) => p.page === "privacy");
        await publish(admin, "privacy", next.draft.revision);
        expect((await pub("privacy")).body.data).toMatchObject({ version: 2, en: body(2) });
        const stored = await LegalPageModel.findOne({ page: "privacy" });
        expect(stored?.history.map((h) => h.version)).toEqual([1, 2]);
        expect(stored?.history[0]?.en).toBe(body(1));
        expect(
            await AuditEventModel.countDocuments({ event: "settings.legal_published" }),
        ).toBeGreaterThanOrEqual(2);
    });

    it("refuses a stale revision and lets only an admin write", async () => {
        const admin = await token("admin");
        expect((await save(admin, "fees", 0, 1)).status).toBe(200);
        expect((await save(admin, "fees", 0, 2)).status).toBe(409);
        expect((await save(admin, "fees", 7, 2)).status).toBe(409);
        expect((await publish(admin, "fees", 9)).status).toBe(409);
        for (const role of ["analyst", "finance", "support"] as const) {
            const t = await token(role);
            expect((await save(t, "nda", 0, 1)).status).toBe(403);
            expect((await request(app).get(`${prefix}/settings/legal`).set(as(t))).status).toBe(
                403,
            );
        }
        const short = await request(app)
            .patch(`${prefix}/settings/legal/nda/draft`)
            .set(as(admin))
            .send({ revision: 0, en: "short", bn: "short" });
        expect(short.status).toBe(400);
    });
});
