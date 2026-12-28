import type { Express } from "express";
import { Types } from "mongoose";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { StaffLoginAttemptModel } from "@modules/staff-auth/models/staff-login-attempt.model.js";
import { StaffSessionModel } from "@modules/staff-auth/models/staff-session.model.js";
import { StaffTokenModel } from "@modules/staff-auth/models/staff-token.model.js";
import { StaffModel } from "@modules/staff-auth/models/staff.model.js";
import { staffRepository } from "@modules/staff-auth/repositories/staff.repository.js";
import { hashPassword } from "@shared/security/password.service.js";
import { hashToken } from "@shared/security/token.service.js";
import type { StaffRole, StaffStatus } from "@modules/staff-auth/constants/staff-auth.constants.js";
import { connectIsolatedDb } from "./helpers.js";

const secret = "test-bff-secret-0123456789-abcdefghijkl";
const password = "Admin@123456";
const api = "/api/v1/staff";

let app: Express;
let cleanup: () => Promise<void>;
let ipCounter = 0;

beforeAll(async () => {
    cleanup = await connectIsolatedDb("staffmgmt");
    await Promise.all([
        StaffModel.init(),
        StaffSessionModel.init(),
        StaffTokenModel.init(),
        StaffLoginAttemptModel.init(),
    ]);
    const { AppFactory } = await import("@app");
    app = AppFactory.create({ rateLimit: false });
});

afterAll(async () => {
    await cleanup();
});

const bff = () => ({
    "x-staff-bff-key": secret,
    "x-staff-client-ip": `10.2.${Math.floor(++ipCounter / 250)}.${(ipCounter % 250) + 1}`,
});

const seed = async (
    email: string,
    overrides: { role?: StaffRole; status?: StaffStatus; password?: boolean } = {},
) =>
    staffRepository.create({
        email,
        name: email.split("@")[0] ?? email,
        role: overrides.role ?? "admin",
        status: overrides.status ?? "active",
        ...(overrides.password !== false && { passwordHash: await hashPassword(password) }),
    });

const signIn = async (email: string): Promise<string> => {
    const res = await request(app).post(`${api}/auth/login`).set(bff()).send({ email, password });
    expect(res.status).toBe(200);
    return res.body.data.token as string;
};

const call = (
    method: "get" | "post" | "patch" | "delete",
    path: string,
    token: string,
    body?: object,
) =>
    request(app)
        [method](`${api}${path}`)
        .set({ ...bff(), authorization: `Bearer ${token}` })
        .send(body);

const alive = async (token: string): Promise<boolean> =>
    (await call("get", "/auth/me", token)).status === 200;

describe("authorization", () => {
    it("requires the staff permission for every management route", async () => {
        const target = await seed("authz.target@example.com", { role: "support" });
        await seed("authz.analyst@example.com", { role: "analyst" });
        const analyst = await signIn("authz.analyst@example.com");
        const id = target._id.toString();

        const responses = await Promise.all([
            call("get", "/members", analyst),
            call("patch", `/members/${id}/role`, analyst, { role: "admin" }),
            call("post", `/members/${id}/suspend`, analyst),
            call("post", `/members/${id}/reactivate`, analyst),
            call("get", "/sessions", analyst),
            call("delete", `/sessions/${new Types.ObjectId().toString()}`, analyst),
        ]);

        expect(responses.map((r) => r.status)).toEqual([403, 403, 403, 403, 403, 403]);
        expect((await request(app).get(`${api}/members`).set(bff())).status).toBe(401);
        expect((await staffRepository.findById(target._id))?.role).toBe("support");
    });
});

describe("GET /permissions", () => {
    it("returns the fixed role matrix as read-only", async () => {
        await seed("matrix.admin@example.com");
        const admin = await signIn("matrix.admin@example.com");

        const res = await call("get", "/permissions", admin);

        expect(res.status).toBe(200);
        expect(res.body.data.editable).toBe(false);
        expect(res.body.data.roles).toEqual(["admin", "analyst", "finance", "support"]);
        expect(res.body.data.matrix.finance).toEqual(["revenue"]);
        expect(res.body.data.matrix.admin).toContain("payouts");
        expect(res.body.data.matrix.support).not.toContain("payouts");
    });
});

