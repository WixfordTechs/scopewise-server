import type { Express } from "express";
import { Types } from "mongoose";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AuditEventModel } from "@shared/audit/audit.model.js";
import { UserModel, type UserDoc } from "@modules/user-auth/models/user.model.js";
import { UserRoleModel } from "@modules/user-auth/models/user-role.model.js";
import { UserSessionModel } from "@modules/user-auth/models/user-session.model.js";
import { AgencyProfileModel } from "@modules/profile/models/agency-profile.model.js";
import { ProjectModel } from "@modules/marketplace/models/project.model.js";
import { DisputeModel } from "@modules/delivery/models/dispute.model.js";
import { ReviewModel } from "@modules/delivery/models/review.model.js";
import { slugify } from "@modules/profile/services/agency-profile.service.js";
import { hashPassword } from "@shared/security/password.service.js";
import { connectIsolatedDb } from "./helpers.js";

/**
 * Agency marketplace profile (M7-T03) against a real MongoDB replica set.
 *
 * Acceptance evidence for N-PROF-01 Q2 (unique public slug), Q3 (`skills` + `yearsActive`),
 * Q4 (taxonomy **keys**, de-duplicated), Q6 (`rateRange`/`references` are staff-only) and X-FIN-04
 * (integer minor units).
 */

const bff_secret = "test-user-bff-secret-0123456789-abcdefgh";
const password = "Agency@123456";
const prefix = "/api/v1/auth";

let app: Express;
let cleanup: () => Promise<void>;
let sequence = 0;

