import type { Express } from "express";
import { Types } from "mongoose";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AuditEventModel } from "@shared/audit/audit.model.js";
import { auditService } from "@shared/audit/audit.service.js";
import { StaffLoginAttemptModel } from "@modules/staff-auth/models/staff-login-attempt.model.js";
import { StaffSessionModel } from "@modules/staff-auth/models/staff-session.model.js";
import { StaffTokenModel } from "@modules/staff-auth/models/staff-token.model.js";
import { StaffModel } from "@modules/staff-auth/models/staff.model.js";
import { staffRepository } from "@modules/staff-auth/repositories/staff.repository.js";
import { hashPassword } from "@modules/staff-auth/services/password.service.js";
import type { StaffRole } from "@modules/staff-auth/constants/staff-auth.constants.js";
import { connectIsolatedDb } from "./helpers.js";

const secret = "test-bff-secret-0123456789-abcdefghijkl";
const password = "Admin@123456";
const api = "/api/v1/staff";

let app: Express;
let cleanup: () => Promise<void>;
let ipCounter = 0;

beforeAll(async () => {
    cleanup = await connectIsolatedDb("auditread");
    await Promise.all([
        StaffModel.init(),
        StaffSessionModel.init(),
        StaffTokenModel.init(),
        StaffLoginAttemptModel.init(),
        AuditEventModel.init(),
    ]);
    const { AppFactory } = await import("@app");
    app = AppFactory.create({ rateLimit: false });
});

afterAll(async () => {
    await cleanup();
});

const bff = () => ({
    "x-staff-bff-key": secret,
    "x-staff-client-ip": `10.5.${Math.floor(++ipCounter / 250)}.${(ipCounter % 250) + 1}`,
});

const seed = async (email: string, role: StaffRole = "admin") =>
    staffRepository.create({
        email,
        name: email.split("@")[0] ?? email,
        role,
        status: "active",
        passwordHash: await hashPassword(password),
    });

const signIn = async (email: string): Promise<string> => {
    const res = await request(app).post(`${api}/auth/login`).set(bff()).send({ email, password });
    return res.body.data.token as string;
};

const read = (token: string, query = "") =>
    request(app)
        .get(`${api}/audit${query}`)
        .set({ ...bff(), authorization: `Bearer ${token}` });

describe("GET /audit", () => {
    it("is admin only", async () => {
        for (const role of ["analyst", "finance", "support"] as const) {
            await seed(`read.${role}@example.com`, role);
            expect((await read(await signIn(`read.${role}@example.com`))).status).toBe(403);
        }
        expect((await request(app).get(`${api}/audit`).set(bff())).status).toBe(401);
    });

    it("returns newest first with actor and target names resolved", async () => {
        const admin = await seed("read.admin@example.com");
        const target = await seed("read.target@example.com", "support");
        const token = await signIn(admin.email);
        await request(app)
            .patch(`${api}/members/${target._id.toString()}/role`)
            .set({ ...bff(), authorization: `Bearer ${token}` })
            .send({ role: "analyst" });
        await request(app)
            .post(`${api}/auth/login`)
            .set(bff())
            .send({ email: "ghost@example.com", password: "Wrong-Pass-1" });

        const res = await read(token);

        expect(res.status).toBe(200);
        const rows = res.body.data as {
            event: string;
            at: string;
            actor: { id: string | null; name: string | null; email: string | null } | null;
            target: { name: string | null; type: string } | null;
            metadata: Record<string, unknown>;
        }[];
        const times = rows.map((r) => Date.parse(r.at));
        expect(times).toEqual([...times].sort((a, b) => b - a));

        const failed = rows.find((r) => r.event === "staff.login_failed");
        expect(failed?.actor).toEqual({ id: null, name: null, email: "ghost@example.com" });
        const changed = rows.find((r) => r.event === "staff.role_changed");
        expect(changed?.actor).toMatchObject({ name: "read.admin", email: admin.email });
        expect(changed?.target).toMatchObject({ name: "read.target", type: "staff" });
        expect(changed?.metadata).toMatchObject({ fromRole: "support", toRole: "analyst" });
        expect(JSON.stringify(res.body)).not.toMatch(/passwordHash|Admin@123456|Wrong-Pass/);
    });

    it("filters by category, actor and target", async () => {
        const admin = await seed("filter.admin@example.com");
        const other = await seed("filter.other@example.com", "support");
        const token = await signIn(admin.email);
        await signIn(other.email);

        const byActor = (await read(token, `?actorId=${other._id.toString()}`)).body.data as {
            actor: { id: string };
        }[];
        expect(byActor.length).toBeGreaterThan(0);
        expect(byActor.every((r) => r.actor.id === other._id.toString())).toBe(true);

        const byTarget = (await read(token, `?targetId=${admin._id.toString()}`)).body.data as {
            target: { id: string };
        }[];
        expect(byTarget.every((r) => r.target.id === admin._id.toString())).toBe(true);

        expect(((await read(token, "?type=staff")).body.data as unknown[]).length).toBeGreaterThan(
            0,
        );
        expect((await read(token, "?type=billing")).status).toBe(400);
    });

    it("pages with a cursor without gaps or repeats", async () => {
        await AuditEventModel.collection.deleteMany({});
        const admin = await seed("page.admin@example.com");
        const token = await signIn(admin.email);
        for (let i = 0; i < 12; i += 1) {
            await auditService.record({
                event: "staff.logout",
                actorId: admin._id,
                targetId: admin._id,
                targetType: "staff",
            });
        }
        const total = await AuditEventModel.countDocuments();

        const seen: string[] = [];
        let cursor: string | null = null;
        let pages = 0;
        do {
            const res = await read(token, `?limit=5${cursor ? `&cursor=${cursor}` : ""}`);
            expect(res.status).toBe(200);
            seen.push(...(res.body.data as { id: string }[]).map((r) => r.id));
            cursor = (res.body.meta.cursor as string | null) ?? null;
            expect(res.body.meta.hasNext).toBe(cursor !== null);
            pages += 1;
        } while (cursor && pages < 10);

        expect(seen).toHaveLength(total);
        expect(new Set(seen).size).toBe(total);
    });

    it("rejects a bad cursor, bad ids and out-of-range limits", async () => {
        const admin = await seed("bad.admin@example.com");
        const token = await signIn(admin.email);

        expect((await read(token, "?cursor=not-a-cursor")).status).toBe(400);
        expect(
            (await read(token, `?cursor=${Buffer.from("{}").toString("base64url")}`)).status,
        ).toBe(400);
        expect((await read(token, "?actorId=xyz")).status).toBe(400);
        expect((await read(token, "?limit=0")).status).toBe(400);
        expect((await read(token, "?limit=201")).status).toBe(400);
        expect(
            (await read(token, `?targetId=${new Types.ObjectId().toString()}`)).body.data,
        ).toEqual([]);
    });
});
