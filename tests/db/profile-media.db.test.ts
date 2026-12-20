import type { Express } from "express";
import { Types } from "mongoose";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { AuditEventModel } from "@shared/audit/audit.model.js";
import { UserModel } from "@modules/user-auth/models/user.model.js";
import { UserRoleModel } from "@modules/user-auth/models/user-role.model.js";
import { UserSessionModel } from "@modules/user-auth/models/user-session.model.js";
import { AgencyProfileModel } from "@modules/profile/models/agency-profile.model.js";
import { AgencyMemberModel } from "@modules/profile/models/agency-member.model.js";
import { AgencyPortfolioItemModel } from "@modules/profile/models/portfolio-item.model.js";
import { VerificationApplicationModel } from "@modules/verification/models/verification-application.model.js";
import { AttachmentModel } from "@modules/media/models/attachment.model.js";
import { MediaModel } from "@modules/media/models/media.model.js";
import { eicar_test_signature } from "@modules/media/services/malware-scanner.js";
import { hashPassword } from "@shared/security/password.service.js";
import { connectIsolatedDb } from "./helpers.js";

const user_bff = "test-user-bff-secret-0123456789-abcdefgh";
const prefix = "/api/v1/auth";

const storage = vi.hoisted(() => ({
    uploads: [] as { scope: string; ownerId?: string; deliveryType?: string }[],
    destroyed: [] as string[],
    seq: 0,
}));

vi.mock("@shared/media/cloudinary.storage.js", () => ({
    mediaStorage: {
        isConfigured: () => true,
        upload: (input: {
            scope: string;
            filename?: string;
            bytes: Buffer;
            deliveryType?: string;
        }) => {
            storage.seq += 1;
            storage.uploads.push({
                scope: input.scope,
                deliveryType: input.deliveryType,
            });
            const publicId = `scopewise/${input.scope}/profile-${storage.seq}`;
            return Promise.resolve({
                publicId,
                url: `https://res.cloudinary.com/test-cloud/raw/upload/v1/${publicId}`,
                resourceType: "raw",
                format: (input.filename ?? "").split(".").pop() ?? "",
                bytes: input.bytes.byteLength,
                width: 0,
                height: 0,
                deliveryType: input.deliveryType ?? "upload",
            });
        },
        destroy: (publicId: string) => {
            storage.destroyed.push(publicId);
            return Promise.resolve({ result: "ok" });
        },
    },
}));

let app: Express;
let cleanup: () => Promise<void>;
let seq = 0;

beforeAll(async () => {
    cleanup = await connectIsolatedDb("profile-media");
    await Promise.all([
        AuditEventModel.init(),
        UserModel.init(),
        UserRoleModel.init(),
        UserSessionModel.init(),
        AgencyProfileModel.init(),
        AgencyMemberModel.init(),
        AgencyPortfolioItemModel.init(),
        VerificationApplicationModel.init(),
        AttachmentModel.init(),
        MediaModel.init(),
    ]);
    const { AppFactory } = await import("@app");
    app = AppFactory.create({ rateLimit: false });
});

afterAll(async () => {
    await cleanup();
});

const auth = (token: string) => ({
    "x-user-bff-key": user_bff,
    authorization: `Bearer ${token}`,
});

const testPassword = "ProfileMediaPass1!";

const person = async (role: "client" | "agency"): Promise<{ id: string; token: string }> => {
    seq += 1;
    const user = await UserModel.create({
        email: `profile-media-${seq}@example.com`,
        name: `Profile Media ${seq}`,
        status: "active",
        passwordHash: await hashPassword(testPassword),
        termsVersion: "draft-1",
        termsAcceptedAt: new Date(),
        emailVerifiedAt: new Date(),
    });
    await UserRoleModel.create({ userId: user._id, role });
    const login = await request(app)
        .post(`${prefix}/login`)
        .set("x-user-bff-key", user_bff)
        .send({ email: user.email, password: testPassword });
    expect(login.status).toBe(200);
    const body = login.body as { data?: { token?: string } };
    return { id: user._id.toString(), token: body.data?.token ?? "" };
};

const pdf = (text = "ScopeWise evidence"): Buffer =>
    Buffer.concat([Buffer.from("%PDF-1.4\n"), Buffer.from(text), Buffer.from("\n%%EOF\n")]);

const upload = (
    token: string,
    purpose: "portfolio" | "verification",
    filename: string,
    bytes: Buffer,
    contentType = "application/pdf",
) =>
    request(app)
        .post(`${prefix}/profile/media/${purpose}`)
        .set(auth(token))
        .set("Content-Type", contentType)
        .set("x-file-name", encodeURIComponent(filename))
        .send(bytes);