describe("GET /members", () => {
    it("lists staff with status, role and last activity but no secrets", async () => {
        await seed("list.admin@example.com");
        await seed("list.invited@example.com", {
            role: "finance",
            status: "invited",
            password: false,
        });
        const admin = await signIn("list.admin@example.com");

        const res = await call("get", "/members", admin);

        expect(res.status).toBe(200);
        const rows = res.body.data as {
            email: string;
            status: string;
            lastActiveAt: string | null;
        }[];
        const me = rows.find((r) => r.email === "list.admin@example.com");
        const invited = rows.find((r) => r.email === "list.invited@example.com");
        expect(me?.lastActiveAt).not.toBeNull();
        expect(invited).toMatchObject({ status: "invited", lastActiveAt: null });
        expect(JSON.stringify(res.body)).not.toMatch(/passwordHash|twoFactorSecret|argon2/);
    });
});

describe("PATCH /members/:id/role", () => {
    it("changes the role and signs the member out everywhere", async () => {
        await seed("role.admin@example.com");
        const target = await seed("role.target@example.com", { role: "support" });
        const admin = await signIn("role.admin@example.com");
        const targetSession = await signIn("role.target@example.com");

        const res = await call("patch", `/members/${target._id.toString()}/role`, admin, {
            role: "analyst",
        });

        expect(res.status).toBe(200);
        expect(res.body.data.role).toBe("analyst");
        expect(await alive(targetSession)).toBe(false);
        expect(await alive(admin)).toBe(true);
    });

    it("blocks changing your own role and invalid roles", async () => {
        const me = await seed("role.self@example.com");
        await seed("role.other.admin@example.com");
        const token = await signIn("role.self@example.com");

        expect(
            (await call("patch", `/members/${me._id.toString()}/role`, token, { role: "support" }))
                .status,
        ).toBe(409);
        expect(
            (await call("patch", `/members/${me._id.toString()}/role`, token, { role: "root" }))
                .status,
        ).toBe(400);
        expect(
            (await call("patch", "/members/not-an-id/role", token, { role: "support" })).status,
        ).toBe(400);
        expect(
            (
                await call("patch", `/members/${new Types.ObjectId().toString()}/role`, token, {
                    role: "support",
                })
            ).status,
        ).toBe(404);
    });

    it("never leaves the platform without an active admin", async () => {
        await StaffModel.deleteMany({});
        const only = await seed("last.admin@example.com");
        await seed("last.analyst@example.com", { role: "analyst" });
        const analystAdmin = await staffRepository.updateById(
            (await staffRepository.findByEmail("last.analyst@example.com"))!._id,
            { $set: { role: "admin" } },
        );
        const token = await signIn("last.analyst@example.com");

        const first = await call("patch", `/members/${only._id.toString()}/role`, token, {
            role: "support",
        });
        expect(first.status).toBe(200);

        const demoteLast = await call(
            "patch",
            `/members/${analystAdmin!._id.toString()}/role`,
            token,
            { role: "support" },
        );
        expect(demoteLast.status).toBe(409);
    });

    it("lets the invited role be corrected before acceptance", async () => {
        await seed("role.inv.admin@example.com");
        const invited = await seed("role.inv@example.com", {
            role: "support",
            status: "invited",
            password: false,
        });
        const admin = await signIn("role.inv.admin@example.com");

        const res = await call("patch", `/members/${invited._id.toString()}/role`, admin, {
            role: "finance",
        });

        expect(res.body.data).toMatchObject({ role: "finance", status: "invited" });
    });
});

