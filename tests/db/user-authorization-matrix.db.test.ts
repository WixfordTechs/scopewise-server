import type { Express } from "express";
import { Types } from "mongoose";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { hashPassword } from "@shared/security/password.service.js";
import { StaffLoginAttemptModel } from "@modules/staff-auth/models/staff-login-attempt.model.js";
import { StaffSessionModel } from "@modules/staff-auth/models/staff-session.model.js";
import { StaffModel } from "@modules/staff-auth/models/staff.model.js";
import { staffRepository } from "@modules/staff-auth/repositories/staff.repository.js";
import { staff_endpoints } from "@modules/staff-auth/staff-auth.endpoints.js";
import { UserLoginAttemptModel } from "@modules/user-auth/models/user-login-attempt.model.js";
import { UserRoleModel } from "@modules/user-auth/models/user-role.model.js";
import { UserSessionModel } from "@modules/user-auth/models/user-session.model.js";
import { UserTokenModel } from "@modules/user-auth/models/user-token.model.js";
import { UserVerificationCodeModel } from "@modules/user-auth/models/user-verification-code.model.js";
import { UserModel } from "@modules/user-auth/models/user.model.js";
import { userRepository } from "@modules/user-auth/repositories/user.repository.js";
import { createUserAuthRouter } from "@modules/user-auth/routes/user-auth.routes.js";
import { userSessionService } from "@modules/user-auth/services/user-session.service.js";
import { user_endpoints, type UserEndpoint } from "@modules/user-auth/user-auth.endpoints.js";
import { connectIsolatedDb } from "./helpers.js";

const userSecret = "test-user-bff-secret-0123456789-abcdefgh";
const staffSecret = "test-bff-secret-0123456789-abcdefghijkl";
const prefix = "/api/v1/auth";
const password = "Strong-Pass-1";

let app: Express;
let cleanup: () => Promise<void>;
let ipCounter = 0;

beforeAll(async () => {
    cleanup = await connectIsolatedDb("usermatrix");
    await Promise.all([
        UserModel.init(),
        UserRoleModel.init(),
        UserSessionModel.init(),
        UserTokenModel.init(),
        UserLoginAttemptModel.init(),
        UserVerificationCodeModel.init(),
        StaffModel.init(),
        StaffSessionModel.init(),
        StaffLoginAttemptModel.init(),
    ]);
    const { AppFactory } = await import("@app");
    app = AppFactory.create({ rateLimit: false });
});

afterAll(async () => {
    await cleanup();
});

const nextIp = (): string => `10.5.${Math.floor(++ipCounter / 250)}.${(ipCounter % 250) + 1}`;
const bff = () => ({ "x-user-bff-key": userSecret, "x-user-client-ip": nextIp() });

const fill = (path: string): string =>
    path.replace(/\{\w+\}/g, () => new Types.ObjectId().toString());

const send = (endpoint: UserEndpoint, headers: Record<string, string>) =>
    request(app)
        [endpoint.method](`${prefix}${fill(endpoint.path)}`)
        .set(headers)
        .send({});

const label = (e: UserEndpoint): string => `${e.method.toUpperCase()} ${e.path}`;
const protectedEndpoints = user_endpoints.filter((e) => e.access.kind === "session");
const publicEndpoints = user_endpoints.filter((e) => e.access.kind === "public");

let counter = 0;
const makeUser = async (
    status: "pending" | "active" | "suspended" = "active",
    role: "client" | "agency" = "client",
) => {
    const user = await userRepository.create({
        email: `matrix${++counter}@example.com`,
        name: "Matrix",
        status,
        passwordHash: await hashPassword(password),
        termsVersion: "draft-1",
        termsAcceptedAt: new Date(),
    });
    await UserRoleModel.create({ userId: user._id, role });
    return user;
};

/**
 * The role an endpoint is scoped to, when it is scoped at all.
 *
 * `/profile/client` and `/profile/agency` are single-role by design (a client has no agency profile), so
 * "a session is enough" would be the wrong assertion for them: a client session on the agency endpoint
 * must be 403. Everything else accepts either customer role.
 */
/**
 * The role each endpoint needs. Vetting writes belong to agencies (X-AUTH-03), so the path rule has to
 * name them too; the read model `/profile/verification` answers for both kinds.
 */
const roleFor = (e: UserEndpoint): "client" | "agency" =>
    e.role ??
    (e.path.includes("/profile/agency") || e.path.includes("/profile/verification/")
        ? "agency"
        : "client");

