import type { Express } from "express";
import { Types } from "mongoose";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AuditEventModel } from "@shared/audit/audit.model.js";
import { audit_event_metadata, type AuditEvent } from "@shared/audit/audit.events.js";
import { MediaModel } from "@modules/media/models/media.model.js";
import { UserModel, type UserDoc } from "@modules/user-auth/models/user.model.js";
import { UserRoleModel } from "@modules/user-auth/models/user-role.model.js";
import { UserSessionModel } from "@modules/user-auth/models/user-session.model.js";
import { AgencyProfileModel } from "@modules/profile/models/agency-profile.model.js";
import { AgencyMemberModel } from "@modules/profile/models/agency-member.model.js";
import { AgencyPortfolioItemModel } from "@modules/profile/models/portfolio-item.model.js";
import { VerificationApplicationModel } from "@modules/verification/models/verification-application.model.js";
import { verificationApplicationService } from "@modules/verification/services/verification-application.service.js";
import { hashPassword } from "@shared/security/password.service.js";
import { connectIsolatedDb } from "./helpers.js";

/**
 * The M8 acceptance pass (M8-T09): every transition in the contract, and every audit event it promises.
 *
 * The earlier suites prove individual rules; this one walks the **table** in `M8_T02_VETTING_API_CONTRACT`
 * §5 and checks both directions — the edge that must work, and the edge that must not. It then asserts that the
 * audit trail really is the approved allow-list: each mutation writes its named event, and **no stored metadata
 * key falls outside `audit_event_metadata`** (AUDIT-05), which is the rule that keeps a reason or an id from
 * quietly becoming a personal-data field.
 */

const bff_secret = "test-user-bff-secret-0123456789-abcdefgh";
const password = "Agency@123456";
const prefix = "/api/v1/auth";

let app: Express;
let cleanup: () => Promise<void>;
let sequence = 0;