beforeAll(async () => {
    cleanup = await connectIsolatedDb("agency-profile");
    await Promise.all([
        AuditEventModel.init(),
        UserModel.init(),
        UserRoleModel.init(),
        UserSessionModel.init(),
        AgencyProfileModel.init(),
        ProjectModel.init(),
        DisputeModel.init(),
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
        email: `agency-profile${sequence}@example.com`,
        name: `Agency ${sequence}`,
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

describe("agency profile (M7-T03, N-PROF-01)", () => {
    it("creates a profile, derives a public slug and keeps taxonomy keys de-duplicated", async () => {
        const agency = await seedUser("agency");
        const token = await signIn(agency.email);

        expect((await request(app).get(`${prefix}/profile/agency`).set(auth(token))).status).toBe(
            404,
        );

        const created = await request(app)
            .patch(`${prefix}/profile/agency`)
            .set(auth(token))
            .send({
                agencyName: "Northstar Labs",
                city: "Dhaka",
                country: "Bangladesh",
                stack: ["react", "node", "react"],
                domains: ["web_application"],
                skills: ["discovery", "ux_design"],
                minimumProjectMinor: 500_000,
                rateRange: { minMinor: 250_000, maxMinor: 600_000 },
                capacity: { concurrentProjects: 3, availableFrom: "2027-01-15T00:00:00.000Z" },
                teamSize: 12,
                yearsActive: 6,
                summary: "We build marketplace software for South Asian clients.",
            })
            .expect(200);

        expect(created.body.data).toMatchObject({
            slug: "northstar-labs",
            publicUrl: "/agencies/northstar-labs",
            version: 1,
            tier: "listed",
            stack: ["react", "node"],
            teamSize: 12,
            yearsActive: 6,
            minimumProjectMinor: 500_000,
            rateRange: { minMinor: 250_000, maxMinor: 600_000 },
            capacity: { concurrentProjects: 3, availableFrom: "2027-01-15T00:00:00.000Z" },
        });

        // Signature shapes only: no labels are stored, so re-labelling a category never rewrites a row.
        expect(created.body.data.skills).toEqual(["discovery", "ux_design"]);
    });

    it("keeps public addresses unique and suffixes a clash instead of failing the first save", async () => {
        const first = await seedUser("agency");
        const second = await seedUser("agency");
        const [firstToken, secondToken] = [await signIn(first.email), await signIn(second.email)];

        const a = await request(app)
            .patch(`${prefix}/profile/agency`)
            .set(auth(firstToken))
            .send({ agencyName: "Blue Ocean Studio" })
            .expect(200);
        expect(a.body.data.slug).toBe("blue-ocean-studio");

        const b = await request(app)
            .patch(`${prefix}/profile/agency`)
            .set(auth(secondToken))
            .send({ agencyName: "Blue Ocean Studio" })
            .expect(200);
        expect(b.body.data.slug).toBe("blue-ocean-studio-2");

        // Asking for someone else's address explicitly is a conflict, not a silent rename.
        const clash = await request(app)
            .patch(`${prefix}/profile/agency`)
            .set(auth(secondToken))
            .send({ version: 1, slug: "blue-ocean-studio" })
            .expect(409);
        expect(clash.body.error.code).toBe("CONFLICT");
    });

    it("refuses contact details in free text, like a client profile", async () => {
        const agency = await seedUser("agency");
        const token = await signIn(agency.email);

        const res = await request(app)
            .patch(`${prefix}/profile/agency`)
            .set(auth(token))
            .send({
                agencyName: "Northstar Labs",
                summary: "Email hello@northstarlabs.com or call 01711-223344 for a quote.",
            })
            .expect(400);

        expect(res.body.error.code).toBe("VALIDATION_FAILED");
        expect(res.body.error.message).toMatch(/contact details/i);
    });

    it("cannot promote itself: tier and verification are staff-owned fields", async () => {
        const agency = await seedUser("agency");
        const token = await signIn(agency.email);

        await request(app)
            .patch(`${prefix}/profile/agency`)
            .set(auth(token))
            .send({ agencyName: "Northstar Labs" })
            .expect(200);

        const attempt = await request(app)
            .patch(`${prefix}/profile/agency`)
            .set(auth(token))
            .send({ version: 1, tier: "proven" })
            .expect(400);
        expect(attempt.body.error.code).toBe("VALIDATION_FAILED");
    });

    it("requires the version after creation, and rejects a stale one", async () => {
        const agency = await seedUser("agency");
        const token = await signIn(agency.email);

        await request(app)
            .patch(`${prefix}/profile/agency`)
            .set(auth(token))
            .send({ agencyName: "Northstar Labs" })
            .expect(200);

        await request(app)
            .patch(`${prefix}/profile/agency`)
            .set(auth(token))
            .send({ teamSize: 15 })
            .expect(409);

        const ok = await request(app)
            .patch(`${prefix}/profile/agency`)
            .set(auth(token))
            .send({ version: 1, teamSize: 15 })
            .expect(200);
        expect(ok.body.data.version).toBe(2);

        await request(app)
            .patch(`${prefix}/profile/agency`)
            .set(auth(token))
            .send({ version: 1, teamSize: 20 })
            .expect(409);
    });

    it("validates the rate range and the capacity bounds", async () => {
        const agency = await seedUser("agency");
        const token = await signIn(agency.email);

        const inverted = await request(app)
            .patch(`${prefix}/profile/agency`)
            .set(auth(token))
            .send({
                agencyName: "Northstar Labs",
                rateRange: { minMinor: 900_000, maxMinor: 100_000 },
            })
            .expect(400);
        expect(inverted.body.error.code).toBe("VALIDATION_FAILED");

        await request(app)
            .patch(`${prefix}/profile/agency`)
            .set(auth(token))
            .send({ agencyName: "Northstar Labs", capacity: { concurrentProjects: 21 } })
            .expect(400);
    });

    it("is agency-only, and audits the save", async () => {
        const client = await seedUser("client");
        const clientToken = await signIn(client.email);

        await request(app).get(`${prefix}/profile/agency`).set(auth(clientToken)).expect(403);

        const agency = await seedUser("agency");
        const token = await signIn(agency.email);
        await request(app)
            .patch(`${prefix}/profile/agency`)
            .set(auth(token))
            .send({ agencyName: "Northstar Labs", city: "Dhaka" })
            .expect(200);

        const event = await AuditEventModel.findOne({
            event: "user.profile_updated",
            targetId: agency._id.toString(),
        }).exec();
        expect(event?.metadata).toMatchObject({ fields: ["agencyName", "city", "slug"] });
    });

    it("slugifies names into URL-safe addresses", () => {
        expect(slugify("Northstar Labs")).toBe("northstar-labs");
        expect(slugify("  Dhaka   Digital  ")).toBe("dhaka-digital");
        expect(slugify("Studio—Éclair & Co.")).toBe("studio-eclair-co");
    });

    it("counts only closed completed projects for the owner and the public profile", async () => {
        const agency = await seedUser("agency");
        const token = await signIn(agency.email);
        const created = await request(app)
            .patch(`${prefix}/profile/agency`)
            .set(auth(token))
            .send({
                agencyName: "Completed Projects Studio",
                rateRange: { minMinor: 100_000, maxMinor: 200_000 },
            })
            .expect(200);
        const slug = created.body.data.slug as string;

        const project = (over: Record<string, unknown> = {}) =>
            ProjectModel.create({
                clientId: new Types.ObjectId(),
                agencyId: agency._id,
                title: `Project ${++sequence}`,
                budgetMinor: 100_000,
                scope: ["base"],
                postedAt: new Date(),
                ...over,
            });

        // Zero completed projects.
        const zero = await request(app)
            .get(`${prefix}/profile/agency`)
            .set(auth(token))
            .expect(200);
        expect(zero.body.data.completedProjects).toBe(0);

        // One completed project; cancelled, published/incomplete, disputed and other-agency projects are excluded.
        const published = await project({ status: "published" });
        await project({ status: "closed", closedReason: "completed" });
        await project({ status: "closed", closedReason: "cancelled" });
        await project({ status: "published" });
        const disputed = await project({ status: "published" });
        await DisputeModel.create({
            milestoneId: new Types.ObjectId(),
            projectId: disputed._id,
            openedBy: "client",
            openedById: new Types.ObjectId(),
            status: "open",
            title: "Disputed milestone",
            clientStatement: "Work is incomplete.",
            agencyStatement: "Everything was delivered.",
            lockedScope: "base",
            openedAt: new Date(),
        });
        await project({
            status: "closed",
            closedReason: "completed",
            agencyId: new Types.ObjectId(),
        });
        const one = await request(app).get(`${prefix}/profile/agency`).set(auth(token)).expect(200);
        expect(one.body.data.completedProjects).toBe(1);

        // Multiple completed projects.
        await project({ status: "closed", closedReason: "completed" });
        await project({ status: "closed", closedReason: "completed" });
        const published2 = await project({ status: "published" });
        const three = await request(app)
            .get(`${prefix}/profile/agency`)
            .set(auth(token))
            .expect(200);
        expect(three.body.data.completedProjects).toBe(3);

        // Public profile by slug exposes the count and no staff-only fields.
        const pub = await request(app)
            .get(`${prefix}/market/agencies/${slug}`)
            .set(bff())
            .expect(200);
        expect(pub.body.data).toMatchObject({
            slug,
            agencyName: "Completed Projects Studio",
            completedProjects: 3,
            tier: "listed",
        });
        expect(pub.body.data.rateRange).toBeUndefined();
        expect(pub.body.data.verification).toBeUndefined();

        // Only PUBLISHED reviews reach the public profile; a pending one stays off it. The client is
        // never in the payload.
        expect(pub.body.data.reviews).toEqual({ count: 0, average: null, recent: [] });
        const clientId = new Types.ObjectId();
        await ReviewModel.create({
            projectId: published._id,
            clientId,
            agencyId: agency._id,
            stars: 5,
            text: "Careful handover and clear updates.",
            status: "published",
        });
        await ReviewModel.create({
            projectId: published2._id,
            clientId,
            agencyId: agency._id,
            stars: 1,
            text: "Waiting for moderation.",
            status: "pending",
        });
        const rated = await request(app)
            .get(`${prefix}/market/agencies/${slug}`)
            .set(bff())
            .expect(200);
        expect(rated.body.data.reviews.count).toBe(1);
        expect(rated.body.data.reviews.average).toBe(5);
        expect(rated.body.data.reviews.recent).toEqual([
            expect.objectContaining({ stars: 5, text: "Careful handover and clear updates." }),
        ]);
        expect(JSON.stringify(rated.body.data)).not.toContain("Waiting for moderation");
        expect(JSON.stringify(rated.body.data)).not.toContain(clientId.toString());
        await request(app).get(`${prefix}/market/agencies/not-a-real-slug`).set(bff()).expect(404);
        await request(app).get(`${prefix}/market/agencies/${slug}`).expect(401);
    });
});
