import type { Express } from "express";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AuditEventModel } from "@shared/audit/audit.model.js";
import { StaffModel } from "@modules/staff-auth/models/staff.model.js";
import { StaffLoginAttemptModel } from "@modules/staff-auth/models/staff-login-attempt.model.js";
import { StaffSessionModel } from "@modules/staff-auth/models/staff-session.model.js";
import { StaffTokenModel } from "@modules/staff-auth/models/staff-token.model.js";
import { staffRepository } from "@modules/staff-auth/repositories/staff.repository.js";
import { user_endpoints } from "@modules/user-auth/user-auth.endpoints.js";
import { UserModel, type UserDoc } from "@modules/user-auth/models/user.model.js";
import { UserRoleModel } from "@modules/user-auth/models/user-role.model.js";
import { UserSessionModel } from "@modules/user-auth/models/user-session.model.js";
import { AgencyProfileModel } from "@modules/profile/models/agency-profile.model.js";
import { ClientProfileModel } from "@modules/profile/models/client-profile.model.js";
import { hashPassword } from "@shared/security/password.service.js";
import { connectIsolatedDb } from "./helpers.js";

/**
 * IDOR and permission tests for **every profile route** (M7-T09).
 *
 * The profile endpoints take no id: the subject always comes from the session. That is a design choice,
 * and this file is what keeps it true — the route list is read from the registry, so a future
 * `GET /profile/{id}` cannot be added without failing here first.
 *
 * What is asserted for each route:
 *   1. it exists in the registry as a session route (so it is covered by this suite at all);
 *   2. no BFF key → refused before any session work;
 *   3. no session → refused;
 *   4. a **staff** token cannot use it (separate audience, separate table);
 *   5. a query, body or path id naming another account does not change whose data is returned.
 */

const bff_secret = "test-user-bff-secret-0123456789-abcdefgh";
const staff_bff_secret = "test-bff-secret-0123456789-abcdefghijkl";
const password = "Profile@123456";
const prefix = "/api/v1/auth";

let app: Express;
let cleanup: () => Promise<void>;
let sequence = 0;

