import type { Express } from "express";
import { Types } from "mongoose";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { StaffLoginAttemptModel } from "@modules/staff-auth/models/staff-login-attempt.model.js";
import { StaffSessionModel } from "@modules/staff-auth/models/staff-session.model.js";
import { StaffTokenModel } from "@modules/staff-auth/models/staff-token.model.js";
import { StaffModel } from "@modules/staff-auth/models/staff.model.js";
import { staffRepository } from "@modules/staff-auth/repositories/staff.repository.js";
import { createStaffAuthRouter } from "@modules/staff-auth/routes/staff-auth.routes.js";
import { createStaffManagementRouter } from "@modules/staff-auth/routes/staff-management.routes.js";
import { createOverviewRouter } from "@modules/overview/routes/overview.routes.js";
import { createSettingsRouter } from "@modules/settings/routes/settings.routes.js";
import { createNotificationsRouter } from "@modules/notifications/routes/notifications.routes.js";
import { createSearchRouter } from "@modules/search/routes/search.routes.js";
import { createReviewRouter } from "@modules/review/routes/review.routes.js";
import { createVerificationRouter } from "@modules/verification/routes/verification.routes.js";
import { createLibraryRouter } from "@modules/library/routes/library.routes.js";
import { createRateCardRouter } from "@modules/rates/routes/rate-card.routes.js";
import { createEstimateRouter } from "@modules/estimate/routes/estimate.routes.js";
import { createStaffUserRouter } from "@modules/staff-auth/routes/staff-user.routes.js";
import { hashPassword } from "@shared/security/password.service.js";
import { staff_endpoints, type StaffEndpoint } from "@modules/staff-auth/staff-auth.endpoints.js";
import {
    role_permissions,
    staff_roles,
    type StaffRole,
} from "@modules/staff-auth/constants/staff-auth.constants.js";
import { connectIsolatedDb } from "./helpers.js";

const secret = "test-bff-secret-0123456789-abcdefghijkl";
const password = "Admin@123456";
const prefix = "/api/v1/staff";

let app: Express;
let cleanup: () => Promise<void>;
let ipCounter = 0;

beforeAll(async () => {
    cleanup = await connectIsolatedDb("staffmatrix");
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
    "x-staff-client-ip": `10.4.${Math.floor(++ipCounter / 250)}.${(ipCounter % 250) + 1}`,
});

const seed = async (email: string, role: StaffRole) =>
    staffRepository.create({
        email,
        role,
        status: "active",
        passwordHash: await hashPassword(password),
    });

const signIn = async (email: string): Promise<string> => {
    const res = await request(app)
        .post(`${prefix}/auth/login`)
        .set(bff())
        .send({ email, password });
    expect(res.status).toBe(200);
    return res.body.data.token as string;
};

const fill = (path: string): string =>
    path.replace(/\{\w+\}/g, () => new Types.ObjectId().toString());

const send = (endpoint: StaffEndpoint, headers: Record<string, string>) =>
    request(app)
        [endpoint.method](`${prefix}${fill(endpoint.path)}`)
        .set(headers)
        .send({});

const label = (e: StaffEndpoint): string => `${e.method.toUpperCase()} ${e.path}`;
const protectedEndpoints = staff_endpoints.filter((e) => e.access.kind !== "public");

const isAllowed = (endpoint: StaffEndpoint, role: StaffRole): boolean =>
    endpoint.access.kind === "permission"
        ? role_permissions[role].includes(endpoint.access.permission)
        : true;

describe("endpoint inventory", () => {
    it("lists exactly the routes the server mounts", () => {
        const collect = (router: { stack: unknown[] }, base: string): string[] =>
            (
                router.stack as { route?: { path: string; methods: Record<string, boolean> } }[]
            ).flatMap((layer) =>
                layer.route
                    ? Object.keys(layer.route.methods).map(
                          (method) => `${method.toUpperCase()} ${base}${layer.route?.path ?? ""}`,
                      )
                    : [],
            );
        const mounted = [
            ...collect(createStaffAuthRouter(), "/auth"),
            ...collect(createStaffManagementRouter(), ""),
            ...collect(createOverviewRouter(), ""),
            ...collect(createSettingsRouter(), ""),
            ...collect(createNotificationsRouter(), ""),
            ...collect(createSearchRouter(), ""),
            ...collect(createReviewRouter(), ""),
            ...collect(createVerificationRouter(), ""),
            ...collect(createLibraryRouter(), ""),
            ...collect(createRateCardRouter(), ""),
            ...collect(createEstimateRouter(), ""),
            ...collect(createStaffUserRouter(), "/users"),
        ].sort();
        const documented = staff_endpoints
            .map((e) => `${e.method.toUpperCase()} ${e.path.replace(/\{(\w+)\}/g, ":$1")}`)
            .sort();

        expect(documented).toEqual(mounted);
    });
});

