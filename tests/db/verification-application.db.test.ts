import { ProjectModel } from "@modules/marketplace/models/project.model.js";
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
import { reapply_after_days } from "@modules/verification/verification.constants.js";
import { StaffModel } from "@modules/staff-auth/models/staff.model.js";
import { StaffNotificationModel } from "@modules/notifications/models/staff-notification.model.js";
import { hashPassword } from "@shared/security/password.service.js";
import { connectIsolatedDb } from "./helpers.js";

/**
 * The vetting state machine against a real MongoDB replica set (M8-T03).
 *
 * Acceptance evidence for X-AUTH-03 as answered in N-VET-01. Each case below is an approved sentence, not
 * an implementation detail: evidence-first application (Q9), one open application (Q2), a rejection that
 * says why and blocks for 90 days (X-AUTH-03 (3)), `more` returning to review, `suspend` being a flag and
 * not a sixth status (Q4), an approval that cannot happen on an incomplete record, and the profile mirror
 * that M7's read model publishes (so the two surfaces never disagree).
 */

const bff_secret = "test-user-bff-secret-0123456789-abcdefgh";
const password = "Agency@123456";
const prefix = "/api/v1/auth";

let app: Express;
let cleanup: () => Promise<void>;
let sequence = 0;

beforeAll(async () => {
    cleanup = await connectIsolatedDb("verification-applications");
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
        StaffModel.init(),
        StaffNotificationModel.init(),
    ]);
    const { AppFactory } = await import("@app");
    app = AppFactory.create({ rateLimit: false });
});

afterAll(async () => {
    await cleanup();
});

const bff = () => ({ "x-user-bff-key": bff_secret });
const auth = (token: string) => ({ ...bff(), authorization: `Bearer ${token}` });