describe("endpoint inventory", () => {
    it("lists exactly the routes the server mounts", () => {
        const mounted = (
            createUserAuthRouter().stack as {
                route?: { path: string; methods: Record<string, boolean> };
            }[]
        )
            .flatMap((layer) =>
                layer.route
                    ? Object.keys(layer.route.methods).map(
                          (method) => `${method.toUpperCase()} ${layer.route?.path ?? ""}`,
                      )
                    : [],
            )
            .sort();
        const documented = user_endpoints
            .map((e) => `${e.method.toUpperCase()} ${e.path.replace(/\{(\w+)\}/g, ":$1")}`)
            .sort();
        expect(documented).toEqual(mounted);
    });
});

describe("every customer endpoint", () => {
    it.each(user_endpoints.map((e) => [label(e), e] as const))(
        "%s rejects a missing or wrong BFF key",
        async (_name, endpoint) => {
            expect((await send(endpoint, {})).status).toBe(401);
            const wrong = { "x-user-bff-key": "wrong-secret-wrong-secret-wrong-secret" };
            expect((await send(endpoint, wrong)).status).toBe(401);
            expect((await send(endpoint, { "x-staff-bff-key": staffSecret })).status).toBe(401);
        },
    );

    it.each(publicEndpoints.map((e) => [label(e), e] as const))(
        "%s is reachable with only the BFF key",
        async (_name, endpoint) => {
            const res = await send(endpoint, bff());
            expect(res.status).not.toBe(401);
            expect(res.status).not.toBe(403);
        },
    );
});

describe("protected customer endpoints", () => {
    it.each(protectedEndpoints.map((e) => [label(e), e] as const))(
        "%s needs a session",
        async (_name, endpoint) => {
            expect((await send(endpoint, bff())).status).toBe(401);
            expect((await send(endpoint, { ...bff(), authorization: "Bearer nope" })).status).toBe(
                401,
            );
            expect((await send(endpoint, { ...bff(), authorization: "Basic abc" })).status).toBe(
                401,
            );
        },
    );

    it("rejects sessions of pending, suspended and signed-out accounts", async () => {
        const pending = await userSessionService.create(await makeUser("pending"), true);
        const suspendedUser = await makeUser();
        const suspended = await userSessionService.create(suspendedUser, true);
        await userRepository.updateById(suspendedUser._id, { $set: { status: "suspended" } });
        const outUser = await makeUser();
        const out = await userSessionService.create(outUser, true);
        await userSessionService.revoke(out.id, "logout");

        for (const { token } of [pending, suspended, out]) {
            for (const endpoint of protectedEndpoints) {
                const res = await send(endpoint, { ...bff(), authorization: `Bearer ${token}` });
                expect([label(endpoint), res.status]).toEqual([label(endpoint), 401]);
            }
        }
    });

    it("accepts a live customer session on every protected endpoint", async () => {
        for (const endpoint of protectedEndpoints) {
            const user = await makeUser("active", roleFor(endpoint));
            const live = await userSessionService.create(user, true);
            const res = await send(endpoint, { ...bff(), authorization: `Bearer ${live.token}` });
            expect([label(endpoint), [401, 403].includes(res.status)]).toEqual([
                label(endpoint),
                false,
            ]);
        }
    });
});

describe("customers and staff stay apart", () => {
    it("a staff session token is refused by customer endpoints", async () => {
        const staff = await staffRepository.create({
            email: "matrix.staff@example.com",
            role: "admin",
            status: "active",
            passwordHash: await hashPassword("Admin@123456"),
        });
        const login = await request(app)
            .post("/api/v1/staff/auth/login")
            .set({ "x-staff-bff-key": staffSecret, "x-staff-client-ip": nextIp() })
            .send({ email: staff.email, password: "Admin@123456" });
        const token = login.body.data.token as string;

        for (const endpoint of protectedEndpoints) {
            const res = await send(endpoint, { ...bff(), authorization: `Bearer ${token}` });
            expect([label(endpoint), res.status]).toEqual([label(endpoint), 401]);
        }
    });

    it("a customer session token is refused by every protected staff endpoint", async () => {
        const live = await userSessionService.create(await makeUser(), true);
        const staffProtected = staff_endpoints.filter((e) => e.access.kind !== "public");
        for (const endpoint of staffProtected) {
            const res = await request(app)
                [endpoint.method](
                    `/api/v1/staff${endpoint.path.replace(/\{\w+\}/g, new Types.ObjectId().toString())}`,
                )
                .set({
                    "x-staff-bff-key": staffSecret,
                    "x-staff-client-ip": nextIp(),
                    authorization: `Bearer ${live.token}`,
                })
                .send({});
            expect([endpoint.path, res.status]).toEqual([endpoint.path, 401]);
        }
    });

    it("the customer BFF key does not open staff routes", async () => {
        const res = await request(app)
            .post("/api/v1/staff/auth/login")
            .set({ "x-user-bff-key": userSecret })
            .send({});
        expect(res.status).toBe(401);
    });
});