describe("every staff endpoint", () => {
    it.each(staff_endpoints.map((e) => [label(e), e] as const))(
        "%s rejects a request without the BFF key",
        async (_name, endpoint) => {
            const res = await send(endpoint, {});
            expect(res.status).toBe(401);
        },
    );

    it.each(staff_endpoints.map((e) => [label(e), e] as const))(
        "%s rejects a wrong BFF key",
        async (_name, endpoint) => {
            const res = await send(endpoint, {
                "x-staff-bff-key": "wrong-secret-wrong-secret-wrong-secret",
            });
            expect(res.status).toBe(401);
        },
    );
});

describe("protected endpoints without a valid session", () => {
    it.each(protectedEndpoints.map((e) => [label(e), e] as const))(
        "%s needs a session",
        async (_name, endpoint) => {
            expect((await send(endpoint, bff())).status).toBe(401);
            expect(
                (await send(endpoint, { ...bff(), authorization: "Bearer not-a-real-token" }))
                    .status,
            ).toBe(401);
            expect((await send(endpoint, { ...bff(), authorization: "Basic abc" })).status).toBe(
                401,
            );
        },
    );

    it("rejects a suspended member's existing session on every protected endpoint", async () => {
        const member = await seed("matrix.suspended@example.com", "admin");
        const token = await signIn(member.email);
        await staffRepository.updateById(member._id, { $set: { status: "suspended" } });

        for (const endpoint of protectedEndpoints) {
            const res = await send(endpoint, { ...bff(), authorization: `Bearer ${token}` });
            expect([label(endpoint), res.status]).toEqual([label(endpoint), 401]);
        }
    });

    it("rejects a signed-out session on every protected endpoint", async () => {
        const member = await seed("matrix.signedout@example.com", "admin");
        const token = await signIn(member.email);
        const out = await request(app)
            .post(`${prefix}/auth/logout`)
            .set({ ...bff(), authorization: `Bearer ${token}` });
        expect(out.status).toBe(204);

        for (const endpoint of protectedEndpoints) {
            const res = await send(endpoint, { ...bff(), authorization: `Bearer ${token}` });
            expect([label(endpoint), res.status]).toEqual([label(endpoint), 401]);
        }
    });
});

describe("role matrix", () => {
    const members = new Map<StaffRole, string>();

    beforeAll(async () => {
        for (const role of staff_roles) {
            members.set(role, `matrix.${role}@example.com`);
            await seed(`matrix.${role}@example.com`, role);
        }
    });

    for (const role of staff_roles) {
        describe(role, () => {
            it.each(protectedEndpoints.map((e) => [label(e), e] as const))(
                `%s`,
                async (_name, endpoint) => {
                    const token = await signIn(members.get(role) ?? "");
                    const res = await send(endpoint, {
                        ...bff(),
                        authorization: `Bearer ${token}`,
                    });

                    if (isAllowed(endpoint, role)) {
                        expect(res.status).not.toBe(401);
                        expect(res.status).not.toBe(403);
                    } else {
                        expect(res.status).toBe(403);
                    }
                },
            );
        });
    }

    it("grants only admin the staff and audit permissions, and no one else payouts or approve", () => {
        const holders = (permission: string) =>
            staff_roles.filter((role) =>
                (role_permissions[role] as readonly string[]).includes(permission),
            );

        expect(holders("staff")).toEqual(["admin"]);
        expect(holders("audit")).toEqual(["admin"]);
        expect(holders("payouts")).toEqual(["admin"]);
        expect(holders("approve")).toEqual(["admin"]);
    });
});

describe("public endpoints", () => {
    it.each(
        staff_endpoints
            .filter((e) => e.access.kind === "public")
            .map((e) => [label(e), e] as const),
    )("%s is reachable with only the BFF key", async (_name, endpoint) => {
        const res = await send(endpoint, bff());
        expect(res.status).not.toBe(401);
        expect(res.status).not.toBe(403);
    });
});
