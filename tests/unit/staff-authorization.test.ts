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
import {
    role_permissions,
    staff_permissions,
    staff_roles,
} from "@modules/staff-auth/constants/staff-auth.constants.js";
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

    it("distinguishes unauthenticated (401) from unauthorized (403) in the envelope", async () => {
        const unauthenticated = await request(appFor(null, "review")).get("/guarded");
        expect(unauthenticated.status).toBe(401);
        expect(unauthenticated.body.error.code).toBe("UNAUTHORIZED");

        const unauthorized = await request(appFor("support", "review")).get("/guarded");
        expect(unauthorized.status).toBe(403);
        expect(unauthorized.body.error.code).toBe("FORBIDDEN");
        // Forbidden responses must not leak which permission was required.
        expect(JSON.stringify(unauthorized.body)).not.toContain("review");
    });

    it("rejects unknown permission identifiers at compile time", () => {
        // The guard's parameter is typed `StaffPermission`; a typo'd or
        // invented permission must not compile. This line must stay an error:
        // @ts-expect-error unknown permission is not a StaffPermission
        const guard = requirePermission("invented_permission");
        expect(typeof guard).toBe("function");
    });
});

describe("SA-16 role-to-permission matrix (approved)", () => {
    it("matches the approved cells exactly", () => {
        expect(role_permissions.admin).toEqual([...staff_permissions]);
        expect(role_permissions.analyst).toEqual(["review", "vet", "library"]);
        expect(role_permissions.finance).toEqual(["revenue"]);
        expect(role_permissions.support).toEqual(["moderate", "crm"]);
    });

    it("holds exclusive permissions only where SA-16 says so", () => {
        const holders = (permission: StaffPermission): StaffRole[] =>
            staff_roles.filter((role) => role_permissions[role].includes(permission));

        expect(holders("approve")).toEqual(["admin"]);
        expect(holders("audit")).toEqual(["admin"]);
        expect(holders("payouts")).toEqual(["admin"]);
        expect(holders("staff")).toEqual(["admin"]);
        expect(holders("settings")).toEqual(["admin"]);
        expect(holders("review")).toEqual(["admin", "analyst"]);
        expect(holders("revenue")).toEqual(["admin", "finance"]);
    });

    it("contains no duplicates or unknown permissions", () => {
        for (const role of staff_roles) {
            const granted = role_permissions[role];
            expect(new Set(granted).size).toBe(granted.length);
            for (const permission of granted) {
                expect(staff_permissions).toContain(permission);
            }
        }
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