beforeAll(async () => {
    cleanup = await connectIsolatedDb("profile-idor");
    await Promise.all([
        AuditEventModel.init(),
        UserModel.init(),
        UserRoleModel.init(),
        UserSessionModel.init(),
        ClientProfileModel.init(),
        AgencyProfileModel.init(),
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

const bff = () => ({ "x-user-bff-key": bff_secret });

/** Every profile route the registry knows about — the guard that keeps this suite complete. */
const profileEndpoints = user_endpoints.filter((endpoint) => endpoint.path.startsWith("/profile"));
const profileRoutes = profileEndpoints.map(
    (endpoint) => `${endpoint.method.toUpperCase()} ${endpoint.path}`,
);

const seedUser = async (role: "client" | "agency"): Promise<UserDoc> => {
    sequence += 1;
    const user = await UserModel.create({
        email: `idor${sequence}@example.com`,
        name: `Idor ${sequence}`,
        status: "active",
        passwordHash: await hashPassword(password),
        termsVersion: "draft-1",
        termsAcceptedAt: new Date(),
        emailVerifiedAt: new Date(),
    });
    await UserRoleModel.create({ userId: user._id, role });
    return user;
};

const signIn = async (email: string): Promise<string> => {
    const res = await request(app).post(`${prefix}/login`).set(bff()).send({ email, password });
    expect(res.status).toBe(200);
    return res.body.data.token as string;
};

const auth = (token: string) => ({ ...bff(), authorization: `Bearer ${token}` });

/** Each route with a body that would be valid if the caller were allowed to send it. */
const attempts = () =>
    profileEndpoints.flatMap((endpoint) => {
        const path = endpoint.path.replace(/\{(\w+)\}/g, "6b20a7a21b4155e18654207c");
        const method = endpoint.method.toUpperCase();
        return [
            { label: `${method} ${endpoint.path}`, method, path, body: {} as object },
            {
                label: `${method} ${endpoint.path}`,
                method,
                path,
                body: {
                    version: 1,
                    displayName: "Injected Name",
                    agencyName: "Injected Agency",
                    slug: "injected-agency",
                },
            },
        ];
    });

const send = async (
    method: string,
    path: string,
    headers: Record<string, string>,
    body?: object,
) => {
    const target = `${prefix}${path}`;
    if (method === "GET") return request(app).get(target).set(headers);
    if (method === "PATCH") return request(app).patch(target).set(headers).send(body);
    if (method === "DELETE") return request(app).delete(target).set(headers);
    return request(app).post(target).set(headers).send(body);
};

describe("profile routes are discovered, not assumed (M7-T09)", () => {
    it("covers every profile route in the registry", () => {
        // If someone adds a profile route, this list changes and the assertions below extend with it.
        // `/profile` is the account profile (`auth` group); the rest is the marketplace profile. Both
        // take their subject from the session, so both belong to this suite.
        expect(profileRoutes.sort()).toEqual([
            "DELETE /profile/agency/members/{memberId}",
            "DELETE /profile/agency/portfolio/{itemId}",
            "DELETE /profile/memberships/invitations/{memberId}",
            "DELETE /profile/verification/documents/{mediaId}",
            "GET /profile",
            "GET /profile/agency",
            "GET /profile/agency/members",
            "GET /profile/agency/portfolio",
            "GET /profile/agency/rates",
            "GET /profile/client",
            "GET /profile/memberships/invitations",
            "GET /profile/verification",
            "GET /profile/verification/application",
            "PATCH /profile",
            "PATCH /profile/agency",
            "PATCH /profile/agency/members/{memberId}",
            "PATCH /profile/agency/portfolio/{itemId}",
            "PATCH /profile/agency/rates",
            "PATCH /profile/client",
            "POST /profile/agency/members",
            "POST /profile/agency/portfolio",
            "POST /profile/media/{purpose}",
            "POST /profile/memberships/invitations/{memberId}/accept",
            "POST /profile/verification/apply",
            "POST /profile/verification/documents",
        ]);
        for (const endpoint of profileEndpoints) {
            expect(endpoint.access.kind, `${endpoint.path} must need a session`).toBe("session");
        }
    });

    it("refuses a missing BFF key before doing any session work", async () => {
        for (const attempt of attempts()) {
            const res = await send(attempt.method, attempt.path, {}, attempt.body);
            expect(
                [401, 403],
                `${attempt.label} answered ${res.status} without a BFF key`,
            ).toContain(res.status);
        }
    });

    it("refuses a missing session", async () => {
        for (const attempt of attempts()) {
            const res = await send(attempt.method, attempt.path, bff(), attempt.body);
            expect(res.status, `${attempt.label} answered ${res.status} without a session`).toBe(
                401,
            );
        }
    });

    it("refuses a staff token: the two audiences never mix", async () => {
        const staff = await staffRepository.create({
            email: "idor.staff@example.com",
            role: "admin",
            status: "active",
            passwordHash: await hashPassword("Admin@123456"),
        });
        const login = await request(app)
            .post("/api/v1/staff/auth/login")
            .set({ "x-staff-bff-key": staff_bff_secret, "x-staff-client-ip": "10.42.0.9" })
            .send({ email: staff.email, password: "Admin@123456" });
        expect(login.status).toBe(200);
        const staffToken = login.body.data.token as string;

        for (const attempt of attempts()) {
            const res = await send(attempt.method, attempt.path, auth(staffToken), attempt.body);
            expect(res.status, `${attempt.label} accepted a staff session`).toBe(401);
        }
    });
});

describe("no id in a URL, query or body can point at another account (M7-T09)", () => {
    it("a client sees only its own profile, whatever id it supplies", async () => {
        const alice = await seedUser("client");
        const bob = await seedUser("client");
        const [aliceToken, bobToken] = [await signIn(alice.email), await signIn(bob.email)];

        await request(app)
            .patch(`${prefix}/profile/client`)
            .set(auth(aliceToken))
            .send({ displayName: "Alice Client", city: "Dhaka", company: "Alice Co" })
            .expect(200);

        // Bob has no profile: any attempt to read Alice's must fail or show his own empty state.
        const attemptsWithAliceId = [
            { path: `/profile/client?userId=${alice._id.toString()}`, method: "GET" },
            { path: `/profile/client?id=${alice._id.toString()}`, method: "GET" },
            { path: `/profile/client/${alice._id.toString()}`, method: "GET" },
        ];
        for (const attempt of attemptsWithAliceId) {
            const res = await send(attempt.method, attempt.path, auth(bobToken));
            expect([404, 400, 401, 403], `${attempt.path} answered ${res.status}`).toContain(
                res.status,
            );
            expect(JSON.stringify(res.body)).not.toContain("Alice Client");
        }

        // Writing with an injected id must not touch Alice's row either.
        await send("PATCH", `/profile/client?userId=${alice._id.toString()}`, auth(bobToken), {
            displayName: "Hijacked",
            version: 1,
        });
        const aliceProfile = await ClientProfileModel.findOne({ userId: alice._id }).exec();
        expect(aliceProfile?.displayName).toBe("Alice Client");
    });

    it("an agency cannot read or write another agency's profile", async () => {
        const first = await seedUser("agency");
        const second = await seedUser("agency");
        const [firstToken, secondToken] = [await signIn(first.email), await signIn(second.email)];

        await request(app)
            .patch(`${prefix}/profile/agency`)
            .set(auth(firstToken))
            .send({ agencyName: "Northstar Labs", summary: "Marketplace specialists." })
            .expect(200);

        const res = await send(
            "GET",
            `/profile/agency?userId=${first._id.toString()}`,
            auth(secondToken),
        );
        expect(res.status).toBe(404);
        expect(JSON.stringify(res.body)).not.toContain("Northstar Labs");

        // The second agency may create its own row, but it never lands on the first one's document.
        await request(app)
            .patch(`${prefix}/profile/agency`)
            .set(auth(secondToken))
            .send({ agencyName: "Blue Ocean Studio" })
            .expect(200);
        const firstProfile = await AgencyProfileModel.findOne({ userId: first._id }).exec();
        expect(firstProfile?.agencyName).toBe("Northstar Labs");
    });

    it("verification never leaks another account's checks", async () => {
        const client = await seedUser("client");
        const agency = await seedUser("agency");
        const [clientToken, agencyToken] = [await signIn(client.email), await signIn(agency.email)];

        await request(app)
            .patch(`${prefix}/profile/agency`)
            .set(auth(agencyToken))
            .send({ agencyName: "Northstar Labs" })
            .expect(200);

        // Both accounts start unverified, and neither sees the other's profile checks.
        for (const [token, otherId] of [
            [clientToken, agency._id.toString()],
            [agencyToken, client._id.toString()],
        ] as const) {
            const res = await request(app)
                .get(`${prefix}/profile/verification?userId=${otherId}`)
                .set(auth(token))
                .expect(200);
            expect(res.body.data.completed).toBe(0);
            expect(res.body.data.total).toBe(7);
        }
    });

    it("keeps the client and agency surfaces apart in both directions", async () => {
        const client = await seedUser("client");
        const agency = await seedUser("agency");
        const [clientToken, agencyToken] = [await signIn(client.email), await signIn(agency.email)];

        await request(app).get(`${prefix}/profile/agency`).set(auth(clientToken)).expect(403);
        await request(app).get(`${prefix}/profile/client`).set(auth(agencyToken)).expect(403);
        await request(app)
            .patch(`${prefix}/profile/agency`)
            .set(auth(clientToken))
            .send({ agencyName: "Client Pretending To Be Agency" })
            .expect(403);
        await request(app)
            .patch(`${prefix}/profile/client`)
            .set(auth(agencyToken))
            .send({ displayName: "Agency Pretending To Be Client" })
            .expect(403);
    });

    it("a suspended account cannot use its old session on any profile route", async () => {
        const client = await seedUser("client");
        const token = await signIn(client.email);

        await ClientProfileModel.create({
            userId: client._id,
            version: 1,
            displayName: "Suspended Client",
        });
        // AUTH-12: status is re-checked on every request, so suspension ends access without a restart.
        await UserModel.updateOne({ _id: client._id }, { $set: { status: "suspended" } }).exec();

        for (const attempt of attempts()) {
            const res = await send(attempt.method, attempt.path, auth(token), attempt.body);
            expect(
                [401, 403],
                `${attempt.label} answered ${res.status} for a suspended account`,
            ).toContain(res.status);
            expect(JSON.stringify(res.body)).not.toContain("Suspended Client");
        }
    });
});