beforeAll(async () => {
    cleanup = await connectIsolatedDb("verification-transitions");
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
const staffId = (): string => new Types.ObjectId().toString();

const agencyUserIdOf = async (applicationId: string): Promise<Types.ObjectId> =>
    (await VerificationApplicationModel.findById(applicationId).lean().exec())
        ?.agencyUserId as Types.ObjectId;

const agencyOwnerOf = async (applicationId: string): Promise<Types.ObjectId> =>
    agencyUserIdOf(applicationId);

const seedMedia = async (ownerId: Types.ObjectId): Promise<string> => {
    sequence += 1;
    const media = await MediaModel.create({
        publicId: `transitions/${sequence}`,
        url: `https://res.cloudinary.com/demo/transitions/${sequence}.pdf`,
        scope: "verification",
        resourceType: "raw",
        format: "pdf",
        bytes: 700,
        status: "active",
        ownerId,
    });
    return media._id.toString();
};

/** An agency with an open application holding one document. */
const openApplication = async (): Promise<{
    user: UserDoc;
    token: string;
    id: string;
    mediaId: string;
}> => {
    sequence += 1;
    const user = await UserModel.create({
        email: `transition${sequence}@example.com`,
        name: `Transition ${sequence}`,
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
        .send({ agencyName: `Transition studio ${sequence}` })
        .expect(200);
    await request(app)
        .post(`${prefix}/profile/agency/portfolio`)
        .set(auth(token))
        .send({ title: "Internal tooling for a logistics firm" })
        .expect(200);

    const mediaId = await seedMedia(user._id);
    const attached = await request(app)
        .post(`${prefix}/profile/verification/documents`)
        .set(auth(token))
        .send({ mediaId })
        .expect(200);

    return { user, token, id: attached.body.data.id as string, mediaId };
};

/** Passes all seven checks, earning the references check the way an analyst would. */
const passEveryCheck = async (applicationId: string) => {
    await verificationApplicationService.addReference(applicationId, staffId(), {
        name: "Rina Chowdhury",
    });
    let application = await verificationApplicationService.addReference(applicationId, staffId(), {
        name: "Tanvir Ahmed",
    });
    for (const index of [0, 1]) {
        application = await verificationApplicationService.setReferenceStatus(
            applicationId,
            staffId(),
            { version: application.version, index, status: "verified" },
        );
    }
    const checks = Object.fromEntries(
        ["identity", "team", "portfolio", "stack", "refs", "rates", "review"].map((key) => [
            key,
            1 as const,
        ]),
    );
    const checked = await verificationApplicationService.setChecks(applicationId, staffId(), {
        version: application.version,
        checks,
    });
    return checked;
};

describe("verification transition matrix (M8-T09)", () => {
    it("walks new → review → verified, and refuses to approve twice", async () => {
        const { id } = await openApplication();
        const reviewed = await verificationApplicationService.setChecks(id, staffId(), {
            version: 1,
            checks: { identity: 1 },
        });
        expect(reviewed.status).toBe("review");

        const checked = await passEveryCheck(id);
        const approved = await verificationApplicationService.decide(id, staffId(), {
            version: checked.version,
            decision: "approve",
        });
        expect(approved.status).toBe("verified");
        expect(approved.tier).toBe("verified");

        // `verified` may still be rejected (evidence found false later), but never approved again.
        await expect(
            verificationApplicationService.decide(id, staffId(), {
                version: approved.version,
                decision: "approve",
            }),
        ).rejects.toThrow(/already been approved/i);
    });

    it("keeps Proven unreachable until delivery can count completed projects", async () => {
        const { id } = await openApplication();
        const checked = await passEveryCheck(id);
        const approved = await verificationApplicationService.decide(id, staffId(), {
            version: checked.version,
            decision: "approve",
        });
        // `completedProjects` is honestly 0 until M13/M14 own it, so the threshold cannot be met yet.
        expect(approved.completedProjects).toBe(0);
        expect(approved.tier).toBe("verified");
    });

    it("walks review → more, and lets the agency answer it, while staff may also move it on", async () => {
        const a = await openApplication();
        const reviewed = await verificationApplicationService.setChecks(a.id, staffId(), {
            version: 1,
            checks: { identity: 1 },
        });
        const more = await verificationApplicationService.decide(a.id, staffId(), {
            version: reviewed.version,
            decision: "more",
            reason: "Upload the trade licence for the current year.",
        });
        expect(more.status).toBe("more");

        const answered = await request(app)
            .post(`${prefix}/profile/verification/apply`)
            .set(auth(a.token))
            .send({})
            .expect(200);
        expect(answered.body.data.status).toBe("review");

        const b = await openApplication();
        const bReviewed = await verificationApplicationService.setChecks(b.id, staffId(), {
            version: 1,
            checks: { portfolio: 1 },
        });
        const bMore = await verificationApplicationService.decide(b.id, staffId(), {
            version: bReviewed.version,
            decision: "more",
            reason: "Portfolio needs one more entry.",
        });
        const staffMoved = await verificationApplicationService.setChecks(b.id, staffId(), {
            version: bMore.version,
            checks: { portfolio: 1 },
        });
        expect(staffMoved.status).toBe("review");
    });

    it("refuses every decision on a decided row, and every edit on it", async () => {
        const { id, mediaId } = await openApplication();
        const current = await verificationApplicationService.byId(id);
        const rejected = await verificationApplicationService.decide(id, staffId(), {
            version: current.version,
            decision: "reject",
            reason: "The document does not belong to this agency.",
        });
        expect(rejected.status).toBe("rejected");

        await expect(
            verificationApplicationService.decide(id, staffId(), {
                version: rejected.version,
                decision: "approve",
            }),
        ).rejects.toThrow(/already been decided/i);

        await expect(
            verificationApplicationService.setChecks(id, staffId(), {
                version: rejected.version,
                checks: { identity: 1 },
            }),
        ).rejects.toThrow(/decided/i);

        await expect(
            verificationApplicationService.reviewDocument(id, staffId(), {
                version: rejected.version,
                mediaId,
                decision: "accept",
            }),
        ).rejects.toThrow(/decided/i);
    });

    it("rejects a suspension that is cleared later, following the flag and not a date", async () => {
        const { id } = await openApplication();
        const current = await verificationApplicationService.byId(id);
        const suspended = await verificationApplicationService.decide(id, staffId(), {
            version: current.version,
            decision: "suspend",
            reason: "Two applications from the same company.",
        });
        expect(suspended).toMatchObject({ status: "rejected", suspended: true });
        expect(suspended.reapplyEligibleAt).toBeNull();

        // Clearing the flag by hand is the only way back in, which is what "contact support" means.
        await VerificationApplicationModel.updateOne(
            { _id: new Types.ObjectId(id) },
            { $set: { suspended: false, reapplyEligibleAt: new Date(Date.now() - 1_000) } },
        ).exec();

        const again = await verificationApplicationService.attachDocument(
            (await agencyUserIdOf(id)).toString(),
            ["agency"],
            { mediaId: await seedMedia(await agencyOwnerOf(id)) },
        );
        expect(again.id).not.toBe(id);
        expect(again.status).toBe("new");

        const rows = await VerificationApplicationModel.find({
            agencyUserId: await agencyUserIdOf(id),
        }).exec();
        expect(rows).toHaveLength(2);
        // The old row keeps its rejection and its reason: history is additive, never rewritten.
        const previous = rows.find((row) => row._id.toString() === id);
        expect(previous?.status).toBe("rejected");
        expect(previous?.decisionReason).toMatch(/same company/);
    });

    it("writes only allow-listed audit metadata for every vetting event", async () => {
        const { id } = await openApplication();
        await passEveryCheck(id);
        const decision = await verificationApplicationService.decide(id, staffId(), {
            version: (await verificationApplicationService.byId(id)).version,
            decision: "reject",
            reason: "Name on the licence differs from the profile.",
        });
        expect(decision.status).toBe("rejected");

        const events = await AuditEventModel.find({
            event: { $in: Object.keys(audit_event_metadata) as AuditEvent[] },
        }).exec();
        const vetting = events.filter((event) => event.event.startsWith("verification."));
        expect(vetting.length).toBeGreaterThan(0);

        for (const event of vetting) {
            const allowed = audit_event_metadata[event.event as AuditEvent] as readonly string[];
            const stored = Object.keys(event.metadata ?? {});
            const outside = stored.filter((key) => !allowed.includes(key));
            expect(
                outside,
                `${event.event} stored metadata outside its allow-list: ${outside.join(", ")}`,
            ).toEqual([]);
        }

        // The decision event carries the audit facts the owner asked for (X-AUTH-03 (3)).
        const decided = vetting.find((event) => event.event === "verification.decided");
        expect(decided?.metadata).toMatchObject({
            decision: "reject",
            fromStatus: "review",
            toStatus: "rejected",
            fromTier: "listed",
            toTier: "listed",
        });
        expect(String(decided?.metadata?.reason)).toMatch(/licence/);
    });

    it("records the agency's own submissions as verification.applied", async () => {
        const { id, token } = await openApplication();
        await request(app)
            .post(`${prefix}/profile/verification/apply`)
            .set(auth(token))
            .send({})
            .expect(200);
        expect(id).toBeTruthy();

        const applied = await AuditEventModel.find({ event: "verification.applied" }).exec();
        expect(applied.length).toBeGreaterThanOrEqual(2); // one on open, one on submit
        for (const event of applied) {
            expect(event.metadata).toMatchObject({ fromStatus: expect.any(String) });
        }
    });
});
