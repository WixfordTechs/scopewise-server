import type { Express } from "express";
import { Types } from "mongoose";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AuditEventModel } from "@shared/audit/audit.model.js";
import { MediaModel } from "@modules/media/models/media.model.js";
import { UserModel, type UserDoc } from "@modules/user-auth/models/user.model.js";
import { UserRoleModel } from "@modules/user-auth/models/user-role.model.js";
import { UserSessionModel } from "@modules/user-auth/models/user-session.model.js";
import { AgencyPortfolioItemModel } from "@modules/profile/models/portfolio-item.model.js";
import { hashPassword } from "@shared/security/password.service.js";
import { connectIsolatedDb } from "./helpers.js";

/**
 * Agency portfolio entries (M7-T05).
 *
 * Acceptance evidence for M7 §4's `portfolio` field: 12 entries per agency and 6 files per entry, files
 * referenced as **media rows the agency owns** (X-FILE-02), free text through the contact filter, and
 * ownership enforced in the query so another agency's item answers 404 rather than 403.
 */

const bff_secret = "test-user-bff-secret-0123456789-abcdefgh";
const password = "Agency@123456";
const prefix = "/api/v1/auth";

let app: Express;
let cleanup: () => Promise<void>;
let sequence = 0;

beforeAll(async () => {
    cleanup = await connectIsolatedDb("agency-portfolio");
    await Promise.all([
        AuditEventModel.init(),
        UserModel.init(),
        UserRoleModel.init(),
        UserSessionModel.init(),
        AgencyPortfolioItemModel.init(),
        MediaModel.init(),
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
        email: `portfolio${sequence}@example.com`,
        name: `Portfolio ${sequence}`,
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

const seedMedia = async (ownerId: Types.ObjectId, status: "active" | "deleting" = "active") => {
    sequence += 1;
    return MediaModel.create({
        publicId: `scopewise/portfolio/${sequence}`,
        url: `https://res.cloudinary.com/demo/image/upload/portfolio-${sequence}.png`,
        scope: "portfolio",
        resourceType: "image",
        format: "png",
        bytes: 12_000,
        width: 800,
        height: 600,
        status,
        ownerId,
    });
};

const entry = (overrides: Record<string, unknown> = {}) => ({
    title: "Marketplace for farm equipment",
    summary: "Two-sided marketplace with bidding and escrow-ready checkout.",
    outcome: "Weekly listings up 3x in the first quarter.",
    domainKeys: ["web_application"],
    skillKeys: ["discovery", "api_integration"],
    ...overrides,
});

describe("agency portfolio (M7-T05)", () => {
    it("adds entries, lists them in display order and returns the stored file url", async () => {
        const agency = await seedUser("agency");
        const token = await signIn(agency.email);
        const media = await seedMedia(agency._id);

        const first = await request(app)
            .post(`${prefix}/profile/agency/portfolio`)
            .set(auth(token))
            .send(
                entry({ position: 0, media: [{ mediaId: media._id.toString(), caption: "Home" }] }),
            )
            .expect(200);

        expect(first.body.data).toMatchObject({
            position: 0,
            title: "Marketplace for farm equipment",
            domainKeys: ["web_application"],
        });
        expect(first.body.data.media[0]).toMatchObject({
            mediaId: media._id.toString(),
            caption: "Home",
            url: media.url,
        });

        await request(app)
            .post(`${prefix}/profile/agency/portfolio`)
            .set(auth(token))
            .send(entry({ title: "Clinic stock app", position: 0 }))
            .expect(200);

        const list = await request(app)
            .get(`${prefix}/profile/agency/portfolio`)
            .set(auth(token))
            .expect(200);
        // Same position: the earlier entry stays first, so ordering is stable.
        expect(list.body.data.items.map((item: { title: string }) => item.title)).toEqual([
            "Marketplace for farm equipment",
            "Clinic stock app",
        ]);
    });

    it("caps the portfolio at 12 entries", async () => {
        const agency = await seedUser("agency");
        const token = await signIn(agency.email);

        for (let index = 0; index < 12; index += 1) {
            await request(app)
                .post(`${prefix}/profile/agency/portfolio`)
                .set(auth(token))
                .send(entry({ title: `Entry ${index}` }))
                .expect(200);
        }

        const full = await request(app)
            .post(`${prefix}/profile/agency/portfolio`)
            .set(auth(token))
            .send(entry({ title: "One too many" }))
            .expect(400);
        expect(JSON.stringify(full.body)).toMatch(/at most 12/);
    });

    it("refuses files the agency does not own, and inactive ones", async () => {
        const agency = await seedUser("agency");
        const other = await seedUser("agency");
        const token = await signIn(agency.email);

        const foreign = await seedMedia(other._id);
        const ownButDeleting = await seedMedia(agency._id, "deleting");

        for (const mediaId of [
            foreign._id.toString(),
            ownButDeleting._id.toString(),
            new Types.ObjectId().toString(),
            "not-an-id",
        ]) {
            const res = await request(app)
                .post(`${prefix}/profile/agency/portfolio`)
                .set(auth(token))
                .send(entry({ media: [{ mediaId }] }))
                .expect(400);
            // One answer for "not yours", "gone" and "malformed": a reference is not an oracle.
            expect(res.body.error.code).toBe("VALIDATION_FAILED");
        }

        const stored = await AgencyPortfolioItemModel.countDocuments({ agencyUserId: agency._id });
        expect(stored).toBe(0);
    });

    it("refuses contact details in a public entry", async () => {
        const agency = await seedUser("agency");
        const token = await signIn(agency.email);
        const media = await seedMedia(agency._id);

        const res = await request(app)
            .post(`${prefix}/profile/agency/portfolio`)
            .set(auth(token))
            .send(
                entry({
                    summary: "Ask for references at hello@northstarlabs.com.",
                    media: [{ mediaId: media._id.toString(), caption: "Call 01711-223344" }],
                }),
            )
            .expect(400);

        expect(res.body.error.code).toBe("VALIDATION_FAILED");
        expect(res.body.error.message).toMatch(/contact details/i);
    });

    it("edits and removes an entry, and answers 404 for another agency's item", async () => {
        const agency = await seedUser("agency");
        const stranger = await seedUser("agency");
        const [token, strangerToken] = [await signIn(agency.email), await signIn(stranger.email)];

        const created = await request(app)
            .post(`${prefix}/profile/agency/portfolio`)
            .set(auth(token))
            .send(entry())
            .expect(200);
        const itemId = created.body.data.id as string;

        const patched = await request(app)
            .patch(`${prefix}/profile/agency/portfolio/${itemId}`)
            .set(auth(token))
            .send({ outcome: "Cut manual entry to zero.", summary: null })
            .expect(200);
        expect(patched.body.data.outcome).toBe("Cut manual entry to zero.");
        expect(patched.body.data.summary).toBeNull();

        // Ownership is in the query, so a foreign id is indistinguishable from a missing one.
        await request(app)
            .patch(`${prefix}/profile/agency/portfolio/${itemId}`)
            .set(auth(strangerToken))
            .send({ title: "Hijacked" })
            .expect(404);
        await request(app)
            .delete(`${prefix}/profile/agency/portfolio/${itemId}`)
            .set(auth(strangerToken))
            .expect(404);

        await request(app)
            .delete(`${prefix}/profile/agency/portfolio/${itemId}`)
            .set(auth(token))
            .expect(204);

        const after = await request(app)
            .get(`${prefix}/profile/agency/portfolio`)
            .set(auth(token))
            .expect(200);
        expect(after.body.data.items).toHaveLength(0);
    });

    it("keeps the audit trail on the approved profile event", async () => {
        const agency = await seedUser("agency");
        const token = await signIn(agency.email);

        const created = await request(app)
            .post(`${prefix}/profile/agency/portfolio`)
            .set(auth(token))
            .send(entry())
            .expect(200);

        const events = await AuditEventModel.find({
            event: "user.profile_updated",
            targetId: agency._id.toString(),
        }).exec();
        const fields = events.flatMap(
            (event) => (event.metadata?.fields as string[] | undefined) ?? [],
        );
        expect(fields).toContain("portfolio.add");
        expect(fields).toContain(created.body.data.id as string);
    });

    it("belongs to agencies only", async () => {
        const client = await seedUser("client");
        const token = await signIn(client.email);

        await request(app).get(`${prefix}/profile/agency/portfolio`).set(auth(token)).expect(403);
        await request(app)
            .post(`${prefix}/profile/agency/portfolio`)
            .set(auth(token))
            .send(entry())
            .expect(403);
    });
});