describe("agency profile media uploads", () => {
    it("uploads portfolio media publicly and verification evidence privately", async () => {
        const owner = await person("agency");
        await request(app)
            .patch(`${prefix}/profile/agency`)
            .set(auth(owner.token))
            .send({ agencyName: "Media Studio" })
            .expect(200);

        const portfolio = await upload(owner.token, "portfolio", "case-study.pdf", pdf());
        expect(portfolio.status).toBe(200);
        expect(portfolio.body.data).toMatchObject({
            filename: "case-study.pdf",
            contentType: "application/pdf",
            purpose: "portfolio",
        });
        expect(portfolio.body.data.mediaId).toBeTruthy();
        expect(portfolio.body.data.url).toContain("res.cloudinary.com");

        const storedPortfolio = await MediaModel.findById(portfolio.body.data.mediaId).lean();
        expect(storedPortfolio).toMatchObject({
            scope: "portfolio",
            deliveryType: "upload",
            ownerId: new Types.ObjectId(owner.id),
        });

        const evidence = await upload(owner.token, "verification", "trade-licence.pdf", pdf());
        expect(evidence.status).toBe(200);
        expect(evidence.body.data).toMatchObject({
            filename: "trade-licence.pdf",
            purpose: "verification",
            url: null,
        });
        const storedEvidence = await MediaModel.findById(evidence.body.data.mediaId).lean();
        expect(storedEvidence).toMatchObject({
            scope: "verification",
            deliveryType: "private",
            ownerId: new Types.ObjectId(owner.id),
        });

        const events = await AuditEventModel.find({ event: "file.uploaded" }).lean();
        expect(events.some((event) => event.metadata?.resourceType === "portfolio")).toBe(true);
        expect(events.some((event) => event.metadata?.resourceType === "verification")).toBe(true);
    });

    it("lets an agency attach uploaded evidence, create a portfolio entry and submit for review", async () => {
        const owner = await person("agency");
        await request(app)
            .patch(`${prefix}/profile/agency`)
            .set(auth(owner.token))
            .send({ agencyName: "Evidence Studio" })
            .expect(200);

        const portfolioMedia = await upload(
            owner.token,
            "portfolio",
            "project-shot.pdf",
            pdf("portfolio"),
        );
        expect(portfolioMedia.status).toBe(200);
        const item = await request(app)
            .post(`${prefix}/profile/agency/portfolio`)
            .set(auth(owner.token))
            .send({
                title: "Warehouse dashboard",
                summary: "A multi-warehouse stock dashboard for a distributor.",
                media: [
                    { mediaId: portfolioMedia.body.data.mediaId as string, caption: "Preview" },
                ],
            });
        expect(item.status).toBe(200);
        expect(item.body.data.media[0]).toMatchObject({
            caption: "Preview",
            url: expect.stringContaining("res.cloudinary.com"),
        });

        const evidence = await upload(
            owner.token,
            "verification",
            "business-registration.pdf",
            pdf("verification"),
        );
        expect(evidence.status).toBe(200);
        const attached = await request(app)
            .post(`${prefix}/profile/verification/documents`)
            .set(auth(owner.token))
            .send({
                mediaId: evidence.body.data.mediaId as string,
                caption: "Business registration",
            });
        expect(attached.status).toBe(200);
        expect(attached.body.data.documents).toHaveLength(1);

        const applied = await request(app)
            .post(`${prefix}/profile/verification/apply`)
            .set(auth(owner.token))
            .send({});
        expect(applied.status).toBe(200);
        expect(applied.body.data).toMatchObject({ status: "new" });

        const own = await request(app)
            .get(`${prefix}/profile/verification/application`)
            .set(auth(owner.token));
        expect(own.status).toBe(200);
        expect(own.body.data).toMatchObject({ status: "new" });
        expect(own.body.data.documents).toEqual([
            expect.objectContaining({
                mediaId: evidence.body.data.mediaId,
                caption: "Business registration",
                status: "pending",
                statusLabel: "Awaiting review",
            }),
        ]);

        const summary = await request(app)
            .get(`${prefix}/profile/verification`)
            .set(auth(owner.token));
        expect(summary.status).toBe(200);
        expect(summary.body.data).toMatchObject({ status: "submitted" });
        expect(summary.body.data.applicationId).toBe(own.body.data.id);
    });

    it("quarantines infected uploads without storing them and rejects unsafe input", async () => {
        const owner = await person("agency");
        const before = await MediaModel.countDocuments();

        const infected = await upload(
            owner.token,
            "portfolio",
            "bad.txt",
            Buffer.from(eicar_test_signature, "ascii"),
            "text/plain",
        );
        expect(infected.status).toBe(422);
        expect(infected.body.error.message).toBe("This file failed our security check.");
        expect(await MediaModel.countDocuments()).toBe(before);
        expect(await AttachmentModel.findOne({ scan: "quarantined" }).lean()).toMatchObject({
            filename: "bad.txt",
            publicId: null,
            mediaId: null,
        });
        expect(
            await AuditEventModel.exists({
                event: "file.quarantined",
                "metadata.resourceType": "portfolio",
            }),
        ).toBeTruthy();

        const wrongType = await upload(
            owner.token,
            "portfolio",
            "fake.pdf",
            Buffer.from("not actually a pdf"),
        );
        expect(wrongType.status).toBe(400);

        const contactName = await upload(owner.token, "portfolio", "call-01700000000.pdf", pdf());
        expect(contactName.status).toBe(400);
        expect(contactName.body.error.message).toMatch(/contact details/i);

        const client = await person("client");
        const forbidden = await upload(client.token, "portfolio", "case.pdf", pdf());
        expect(forbidden.status).toBe(403);

        const badPurpose = await upload(owner.token, "portfolio", "case.pdf", pdf());
        expect(badPurpose.status).toBe(200);
        const wrongScope = await request(app)
            .post(`${prefix}/profile/verification/documents`)
            .set(auth(owner.token))
            .send({ mediaId: badPurpose.body.data.mediaId as string });
        expect(wrongScope.status).toBe(404);
        const invalidPurpose = await request(app)
            .post(`${prefix}/profile/media/unknown`)
            .set(auth(owner.token))
            .set("Content-Type", "application/pdf")
            .set("x-file-name", "case.pdf")
            .send(pdf());
        expect(invalidPurpose.status).toBe(400);
    });

    it("returns null for an agency with no application and forbids clients from reading agency applications", async () => {
        const owner = await person("agency");
        const own = await request(app)
            .get(`${prefix}/profile/verification/application`)
            .set(auth(owner.token));
        expect(own.status).toBe(200);
        expect(own.body.data).toBeNull();

        const client = await person("client");
        const forbidden = await request(app)
            .get(`${prefix}/profile/verification/application`)
            .set(auth(client.token));
        expect(forbidden.status).toBe(403);
    });
});
