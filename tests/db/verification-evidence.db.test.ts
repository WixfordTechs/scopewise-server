import type { Express } from "express";
import { Types } from "mongoose";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AuditEventModel } from "@shared/audit/audit.model.js";
import { MediaModel } from "@modules/media/models/media.model.js";
import { UserModel, type UserDoc } from "@modules/user-auth/models/user.model.js";
import { UserRoleModel } from "@modules/user-auth/models/user-role.model.js";
import { UserSessionModel } from "@modules/user-auth/models/user-session.model.js";
import { AgencyProfileModel } from "@modules/profile/models/agency-profile.model.js";
import { AgencyMemberModel } from "@modules/profile/models/agency-member.model.js";
import { AgencyPortfolioItemModel } from "@modules/profile/models/portfolio-item.model.js";
import { VerificationApplicationModel } from "@modules/verification/models/verification-application.model.js";
import { verificationApplicationService } from "@modules/verification/services/verification-application.service.js";
import { verification_min_verified_references } from "@modules/verification/verification.constants.js";
import { hashPassword } from "@shared/security/password.service.js";
import { connectIsolatedDb } from "./helpers.js";

/**
 * Evidence review (M8-T04): the staff side of documents and references.
 *
 * Two rules are tested rather than described:
 * - a document is **pending** until an analyst accepts or rejects it, and a rejection carries a reason the
 *   agency will read;
 * - the `refs` check cannot be passed on promises — X-AUTH-03 (1) says "two past clients", so the service
 *   refuses to pass it while fewer than that many references are actually verified.
 */

const bff_secret = "test-user-bff-secret-0123456789-abcdefgh";
const password = "Agency@123456";
const prefix = "/api/v1/auth";

let app: Express;
let cleanup: () => Promise<void>;
let sequence = 0;

beforeAll(async () => {
    cleanup = await connectIsolatedDb("verification-evidence");
    await Promise.all([
        AuditEventModel.init(),
        MediaModel.init(),
        UserModel.init(),
        UserRoleModel.init(),
        UserSessionModel.init(),
        AgencyProfileModel.init(),
        AgencyMemberModel.init(),
        AgencyPortfolioItemModel.init(),
        VerificationApplicationModel.init(),
    ]);
    const { AppFactory } = await import("@app");
    app = AppFactory.create({ rateLimit: false });
});

afterAll(async () => {
    await cleanup();
});

const bff = () => ({ "x-user-bff-key": bff_secret });
const auth = (token: string) => ({ ...bff(), authorization: `Bearer ${token}` });

const seedMedia = async (ownerId: Types.ObjectId): Promise<string> => {
    sequence += 1;
    const media = await MediaModel.create({
        publicId: `evidence/${sequence}`,
        url: `https://res.cloudinary.com/demo/evidence/${sequence}.pdf`,
        scope: "verification",
        resourceType: "raw",
        format: "pdf",
        bytes: 2048,
        status: "active",
        ownerId,
    });
    return media._id.toString();
};

/** An agency with an open application holding one attached document. */
const agencyWithApplication = async (): Promise<{
    user: UserDoc;
    token: string;
    applicationId: string;
    mediaId: string;
}> => {
    sequence += 1;
    const user = await UserModel.create({
        email: `evidence${sequence}@example.com`,
        name: `Evidence ${sequence}`,
        status: "active",
        passwordHash: await hashPassword(password),
        termsVersion: "draft-1",
        termsAcceptedAt: new Date(),
        emailVerifiedAt: new Date(),
    });
    await UserRoleModel.create({ userId: user._id, role: "agency" });
    const signedIn = await request(app)
        .post(`${prefix}/login`)
        .set(bff())
        .send({ email: user.email, password });
    const token = signedIn.body.data.token as string;

    await request(app)
        .patch(`${prefix}/profile/agency`)
        .set(auth(token))
        .send({ agencyName: `Evidence studio ${sequence}` })
        .expect(200);
    await request(app)
        .post(`${prefix}/profile/agency/portfolio`)
        .set(auth(token))
        .send({ title: "Warehouse tracking for a distributor" })
        .expect(200);

    const mediaId = await seedMedia(user._id);
    const attached = await request(app)
        .post(`${prefix}/profile/verification/documents`)
        .set(auth(token))
        .send({ mediaId })
        .expect(200);

    return {
        user,
        token,
        applicationId: attached.body.data.id as string,
        mediaId,
    };
};

const staffId = (): string => new Types.ObjectId().toString();

