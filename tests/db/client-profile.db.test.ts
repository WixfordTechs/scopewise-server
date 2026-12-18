import type { Express } from "express";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AuditEventModel } from "@shared/audit/audit.model.js";
import { UserModel, type UserDoc } from "@modules/user-auth/models/user.model.js";
import { UserRoleModel } from "@modules/user-auth/models/user-role.model.js";
import { UserSessionModel } from "@modules/user-auth/models/user-session.model.js";
import { ClientProfileModel } from "@modules/profile/models/client-profile.model.js";
import { hashPassword } from "@shared/security/password.service.js";
import { connectIsolatedDb } from "./helpers.js";

/**
 * Client marketplace profile (M7-T02) against a real MongoDB replica set.
 *
 * Acceptance evidence for **N-PROF-01** (approved 2026-12-15): `bio` exists, `typicalBudgetBand` is
 * **staff-only — the client can neither write nor read it**, contact details are **refused** rather than
 * masked (Q5 mechanics), and the profile is client-only. The relationship-based exception lives in
 * M7-T06, because it needs an approved bid, which does not exist until M11.
 *
 * The staff-only band is enforced in two directions on purpose: refusing the write by field name keeps
 * the rule visible to whoever tries, and keeping it out of the owner's read stops a screen from showing a
 * number the client cannot change. `completeness` therefore counts only the six client-writable fields.
 */

const bff_secret = "test-user-bff-secret-0123456789-abcdefgh";
const password = "Client@123456";
const prefix = "/api/v1/auth";

let app: Express;
let cleanup: () => Promise<void>;
let sequence = 0;

beforeAll(async () => {
    cleanup = await connectIsolatedDb("client-profile");
    await Promise.all([
        AuditEventModel.init(),
        UserModel.init(),
        UserRoleModel.init(),
        UserSessionModel.init(),
        ClientProfileModel.init(),
    ]);
    const { AppFactory } = await import("@app");
    app = AppFactory.create({ rateLimit: false });
});

afterAll(async () => {
    await cleanup();
});

const bff = () => ({ "x-user-bff-key": bff_secret });

const seedUser = async (role: "client" | "agency"): Promise<UserDoc> => {
    sequence += 1;
    const user = await UserModel.create({
        email: `profile${sequence}@example.com`,
        name: `Profile ${sequence}`,
        status: "active",
        passwordHash: await hashPassword(password),
        termsVersion: "draft-1",
        termsAcceptedAt: new Date(),
        emailVerifiedAt: new Date(),
    });
    await UserRoleModel.create({ userId: user._id, role });
    return user;
};

/** Signs in through the customer auth route, so the session path is the real one. */
const signIn = async (email: string): Promise<string> => {
    const res = await request(app).post(`${prefix}/login`).set(bff()).send({ email, password });
    expect(res.status).toBe(200);
    return res.body.data.token as string;
};

const auth = (token: string) => ({ ...bff(), authorization: `Bearer ${token}` });