describe("suspend and reactivate", () => {
    it("suspends, ends sessions immediately, blocks sign-in and removes pending links", async () => {
        await seed("susp.admin@example.com");
        const target = await seed("susp.target@example.com", { role: "analyst" });
        const admin = await signIn("susp.admin@example.com");
        const session = await signIn("susp.target@example.com");
        await StaffTokenModel.create({
            staffId: target._id,
            purpose: "password_reset",
            tokenHash: hashToken("pending-reset"),
            expiresAt: new Date(Date.now() + 60_000),
        });

        const res = await call("post", `/members/${target._id.toString()}/suspend`, admin);

        expect(res.status).toBe(200);
        expect(res.body.data.status).toBe("suspended");
        expect(await alive(session)).toBe(false);
        const login = await request(app)
            .post(`${api}/auth/login`)
            .set(bff())
            .send({ email: "susp.target@example.com", password });
        expect(login.status).toBe(401);
        expect(await StaffTokenModel.countDocuments({ staffId: target._id })).toBe(0);
        expect(
            (await call("post", `/members/${target._id.toString()}/suspend`, admin)).status,
        ).toBe(409);
    });

    it("blocks suspending yourself or the last active admin", async () => {
        await StaffModel.deleteMany({});
        const me = await seed("susp.self@example.com");
        const token = await signIn("susp.self@example.com");

        expect((await call("post", `/members/${me._id.toString()}/suspend`, token)).status).toBe(
            409,
        );

        const second = await seed("susp.second@example.com");
        const secondToken = await signIn("susp.second@example.com");
        expect(
            (await call("post", `/members/${me._id.toString()}/suspend`, secondToken)).status,
        ).toBe(200);
        expect(
            (await call("post", `/members/${second._id.toString()}/suspend`, secondToken)).status,
        ).toBe(409);
    });

    it("reactivates to active when a password exists, otherwise back to invited", async () => {
        await seed("react.admin@example.com");
        const withPassword = await seed("react.pw@example.com", { status: "suspended" });
        const without = await seed("react.nopw@example.com", {
            status: "suspended",
            password: false,
        });
        const admin = await signIn("react.admin@example.com");

        const a = await call("post", `/members/${withPassword._id.toString()}/reactivate`, admin);
        const b = await call("post", `/members/${without._id.toString()}/reactivate`, admin);

        expect(a.body.data.status).toBe("active");
        expect(b.body.data.status).toBe("invited");
        expect(
            (await call("post", `/members/${withPassword._id.toString()}/reactivate`, admin))
                .status,
        ).toBe(409);
        expect((await staffRepository.findById(withPassword._id))?.suspendedAt).toBeUndefined();
    });
});

describe("sessions", () => {
    it("lists live sessions with owner and current marker, and skips ended ones", async () => {
        await seed("sess.admin@example.com");
        await seed("sess.other@example.com", { role: "support" });
        const admin = await signIn("sess.admin@example.com");
        const other = await signIn("sess.other@example.com");
        const ended = await signIn("sess.other@example.com");
        await call("post", "/auth/logout", ended);

        const res = await call("get", "/sessions", admin);

        const rows = res.body.data as { staffEmail: string; current: boolean }[];
        expect(res.status).toBe(200);
        expect(rows.filter((r) => r.staffEmail === "sess.other@example.com")).toHaveLength(1);
        expect(rows.filter((r) => r.current)).toHaveLength(1);
        expect(rows.find((r) => r.current)?.staffEmail).toBe("sess.admin@example.com");
        expect(await alive(other)).toBe(true);
    });

    it("revokes another session but refuses the current one and unknown ids", async () => {
        await seed("sess2.admin@example.com");
        await seed("sess2.other@example.com", { role: "support" });
        const admin = await signIn("sess2.admin@example.com");
        const other = await signIn("sess2.other@example.com");
        const list = await call("get", "/sessions", admin);
        const rows = list.body.data as { id: string; staffEmail: string; current: boolean }[];
        const otherId = rows.find((r) => r.staffEmail === "sess2.other@example.com")!.id;
        const currentId = rows.find((r) => r.current)!.id;

        expect((await call("delete", `/sessions/${currentId}`, admin)).status).toBe(409);
        expect((await call("delete", `/sessions/${otherId}`, admin)).status).toBe(204);
        expect(await alive(other)).toBe(false);
        expect((await call("delete", `/sessions/${otherId}`, admin)).status).toBe(404);
        expect(
            (await call("delete", `/sessions/${new Types.ObjectId().toString()}`, admin)).status,
        ).toBe(404);
    });
});

describe("PATCH /auth/me/preferences", () => {
    it("lets any signed-in member set each approved idle timeout and returns it on retrieval", async () => {
        await seed("pref.support@example.com", { role: "support" });
        const token = await signIn("pref.support@example.com");

        for (const minutes of [30, 60, 480, 720]) {
            const res = await call("patch", "/auth/me/preferences", token, {
                sessionIdleMinutes: minutes,
            });

            expect(res.status).toBe(200);
            expect(res.body.data.sessionIdleMinutes).toBe(minutes);
            expect((await call("get", "/auth/me", token)).body.data.sessionIdleMinutes).toBe(
                minutes,
            );
        }
    });

    it("rejects values outside the offered options", async () => {
        await seed("pref.bad@example.com");
        const token = await signIn("pref.bad@example.com");

        for (const value of [45, 0, "30", null]) {
            expect(
                (await call("patch", "/auth/me/preferences", token, { sessionIdleMinutes: value }))
                    .status,
            ).toBe(400);
        }
    });
});