const seedAgency = async (): Promise<{ user: UserDoc; token: string }> => {
    sequence += 1;
    const user = await UserModel.create({
        email: `vet${sequence}@example.com`,
        name: `Vet ${sequence}`,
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
    expect(signedIn.status).toBe(200);
    return { user, token: signedIn.body.data.token as string };
};

const saveProfile = async (token: string): Promise<void> => {
    await request(app)
        .patch(`${prefix}/profile/agency`)
        .set(auth(token))
        .send({ agencyName: `Studio ${sequence}`, city: "Dhaka" })
        .expect(200);
};

const addPortfolioItem = async (token: string): Promise<void> => {
    await request(app)
        .post(`${prefix}/profile/agency/portfolio`)
        .set(auth(token))
        .send({ title: "Inventory tool for a distributor" })
        .expect(200);
};

const seedMedia = async (ownerId: Types.ObjectId): Promise<string> => {
    sequence += 1;
    const media = await MediaModel.create({
        publicId: `verification/${sequence}`,
        url: `https://res.cloudinary.com/demo/verification/${sequence}.pdf`,
        scope: "verification",
        resourceType: "raw",
        format: "pdf",
        bytes: 1024,
        status: "active",
        ownerId,
    });
    return media._id.toString();
};

/** A ready-to-apply agency: profile, portfolio and one owned document. */
const readyAgency = async () => {
    const agency = await seedAgency();
    await saveProfile(agency.token);
    await addPortfolioItem(agency.token);
    const mediaId = await seedMedia(agency.user._id);
    await request(app)
        .post(`${prefix}/profile/verification/documents`)
        .set(auth(agency.token))
        .send({ mediaId })
        .expect(200);
    return { ...agency, mediaId };
};

const staffId = (): string => new Types.ObjectId().toString();

describe("verification state machine (M8-T03)", () => {
    it("refuses to apply without the evidence Q9 requires, and names what is missing", async () => {
        const agency = await seedAgency();

        const noProfile = await request(app)
            .post(`${prefix}/profile/verification/apply`)
            .set(auth(agency.token))
            .send({});
        expect(noProfile.status).toBe(412);
        expect(noProfile.body.error.message).toMatch(/agency profile/i);

        await saveProfile(agency.token);
        const noPortfolio = await request(app)
            .post(`${prefix}/profile/verification/apply`)
            .set(auth(agency.token))
            .send({});
        expect(noPortfolio.status).toBe(412);
        expect(noPortfolio.body.error.message).toMatch(/portfolio/i);

        await addPortfolioItem(agency.token);
        const noDocument = await request(app)
            .post(`${prefix}/profile/verification/apply`)
            .set(auth(agency.token))
            .send({});
        expect(noDocument.status).toBe(412);
        expect(noDocument.body.error.message).toMatch(/document/i);
    });

    it("opens the application on the first document, and the profile mirror follows it", async () => {
        const agency = await readyAgency();

        const read = await request(app)
            .get(`${prefix}/profile/verification`)
            .set(auth(agency.token))
            .expect(200);
        expect(read.body.data).toMatchObject({
            status: "submitted",
            tier: "listed",
            suspended: false,
        });
        expect(read.body.data.applicationId).toBeTruthy();

        const submitted = await request(app)
            .post(`${prefix}/profile/verification/apply`)
            .set(auth(agency.token))
            .send({})
            .expect(200);
        expect(submitted.body.data).toMatchObject({ status: "new", tier: "listed" });
        expect(submitted.body.data.documents).toHaveLength(1);

        const fields = (await AuditEventModel.find({ event: "verification.applied" }).exec()).map(
            (event) => event.metadata?.toStatus,
        );
        expect(fields.length).toBeGreaterThan(0);
    });

    it("tells every active staff member who holds `vet`, and nobody else, when an application is ready (N-NOT-02)", async () => {
        const vetting = await Promise.all(
            (["admin", "analyst"] as const).map((role) =>
                StaffModel.create({
                    email: `vet.notice.${role}@example.com`,
                    role,
                    status: "active",
                }),
            ),
        );
        const outsiders = await Promise.all(
            (["finance", "support"] as const).map((role) =>
                StaffModel.create({
                    email: `vet.notice.${role}@example.com`,
                    role,
                    status: "active",
                }),
            ),
        );
        const suspended = await StaffModel.create({
            email: "vet.notice.suspended@example.com",
            role: "analyst",
            status: "suspended",
        });
        const agency = await readyAgency();

        // Attaching the evidence opens the application but is not "that is everything": no notice yet.
        const countFor = (id: Types.ObjectId) =>
            StaffNotificationModel.countDocuments({ recipientId: id }).exec();
        expect(await Promise.all(vetting.map((s) => countFor(s._id)))).toEqual([0, 0]);

        await request(app)
            .post(`${prefix}/profile/verification/apply`)
            .set(auth(agency.token))
            .send({})
            .expect(200);

        expect(await Promise.all(vetting.map((s) => countFor(s._id)))).toEqual([1, 1]);
        expect(await Promise.all(outsiders.map((s) => countFor(s._id)))).toEqual([0, 0]);
        expect(await countFor(suspended._id)).toBe(0);

        const notice = await StaffNotificationModel.findOne({ recipientId: vetting[1]?._id });
        const application = await verificationApplicationService.currentFor(
            agency.user._id.toString(),
        );
        expect(notice).toMatchObject({
            title: "New agency application to vet",
            href: `/vetting?drawer=app&id=${application?._id.toString()}`,
        });
        // The agency's name is not copied into a bell row that other roles may see.
        expect(`${notice?.title} ${notice?.subtitle}`).not.toContain("Studio");
    });

    it("keeps one open application per agency (Q2) and refuses another file it does not own", async () => {
        const agency = await readyAgency();
        const second = await seedMedia(agency.user._id);
        const attached = await request(app)
            .post(`${prefix}/profile/verification/documents`)
            .set(auth(agency.token))
            .send({ mediaId: second })
            .expect(200);
        expect(attached.body.data.documents).toHaveLength(2);

        const rows = await VerificationApplicationModel.countDocuments({
            agencyUserId: agency.user._id,
        }).exec();
        expect(rows).toBe(1);

        const other = await seedAgency();
        const foreign = await seedMedia(other.user._id);
        const refused = await request(app)
            .post(`${prefix}/profile/verification/documents`)
            .set(auth(agency.token))
            .send({ mediaId: foreign });
        expect(refused.status).toBe(404);
    });

    it("moves new → review on the first staff check, with who and when recorded", async () => {
        const agency = await readyAgency();
        const application = await verificationApplicationService.currentFor(
            agency.user._id.toString(),
        );

        const checked = await verificationApplicationService.setChecks(
            application?._id.toString() as string,
            staffId(),
            { version: application?.version as number, checks: { identity: 1 } },
        );
        expect(checked.status).toBe("review");
        const identity = checked.checks.find((check) => check.key === "identity");
        expect(identity).toMatchObject({ state: 1, stateLabel: "Complete" });
        expect(identity?.by).toBeTruthy();
        expect(identity?.at).toBeTruthy();

        const read = await request(app)
            .get(`${prefix}/profile/verification`)
            .set(auth(agency.token))
            .expect(200);
        expect(read.body.data.status).toBe("in_review");
        expect(read.body.data.completed).toBe(1);
    });

    it("grants Proven when the agency has three completed projects and verified references", async () => {
        const agency = await readyAgency();
        const application = await verificationApplicationService.currentFor(
            agency.user._id.toString(),
        );
        const id = application?._id.toString() as string;
        // Completed means hired, every milestone approved, project closed (P10).
        for (let n = 1; n <= 3; n += 1) {
            await ProjectModel.create({
                clientId: new Types.ObjectId(),
                agencyId: agency.user._id,
                title: `Finished project ${n}`,
                scope: ["x"],
                budgetMinor: 1000,
                status: "closed",
                closedReason: "completed",
            });
        }
        await ProjectModel.create({
            clientId: new Types.ObjectId(),
            agencyId: agency.user._id,
            title: "Still running",
            scope: ["x"],
            budgetMinor: 1000,
            status: "published",
        });
        await ProjectModel.create({
            clientId: new Types.ObjectId(),
            agencyId: agency.user._id,
            title: "Cancelled project",
            scope: ["x"],
            budgetMinor: 1000,
            status: "closed",
            closedReason: "cancelled",
        });
        await verificationApplicationService.addReference(id, staffId(), {
            name: "Rina Chowdhury",
        });
        let withRefs = await verificationApplicationService.addReference(id, staffId(), {
            name: "Tanvir Ahmed",
        });
        for (const index of [0, 1]) {
            withRefs = await verificationApplicationService.setReferenceStatus(id, staffId(), {
                version: withRefs.version,
                index,
                status: "verified",
            });
        }
        const all = Object.fromEntries(
            ["identity", "team", "portfolio", "stack", "refs", "rates", "review"].map((key) => [
                key,
                1 as const,
            ]),
        );
        const afterChecks = await verificationApplicationService.setChecks(id, staffId(), {
            version: withRefs.version,
            checks: all,
        });
        const approved = await verificationApplicationService.decide(id, staffId(), {
            version: afterChecks.version,
            decision: "approve",
        });
        expect(approved).toMatchObject({
            status: "verified",
            tier: "proven",
            completedProjects: 3,
        });
    });

    it("refuses approval while a check is outstanding, then grants Verified", async () => {
        const agency = await readyAgency();
        const application = await verificationApplicationService.currentFor(
            agency.user._id.toString(),
        );
        const id = application?._id.toString() as string;

        const early = verificationApplicationService.decide(id, staffId(), {
            version: application?.version as number,
            decision: "approve",
        });
        await expect(early).rejects.toThrow(/check/i);

        // X-AUTH-03 (1): this check is "two past clients", so the service refuses to pass it on an empty
        // reference list — the approval test has to earn it like an analyst would.
        await verificationApplicationService.addReference(id, staffId(), {
            name: "Rina Chowdhury",
        });
        let withRefs = await verificationApplicationService.addReference(id, staffId(), {
            name: "Tanvir Ahmed",
        });
        for (const index of [0, 1]) {
            withRefs = await verificationApplicationService.setReferenceStatus(id, staffId(), {
                version: withRefs.version,
                index,
                status: "verified",
            });
        }

        const all = Object.fromEntries(
            ["identity", "team", "portfolio", "stack", "refs", "rates", "review"].map((key) => [
                key,
                1 as const,
            ]),
        );
        const afterChecks = await verificationApplicationService.setChecks(id, staffId(), {
            version: withRefs.version,
            checks: all,
        });

        const approved = await verificationApplicationService.decide(id, staffId(), {
            version: afterChecks.version,
            decision: "approve",
        });
        expect(approved).toMatchObject({ status: "verified", tier: "verified" });
        expect(approved.decidedAt).toBeTruthy();

        const profile = await AgencyProfileModel.findOne({ userId: agency.user._id }).exec();
        expect(profile?.verification.status).toBe("verified");
        expect(profile?.verification.tier).toBe("verified");

        const decided = await AuditEventModel.findOne({ event: "verification.decided" }).exec();
        expect(decided?.metadata).toMatchObject({
            decision: "approve",
            fromStatus: "review",
            toStatus: "verified",
        });
    });

    it("requires a reason to reject, blocks reapply for 90 days, then allows a new row", async () => {
        const agency = await readyAgency();
        const application = await verificationApplicationService.currentFor(
            agency.user._id.toString(),
        );
        const id = application?._id.toString() as string;

        const noReason = verificationApplicationService.decide(id, staffId(), {
            version: application?.version as number,
            decision: "reject",
        });
        await expect(noReason).rejects.toThrow();

        const rejected = await verificationApplicationService.decide(id, staffId(), {
            version: application?.version as number,
            decision: "reject",
            reason: "Business identity document is unreadable.",
        });
        expect(rejected.status).toBe("rejected");
        expect(rejected.decisionReason).toMatch(/unreadable/);

        const days = Math.round(
            (new Date(rejected.reapplyEligibleAt as string).getTime() - Date.now()) / 86_400_000,
        );
        expect(days).toBeGreaterThanOrEqual(reapply_after_days - 1);
        expect(days).toBeLessThanOrEqual(reapply_after_days);

        const read = await request(app)
            .get(`${prefix}/profile/verification`)
            .set(auth(agency.token))
            .expect(200);
        expect(read.body.data).toMatchObject({ status: "rejected", tier: "listed" });
        expect(read.body.data.decisionReason).toMatch(/unreadable/);
        expect(read.body.data.reapplyEligibleAt).toBeTruthy();

        // Inside the window nothing may be attached or submitted, and no second row appears.
        const refused = await request(app)
            .post(`${prefix}/profile/verification/documents`)
            .set(auth(agency.token))
            .send({ mediaId: await seedMedia(agency.user._id) });
        expect(refused.status).toBe(412);
        expect(refused.body.error.message).toMatch(/apply again/i);

        // Move the window into the past: the same call now opens a NEW row (Q3).
        await VerificationApplicationModel.updateOne(
            { _id: new Types.ObjectId(id) },
            { $set: { reapplyEligibleAt: new Date(Date.now() - 1_000) } },
        ).exec();
        const fresh = await request(app)
            .post(`${prefix}/profile/verification/documents`)
            .set(auth(agency.token))
            .send({ mediaId: await seedMedia(agency.user._id) })
            .expect(200);
        expect(fresh.body.data.id).not.toBe(id);
        expect(fresh.body.data.status).toBe("new");

        const rows = await VerificationApplicationModel.find({
            agencyUserId: agency.user._id,
        }).exec();
        expect(rows).toHaveLength(2);
        // The rejected row is untouched, which is what makes the history readable.
        const old = rows.find((row) => row._id.toString() === id);
        expect(old?.status).toBe("rejected");
    });

    it("sends `more` back to the agency, and its resubmission returns to review", async () => {
        const agency = await readyAgency();
        const application = await verificationApplicationService.currentFor(
            agency.user._id.toString(),
        );
        const id = application?._id.toString() as string;
        const inReview = await verificationApplicationService.setChecks(id, staffId(), {
            version: application?.version as number,
            checks: { identity: 1 },
        });

        const more = await verificationApplicationService.decide(id, staffId(), {
            version: inReview.version,
            decision: "more",
            reason: "Please upload the trade licence.",
        });
        expect(more).toMatchObject({ status: "more", tier: "listed" });
        expect(more.reapplyEligibleAt).toBeNull();

        const read = await request(app)
            .get(`${prefix}/profile/verification`)
            .set(auth(agency.token))
            .expect(200);
        expect(read.body.data.status).toBe("more_info");

        const resubmitted = await request(app)
            .post(`${prefix}/profile/verification/apply`)
            .set(auth(agency.token))
            .send({})
            .expect(200);
        expect(resubmitted.body.data.status).toBe("review");
    });

    it("treats suspend as a flag on a rejected row and keeps the agency out (Q4)", async () => {
        const agency = await readyAgency();
        const application = await verificationApplicationService.currentFor(
            agency.user._id.toString(),
        );
        const id = application?._id.toString() as string;

        const suspended = await verificationApplicationService.decide(id, staffId(), {
            version: application?.version as number,
            decision: "suspend",
            reason: "Repeated false evidence.",
        });
        expect(suspended).toMatchObject({ status: "rejected", suspended: true });
        // No reapply date: a suspension is not a timed rejection.
        expect(suspended.reapplyEligibleAt).toBeNull();

        const refused = await request(app)
            .post(`${prefix}/profile/verification/apply`)
            .set(auth(agency.token))
            .send({});
        expect(refused.status).toBe(412);
        expect(refused.body.error.message).toMatch(/suspended/i);
    });

    it("refuses a stale version instead of overwriting a colleague's decision", async () => {
        const agency = await readyAgency();
        const application = await verificationApplicationService.currentFor(
            agency.user._id.toString(),
        );
        const id = application?._id.toString() as string;

        const first = await verificationApplicationService.setChecks(id, staffId(), {
            version: application?.version as number,
            checks: { identity: 1 },
        });
        const stale = verificationApplicationService.decide(id, staffId(), {
            version: application?.version as number,
            decision: "reject",
            reason: "Stale copy of the application.",
        });
        await expect(stale).rejects.toThrow(/changed since you loaded/i);
        expect(first.version).toBe((application?.version as number) + 1);
    });

    it("keeps clients out of the vetting endpoints", async () => {
        sequence += 1;
        const client = await UserModel.create({
            email: `vetclient${sequence}@example.com`,
            name: "Client",
            status: "active",
            passwordHash: await hashPassword(password),
            termsVersion: "draft-1",
            termsAcceptedAt: new Date(),
            emailVerifiedAt: new Date(),
        });
        await UserRoleModel.create({ userId: client._id, role: "client" });
        const signedIn = await request(app)
            .post(`${prefix}/login`)
            .set(bff())
            .send({ email: client.email, password });
        const token = signedIn.body.data.token as string;

        await request(app)
            .post(`${prefix}/profile/verification/apply`)
            .set(auth(token))
            .send({})
            .expect(403);
        await request(app)
            .post(`${prefix}/profile/verification/documents`)
            .set(auth(token))
            .send({ mediaId: new Types.ObjectId().toString() })
            .expect(403);
    });
});
