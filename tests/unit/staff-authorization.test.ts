import express from "express";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { ErrorMiddleware } from "@middleware/error.middleware.js";
import { requirePermission } from "@modules/staff-auth/middleware/staff-authenticate.middleware.js";
import { loginDelayMs } from "@modules/staff-auth/services/login-throttle.service.js";
import type {
    StaffPermission,
    StaffRole,
} from "@modules/staff-auth/constants/staff-auth.constants.js";
import { role_permissions } from "@modules/staff-auth/constants/staff-auth.constants.js";
import type { AuthenticatedStaff } from "@modules/staff-auth/types/staff-auth.types.js";

const appFor = (role: StaffRole | null, ...required: StaffPermission[]) => {
    const app = express();
    app.use((req, _res, next) => {
        if (role) {
            req.staff = {
                id: "s1",
                email: "a@b.co",
                role,
                permissions: role_permissions[role],
            } as AuthenticatedStaff;
        }
        next();
    });
    app.get("/guarded", requirePermission(...required), (_req, res) => res.json({ ok: true }));
    app.use(ErrorMiddleware.handle());
    return app;
};

describe("requirePermission", () => {
    it("allows a role holding the permission", async () => {
        expect((await request(appFor("admin", "payouts")).get("/guarded")).status).toBe(200);
    });

    it("denies a role without it with 403", async () => {
        const res = await request(appFor("finance", "payouts")).get("/guarded");
        expect(res.status).toBe(403);
        expect(res.body.error.code).toBe("FORBIDDEN");
    });

    it("requires every listed permission", async () => {
        expect((await request(appFor("analyst", "review", "approve")).get("/guarded")).status).toBe(
            403,
        );
        expect((await request(appFor("analyst", "review", "vet")).get("/guarded")).status).toBe(
            200,
        );
    });

    it("denies when nothing is required, and when nobody is signed in", async () => {
        expect((await request(appFor("admin")).get("/guarded")).status).toBe(403);
        expect((await request(appFor(null, "review")).get("/guarded")).status).toBe(401);
    });
});

describe("loginDelayMs", () => {
    it("is free for the first two failures", () => {
        expect([0, 1, 2].map(loginDelayMs)).toEqual([0, 0, 0]);
    });

    it("doubles from one second and is capped at thirty", () => {
        expect([3, 4, 5, 6, 7].map(loginDelayMs)).toEqual([1_000, 2_000, 4_000, 8_000, 16_000]);
        expect(loginDelayMs(8)).toBe(30_000);
        expect(loginDelayMs(500)).toBe(30_000);
    });
});