describe("verification evidence review (M8-T04)", () => {
    it("starts every document as pending, then records who accepted it and when", async () => {
        const { applicationId, mediaId } = await agencyWithApplication();
        const application = await verificationApplicationService.byId(applicationId);
        expect(application.documents[0]?.status).toBe("pending");

        const reviewed = await verificationApplicationService.reviewDocument(
            applicationId,
            staffId(),
            { version: application.version, mediaId, decision: "accept" },
        );

        expect(reviewed.documents[0]).toMatchObject({
            mediaId,
            status: "accepted",
            statusLabel: "Accepted",
        });
        expect(reviewed.documents[0]?.reviewedAt).toBeTruthy();
    });

    it("requires a reason to reject a document, and shows it to the agency", async () => {
        const { applicationId, mediaId } = await agencyWithApplication();
        const application = await verificationApplicationService.byId(applicationId);

        const rejected = await verificationApplicationService.reviewDocument(
            applicationId,
            staffId(),
            {
                version: application.version,
                mediaId,
                decision: "reject",
                note: "The trade licence page is cut off; upload the full page.",
            },
        );

        expect(rejected.documents[0]).toMatchObject({
            status: "rejected",
            statusLabel: "Not accepted",
            reviewNote: "The trade licence page is cut off; upload the full page.",
        });
    });

    it("refuses to review a document that is not on the application", async () => {
        const { applicationId, user } = await agencyWithApplication();
        const application = await verificationApplicationService.byId(applicationId);
        const stray = await seedMedia(user._id);

        await expect(
            verificationApplicationService.reviewDocument(applicationId, staffId(), {
                version: application.version,
                mediaId: stray,
                decision: "accept",
            }),
        ).rejects.toThrow(/not attached/i);
    });

    it("cannot pass the references check until enough references are actually verified", async () => {
        const { applicationId } = await agencyWithApplication();
        let application: Awaited<ReturnType<typeof verificationApplicationService.byId>>;

        await verificationApplicationService.addReference(applicationId, staffId(), {
            name: "Rina Chowdhury",
            company: "Agro Trading",
        });
        await verificationApplicationService.addReference(applicationId, staffId(), {
            name: "Tanvir Ahmed",
            company: "Blue Ocean",
        });
        application = await verificationApplicationService.byId(applicationId);
        expect(application.references).toHaveLength(2);

        const early = verificationApplicationService.setChecks(applicationId, staffId(), {
            version: application.version,
            checks: { refs: 1 },
        });
        await expect(early).rejects.toThrow(/at least 2 client references/i);

        const firstVerified = await verificationApplicationService.setReferenceStatus(
            applicationId,
            staffId(),
            { version: application.version, index: 0, status: "verified", note: "Spoke to Rina." },
        );
        application = await verificationApplicationService.byId(applicationId);
        expect(firstVerified.references[0]).toMatchObject({
            status: "verified",
            statusLabel: "Verified",
        });

        const stillShort = verificationApplicationService.setChecks(applicationId, staffId(), {
            version: application.version,
            checks: { refs: 1 },
        });
        await expect(stillShort).rejects.toThrow(/1 verified so far/i);

        const secondVerified = await verificationApplicationService.setReferenceStatus(
            applicationId,
            staffId(),
            { version: application.version, index: 1, status: "verified" },
        );
        expect(secondVerified.references).toHaveLength(verification_min_verified_references);
        application = await verificationApplicationService.byId(applicationId);

        const passed = await verificationApplicationService.setChecks(applicationId, staffId(), {
            version: application.version,
            checks: { refs: 1 },
        });
        expect(passed.checks.find((check) => check.key === "refs")?.state).toBe(1);
    });

    it("audits evidence changes on the approved event with the field that changed", async () => {
        const { applicationId, mediaId } = await agencyWithApplication();
        const application = await verificationApplicationService.byId(applicationId);

        await verificationApplicationService.reviewDocument(applicationId, staffId(), {
            version: application.version,
            mediaId,
            decision: "accept",
        });

        const events = await AuditEventModel.find({ event: "verification.check_changed" }).exec();
        const fields = events.flatMap(
            (event) => (event.metadata?.changedFields as string[] | undefined) ?? [],
        );
        expect(fields).toContain(`documents.${mediaId}`);
    });

    it("refuses a stale version so two analysts cannot overwrite each other", async () => {
        const { applicationId, mediaId } = await agencyWithApplication();
        const application = await verificationApplicationService.byId(applicationId);

        await verificationApplicationService.reviewDocument(applicationId, staffId(), {
            version: application.version,
            mediaId,
            decision: "accept",
        });

        await expect(
            verificationApplicationService.reviewDocument(applicationId, staffId(), {
                version: application.version,
                mediaId,
                decision: "reject",
                note: "Second opinion on the same copy.",
            }),
        ).rejects.toThrow(/changed since you loaded/i);
    });

    it("refuses evidence changes once the application has been decided", async () => {
        const { applicationId, mediaId } = await agencyWithApplication();
        const application = await verificationApplicationService.byId(applicationId);
        const decided = await verificationApplicationService.decide(applicationId, staffId(), {
            version: application.version,
            decision: "reject",
            reason: "Evidence does not match the profile.",
        });
        expect(decided.status).toBe("rejected");

        await expect(
            verificationApplicationService.reviewDocument(applicationId, staffId(), {
                version: decided.version,
                mediaId,
                decision: "accept",
            }),
        ).rejects.toThrow(/decided/i);
    });
});