describe("client profile (M7-T02, N-PROF-01)", () => {
    it("has no profile before the first save, then creates one and returns it", async () => {
        const user = await seedUser("client");
        const token = await signIn(user.email);

        const before = await request(app).get(`${prefix}/profile/client`).set(auth(token));
        expect(before.status).toBe(404);

        const created = await request(app)
            .patch(`${prefix}/profile/client`)
            .set(auth(token))
            .send({
                displayName: "Nadia Rahman",
                company: "Agro Trading",
                city: "Dhaka",
                country: "Bangladesh",
                bio: "I import farm equipment and want an inventory tool.",
            })
            .expect(200);

        expect(created.body.data).toMatchObject({
            displayName: "Nadia Rahman",
            version: 1,
            city: "Dhaka",
            verification: { status: "not_started", tier: "listed" },
        });
        expect(created.body.data).not.toHaveProperty("typicalBudgetBand");
        // Six client-writable fields exist; five are filled here.
        expect(created.body.data.completeness).toBe(83);

        const read = await request(app)
            .get(`${prefix}/profile/client`)
            .set(auth(token))
            .expect(200);
        expect(read.body.data.company).toBe("Agro Trading");
    });

    it("refuses the staff-only budget band by name, and never lets one be stored (Q1)", async () => {
        const user = await seedUser("client");
        const token = await signIn(user.email);

        const refused = await request(app)
            .patch(`${prefix}/profile/client`)
            .set(auth(token))
            .send({ displayName: "Nadia Rahman", typicalBudgetBand: "2l_5l" });
        expect(refused.status).toBe(400);

        await request(app)
            .patch(`${prefix}/profile/client`)
            .set(auth(token))
            .send({ displayName: "Nadia Rahman", bio: "I buy farm equipment." })
            .expect(200);

        const stored = await ClientProfileModel.findOne({ userId: user._id }).exec();
        expect(stored?.typicalBudgetBand ?? null).toBeNull();
    });

    it("refuses contact details in free text instead of masking them (Q5)", async () => {
        const user = await seedUser("client");
        const token = await signIn(user.email);

        for (const [field, value, kind] of [
            ["bio", "Call me on nadia@agrotrading.com any time.", "email"],
            ["bio", "Ring 01711-223344 after 5pm.", "phone"],
            ["company", "Agro Trading — wa.me/8801711223344", "link"],
            ["displayName", "Nadia (@nadia_rahman)", "handle"],
        ] as const) {
            const res = await request(app)
                .patch(`${prefix}/profile/client`)
                .set(auth(token))
                .send({ displayName: "Nadia Rahman", [field]: value })
                .expect(400);

            expect(res.body.error.code).toBe("VALIDATION_FAILED");
            expect(res.body.error.message).toMatch(/contact details/i);
            expect(JSON.stringify(res.body)).toContain(kind);
            expect(res.body.error.errors?.[0]?.field).toBe(field);
        }

        // Nothing was stored, so the mask-vs-block choice is observable.
        const read = await request(app).get(`${prefix}/profile/client`).set(auth(token));
        expect(read.status).toBe(404);
    });

    it("does not treat ordinary numbers in prose as phone numbers", async () => {
        const user = await seedUser("client");
        const token = await signIn(user.email);

        await request(app)
            .patch(`${prefix}/profile/client`)
            .set(auth(token))
            .send({
                displayName: "Nadia Rahman",
                bio: "Two shifts, 4 machines, 1500 parts a month, 2026 rollout, 33 hours a week.",
            })
            .expect(200);
    });

    it("requires the version once a profile exists, and rejects a stale one", async () => {
        const user = await seedUser("client");
        const token = await signIn(user.email);

        await request(app)
            .patch(`${prefix}/profile/client`)
            .set(auth(token))
            .send({ displayName: "Nadia Rahman" })
            .expect(200);

        const noVersion = await request(app)
            .patch(`${prefix}/profile/client`)
            .set(auth(token))
            .send({ city: "Chattogram" })
            .expect(409);
        expect(noVersion.body.error.code).toBe("VERSION_CONFLICT");

        const ok = await request(app)
            .patch(`${prefix}/profile/client`)
            .set(auth(token))
            .send({ version: 1, city: "Chattogram" })
            .expect(200);
        expect(ok.body.data.version).toBe(2);

        const stale = await request(app)
            .patch(`${prefix}/profile/client`)
            .set(auth(token))
            .send({ version: 1, city: "Sylhet" })
            .expect(409);
        expect(stale.body.error.message).toContain("2");
    });

    it("clears an optional field with null", async () => {
        const user = await seedUser("client");
        const token = await signIn(user.email);

        await request(app)
            .patch(`${prefix}/profile/client`)
            .set(auth(token))
            .send({ displayName: "Nadia Rahman", company: "Agro Trading" })
            .expect(200);

        const cleared = await request(app)
            .patch(`${prefix}/profile/client`)
            .set(auth(token))
            .send({ version: 1, company: null })
            .expect(200);
        expect(cleared.body.data.company).toBeNull();
    });

    it("audits the save through the existing profile event", async () => {
        const user = await seedUser("client");
        const token = await signIn(user.email);

        await request(app)
            .patch(`${prefix}/profile/client`)
            .set(auth(token))
            .send({ displayName: "Nadia Rahman", city: "Dhaka" })
            .expect(200);

        const event = await AuditEventModel.findOne({
            event: "user.profile_updated",
            targetId: user._id.toString(),
        }).exec();
        expect(event?.metadata).toMatchObject({ fields: ["city", "displayName"] });
    });

    it("is client-only: an agency account is refused", async () => {
        const agency = await seedUser("agency");
        const token = await signIn(agency.email);

        const read = await request(app)
            .get(`${prefix}/profile/client`)
            .set(auth(token))
            .expect(403);
        expect(read.body.error.code).toBe("FORBIDDEN");

        await request(app)
            .patch(`${prefix}/profile/client`)
            .set(auth(token))
            .send({ displayName: "Northstar Labs" })
            .expect(403);
    });

    it("isolates two clients from each other", async () => {
        const first = await seedUser("client");
        const second = await seedUser("client");
        const [firstToken, secondToken] = [await signIn(first.email), await signIn(second.email)];

        await request(app)
            .patch(`${prefix}/profile/client`)
            .set(auth(firstToken))
            .send({ displayName: "First Client" })
            .expect(200);

        // The id always comes from the session, so the second client simply has no profile.
        const own = await request(app).get(`${prefix}/profile/client`).set(auth(secondToken));
        expect(own.status).toBe(404);
    });
});

describe("verification read model over HTTP (M7-T07)", () => {
    it("answers for a client with no profile instead of 404", async () => {
        const user = await seedUser("client");
        const token = await signIn(user.email);

        const res = await request(app)
            .get(`${prefix}/profile/verification`)
            .set(auth(token))
            .expect(200);

        expect(res.body.data).toMatchObject({
            status: "not_started",
            tier: "listed",
            completed: 0,
            total: 7,
            nextStep: { key: "identity", label: "Business identity" },
        });
    });

    it("reflects the stored profile checks for an agency", async () => {
        const agency = await seedUser("agency");
        const token = await signIn(agency.email);

        await request(app)
            .patch(`${prefix}/profile/agency`)
            .set(auth(token))
            .send({ agencyName: "Northstar Labs" })
            .expect(200);

        // Staff writes belong to M8; the read model shows the defaults the profile was created with.
        const res = await request(app)
            .get(`${prefix}/profile/verification`)
            .set(auth(token))
            .expect(200);
        expect(res.body.data.checks).toHaveLength(7);
        expect(res.body.data.pending).toHaveLength(7);
        expect(res.body.data.statusLabel).toBe("Not started");
    });
});
