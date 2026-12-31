import type { Express } from "express";
import { Types } from "mongoose";
import request from "supertest";
import { driveOutbox } from "./outbox-drive.js";
import { OutboxModel } from "@shared/outbox/outbox.model.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AuditEventModel } from "@shared/audit/audit.model.js";
import { MediaModel } from "@modules/media/models/media.model.js";
import { StaffLoginAttemptModel } from "@modules/staff-auth/models/staff-login-attempt.model.js";
import { StaffModel } from "@modules/staff-auth/models/staff.model.js";
import { StaffSessionModel } from "@modules/staff-auth/models/staff-session.model.js";
import { StaffTokenModel } from "@modules/staff-auth/models/staff-token.model.js";
import { staffRepository } from "@modules/staff-auth/repositories/staff.repository.js";
import type { StaffRole } from "@modules/staff-auth/constants/staff-auth.constants.js";
import { UserModel, type UserDoc } from "@modules/user-auth/models/user.model.js";
import { UserRoleModel } from "@modules/user-auth/models/user-role.model.js";
import { UserSessionModel } from "@modules/user-auth/models/user-session.model.js";
import { AgencyProfileModel } from "@modules/profile/models/agency-profile.model.js";
import { AgencyMemberModel } from "@modules/profile/models/agency-member.model.js";
import { AgencyPortfolioItemModel } from "@modules/profile/models/portfolio-item.model.js";
import { VerificationApplicationModel } from "@modules/verification/models/verification-application.model.js";
import { VerificationNoteModel } from "@modules/verification/models/verification-note.model.js";
import { VerificationRuleModel } from "@modules/verification/models/verification-rule.model.js";
import { verificationApplicationService } from "@modules/verification/services/verification-application.service.js";
import { hashPassword } from "@shared/security/password.service.js";
import { connectIsolatedDb } from "./helpers.js";

/**
 * Staff vetting endpoints (M8-T05) against a real MongoDB replica set.
 *
 * What is proved here is the part an admin screen depends on and a unit test cannot show: `vet` really guards
 * every route, the queue pages with a cursor instead of offset drift, a replayed mutation is applied once, and
 * a rule change is a versioned, audited decision rather than a mutable setting.
 */

const staff_bff_secret = "test-bff-secret-0123456789-abcdefghijkl";
const user_bff_secret = "test-user-bff-secret-0123456789-abcdefgh";
const staff_password = "Staff@123456";
const password = "Agency@123456";
const prefix = "/api/v1/staff";
const customer_prefix = "/api/v1/auth";

let app: Express;
let cleanup: () => Promise<void>;
let ipCounter = 0;
let sequence = 0;

beforeAll(async () => {
    cleanup = await connectIsolatedDb("verification-staff");
    await Promise.all([
        OutboxModel.init(),
        AuditEventModel.init(),
        MediaModel.init(),
        StaffModel.init(),
        StaffSessionModel.init(),
        StaffTokenModel.init(),
        StaffLoginAttemptModel.init(),
        UserModel.init(),
        UserRoleModel.init(),
        UserSessionModel.init(),
        AgencyProfileModel.init(),
        AgencyMemberModel.init(),
        AgencyPortfolioItemModel.init(),
        VerificationApplicationModel.init(),
        VerificationNoteModel.init(),
        VerificationRuleModel.init(),
    ]);
    const { AppFactory } = await import("@app");
    app = AppFactory.create({ rateLimit: false });
});

afterAll(async () => {
    await cleanup();
});

const bff = () => ({
    "x-staff-bff-key": staff_bff_secret,
    "x-staff-client-ip": `10.9.${Math.floor(++ipCounter / 250)}.${(ipCounter % 250) + 1}`,
});

const staffAuth = (token: string) => ({ ...bff(), authorization: `Bearer ${token}` });

const seedStaff = async (email: string, role: StaffRole): Promise<string> => {
    await staffRepository.create({
        email,
        role,
        status: "active",
        passwordHash: await hashPassword(staff_password),
    });
    const res = await request(app)
        .post(`${prefix}/auth/login`)
        .set(bff())
        .send({ email, password: staff_password });
    expect(res.status).toBe(200);
    return res.body.data.token as string;
};

const seedAgencyApplication = async (
    name: string,
    minimumProjectMinor?: number,
): Promise<{ user: UserDoc; applicationId: string }> => {
    sequence += 1;
    const user = await UserModel.create({
        email: `staffvet${sequence}@example.com`,
        name: `Staff vet ${sequence}`,
        status: "active",
        passwordHash: await hashPassword(password),
        termsVersion: "draft-1",
        termsAcceptedAt: new Date(),
        emailVerifiedAt: new Date(),
    });
    await UserRoleModel.create({ userId: user._id, role: "agency" });
    const signedIn = await request(app)
        .post(`${customer_prefix}/login`)
        .set({ "x-user-bff-key": user_bff_secret })
        .send({ email: user.email, password });
    const token = signedIn.body.data.token as string;

    await request(app)
        .patch(`${customer_prefix}/profile/agency`)
        .set({ "x-user-bff-key": user_bff_secret, authorization: `Bearer ${token}` })
        .send({
            agencyName: name,
            ...(minimumProjectMinor !== undefined && { minimumProjectMinor }),
        })
        .expect(200);
    await request(app)
        .post(`${customer_prefix}/profile/agency/portfolio`)
        .set({ "x-user-bff-key": user_bff_secret, authorization: `Bearer ${token}` })
        .send({ title: "Reporting tool for a distributor" })
        .expect(200);

    const media = await MediaModel.create({
        publicId: `staff/${sequence}`,
        url: `https://res.cloudinary.com/demo/staff/${sequence}.pdf`,
        scope: "verification",
        resourceType: "raw",
        format: "pdf",
        bytes: 512,
        status: "active",
        ownerId: user._id,
    });
    const attached = await request(app)
        .post(`${customer_prefix}/profile/verification/documents`)
        .set({ "x-user-bff-key": user_bff_secret, authorization: `Bearer ${token}` })
        .send({ mediaId: media._id.toString() })
        .expect(200);

    return { user, applicationId: attached.body.data.id as string };
};

const key = (): string => `6f1b3c4d-1111-4222-8333-${String(++sequence).padStart(12, "0")}`;

describe("staff vetting endpoints (M8-T05)", () => {
    it("guards every route with `vet`, and refuses a customer token entirely", async () => {
        const analyst = await seedStaff("analyst.vet@example.test", "analyst");
        const support = await seedStaff("support.vet@example.test", "support");
        const { applicationId } = await seedAgencyApplication("Guarded Studio");

        const list = await request(app)
            .get(`${prefix}/verification/applications`)
            .set(staffAuth(analyst));
        expect(list.status).toBe(200);

        const refused = await request(app)
            .get(`${prefix}/verification/applications`)
            .set(staffAuth(support));
        expect(refused.status).toBe(403);

        const decide = await request(app)
            .post(`${prefix}/verification/applications/${applicationId}/decision`)
            .set({ ...staffAuth(support), "idempotency-key": key() })
            .send({ version: 1, decision: "reject", reason: "Support may not decide vetting." });
        expect(decide.status).toBe(403);

        const customerToken = await request(app)
            .post(`${customer_prefix}/login`)
            .set({ "x-user-bff-key": user_bff_secret })
            .send({ email: "staffvet1@example.com", password })
            .then((res) => res.body.data.token as string);
        const mixed = await request(app)
            .get(`${prefix}/verification/applications`)
            .set({ ...bff(), authorization: `Bearer ${customerToken}` });
        expect(mixed.status).toBe(401);
    });

    it("pages the queue with a cursor, filters by status, and searches by agency name", async () => {
        const analyst = await seedStaff("analyst.page@example.test", "analyst");
        await seedAgencyApplication("Cursor Alpha Studio");
        await seedAgencyApplication("Cursor Beta Studio");
        await seedAgencyApplication("Cursor Gamma Studio");

        const first = await request(app)
            .get(`${prefix}/verification/applications?limit=1&order=asc`)
            .set(staffAuth(analyst))
            .expect(200);
        expect(first.body.data.items).toHaveLength(1);
        expect(first.body.data.meta.hasNext).toBe(true);

        const second = await request(app)
            .get(
                `${prefix}/verification/applications?limit=1&order=asc&cursor=${first.body.data.meta.cursor}`,
            )
            .set(staffAuth(analyst))
            .expect(200);
        expect(second.body.data.items[0].id).not.toBe(first.body.data.items[0].id);

        const searched = await request(app)
            .get(`${prefix}/verification/applications?q=Cursor%20Beta`)
            .set(staffAuth(analyst))
            .expect(200);
        expect(searched.body.data.items).toHaveLength(1);
        expect(searched.body.data.items[0].agencyName).toBe("Cursor Beta Studio");

        const filtered = await request(app)
            .get(`${prefix}/verification/applications?status=verified`)
            .set(staffAuth(analyst))
            .expect(200);
        expect(filtered.body.data.items).toHaveLength(0);
    });

    it("returns the application with its evidence and note history", async () => {
        const analyst = await seedStaff("analyst.detail@example.test", "analyst");
        const { applicationId } = await seedAgencyApplication("Detail Studio", 1_500_000);

        const detail = await request(app)
            .get(`${prefix}/verification/applications/${applicationId}`)
            .set(staffAuth(analyst))
            .expect(200);
        expect(detail.body.data).toMatchObject({
            status: "new",
            agencyName: "Detail Studio",
            minimumProjectMinor: 1_500_000,
            notes: [],
        });
        expect(detail.body.data.documents).toHaveLength(1);
        expect(detail.body.data.checks).toHaveLength(7);
    });

    it("applies a replayed note once and audits it", async () => {
        const analyst = await seedStaff("analyst.note@example.test", "analyst");
        const { applicationId } = await seedAgencyApplication("Note Studio");
        const idempotencyKey = key();

        const body = { text: "Trade licence looks current; portfolio is thin." };
        const first = await request(app)
            .post(`${prefix}/verification/applications/${applicationId}/notes`)
            .set({ ...staffAuth(analyst), "idempotency-key": idempotencyKey })
            .send(body);
        expect(first.status).toBe(201);

        const replay = await request(app)
            .post(`${prefix}/verification/applications/${applicationId}/notes`)
            .set({ ...staffAuth(analyst), "idempotency-key": idempotencyKey })
            .send(body);
        expect(replay.status).toBe(201);
        expect(replay.body.data.id).toBe(first.body.data.id);

        const stored = await VerificationNoteModel.countDocuments({
            applicationId: new Types.ObjectId(applicationId),
        }).exec();
        expect(stored).toBe(1);

        const events = await AuditEventModel.find({ event: "verification.note_added" }).exec();
        expect(events.length).toBe(1);

        const list = await request(app)
            .get(`${prefix}/verification/applications/${applicationId}/notes`)
            .set(staffAuth(analyst))
            .expect(200);
        expect(list.body.data.notes).toHaveLength(1);
    });

    it("decides through the endpoint, and a replayed decision is not applied twice", async () => {
        const analyst = await seedStaff("analyst.decide@example.test", "analyst");
        const { applicationId } = await seedAgencyApplication("Decision Studio");
        const application = await VerificationApplicationModel.findById(applicationId).exec();
        const idempotencyKey = key();

        const decision = {
            version: application?.version as number,
            decision: "reject",
            reason: "The trade licence does not match the registered name.",
        };
        const first = await request(app)
            .post(`${prefix}/verification/applications/${applicationId}/decision`)
            .set({ ...staffAuth(analyst), "idempotency-key": idempotencyKey })
            .send(decision);
        expect(first.status).toBe(200);
        expect(first.body.data.status).toBe("rejected");

        const replay = await request(app)
            .post(`${prefix}/verification/applications/${applicationId}/decision`)
            .set({ ...staffAuth(analyst), "idempotency-key": idempotencyKey })
            .send(decision);
        expect(replay.status).toBe(200);
        expect(replay.body.data.status).toBe("rejected");

        const again = await request(app)
            .post(`${prefix}/verification/applications/${applicationId}/decision`)
            .set({ ...staffAuth(analyst), "idempotency-key": key() })
            .send({ ...decision, version: first.body.data.version });
        expect([404, 409]).toContain(again.status);

        // M8-T07: one decision event in the outbox, with ids only (the reason stays in the audit log).
        const events = await OutboxModel.find({
            type: "verification.decided",
            aggregateId: applicationId,
        }).lean();
        expect(events).toHaveLength(1);
        expect(events[0]?.payload).toMatchObject({ decision: "reject", status: "rejected" });
        expect(JSON.stringify(events[0]?.payload)).not.toContain("trade licence");
    });

    it("tells the agency in its own bell once, and nobody else", async () => {
        const analyst = await seedStaff("analyst.bell@example.test", "analyst");
        const { user, applicationId } = await seedAgencyApplication("Bell Studio");
        const other = await seedAgencyApplication("Other Bell Studio");
        const application = await VerificationApplicationModel.findById(applicationId).exec();
        await request(app)
            .post(`${prefix}/verification/applications/${applicationId}/decision`)
            .set({ ...staffAuth(analyst), "idempotency-key": key() })
            .send({
                version: application?.version as number,
                decision: "reject",
                reason: "The trade licence does not match the registered name.",
            })
            .expect(200);

        // Deliver twice: the second pass must not add a second row.
        await driveOutbox();
        await driveOutbox();

        const login = async (email: string) =>
            (
                await request(app)
                    .post(`${customer_prefix}/login`)
                    .set({ "x-user-bff-key": user_bff_secret })
                    .send({ email, password })
            ).body.data.token as string;
        const mine = await login(user.email);
        const feed = await request(app)
            .get(`${customer_prefix}/notifications`)
            .set({ "x-user-bff-key": user_bff_secret, authorization: `Bearer ${mine}` })
            .expect(200);
        expect(feed.body.data.unreadCount).toBe(1);
        expect(feed.body.data.items[0]).toMatchObject({
            kind: "verification.decided",
            title: "Your verification was not approved",
            read: false,
        });
        // The reason stays behind the link; the bell never carries it.
        expect(JSON.stringify(feed.body.data)).not.toContain("trade licence");

        const theirs = await login(other.user.email);
        const empty = await request(app)
            .get(`${customer_prefix}/notifications`)
            .set({ "x-user-bff-key": user_bff_secret, authorization: `Bearer ${theirs}` })
            .expect(200);
        expect(empty.body.data.items).toEqual([]);
        await request(app)
            .patch(`${customer_prefix}/notifications/${feed.body.data.items[0].id}/read`)
            .set({ "x-user-bff-key": user_bff_secret, authorization: `Bearer ${theirs}` })
            .expect(404);

        const read = await request(app)
            .patch(`${customer_prefix}/notifications/${feed.body.data.items[0].id}/read`)
            .set({ "x-user-bff-key": user_bff_secret, authorization: `Bearer ${mine}` })
            .expect(200);
        expect(read.body.data.unreadCount).toBe(0);
        await request(app).get(`${customer_prefix}/notifications`).expect(401);
    });

    it("records a reference verdict, and refuses the references check too early", async () => {
        const analyst = await seedStaff("analyst.refs@example.test", "analyst");
        const { applicationId } = await seedAgencyApplication("References Studio");

        const added = await request(app)
            .post(`${prefix}/verification/applications/${applicationId}/references`)
            .set({ ...staffAuth(analyst), "idempotency-key": key() })
            .send({ name: "Rina Chowdhury", company: "Agro Trading" });
        expect(added.status).toBe(200);
        expect(added.body.data.references).toHaveLength(1);

        const tooEarly = await request(app)
            .patch(`${prefix}/verification/applications/${applicationId}`)
            .set({ ...staffAuth(analyst), "idempotency-key": key() })
            .send({ version: added.body.data.version, checks: { refs: 1 } });
        expect(tooEarly.status).toBe(400);

        const verdict = await request(app)
            .patch(`${prefix}/verification/applications/${applicationId}/references/0`)
            .set({ ...staffAuth(analyst), "idempotency-key": key() })
            .send({ version: added.body.data.version, status: "verified", note: "Spoke to Rina." });
        expect(verdict.status).toBe(200);
        expect(verdict.body.data.references[0]).toMatchObject({
            status: "verified",
            statusLabel: "Verified",
        });
    });

    it("reviews a document, requiring a reason to reject it", async () => {
        const analyst = await seedStaff("analyst.docs@example.test", "analyst");
        const support = await seedStaff("support.docs@example.test", "support");
        const { applicationId } = await seedAgencyApplication("Documents Studio");
        const application = await VerificationApplicationModel.findById(applicationId).exec();
        const mediaId = application?.documents[0]?.mediaId.toString() as string;
        const version = application?.version as number;
        const reviewPath = `${prefix}/verification/applications/${applicationId}/documents/${mediaId}/review`;

        const wrongSpelling = await request(app)
            .post(reviewPath)
            .set({ ...staffAuth(analyst), "idempotency-key": key() })
            .send({ version, mediaId, decision: "accepted" });
        expect(wrongSpelling.status).toBe(400);

        const refused = await request(app)
            .post(reviewPath)
            .set({ ...staffAuth(analyst), "idempotency-key": key() })
            .send({ version, mediaId, decision: "reject" });
        expect(refused.status).toBe(400);

        const forbidden = await request(app)
            .post(reviewPath)
            .set({ ...staffAuth(support), "idempotency-key": key() })
            .send({ version, mediaId, decision: "accept" });
        expect(forbidden.status).toBe(403);

        const accepted = await request(app)
            .post(reviewPath)
            .set({ ...staffAuth(analyst), "idempotency-key": key() })
            .send({ version, mediaId, decision: "accept" });
        expect(accepted.status).toBe(200);
        expect(accepted.body.data.documents[0].status).toBe("accepted");

        const audit = await AuditEventModel.findOne({
            event: "verification.check_changed",
            "metadata.changedFields": `documents.${mediaId}`,
        }).lean();
        expect(audit).not.toBeNull();
        expect(audit?.targetType).toBe("user");

        const stale = await request(app)
            .post(reviewPath)
            .set({ ...staffAuth(analyst), "idempotency-key": key() })
            .send({
                version,
                mediaId,
                decision: "reject",
                note: "Second opinion on the same copy.",
            });
        expect(stale.status).toBe(409);

        const rejected = await request(app)
            .post(reviewPath)
            .set({ ...staffAuth(analyst), "idempotency-key": key() })
            .send({
                version: accepted.body.data.version,
                mediaId,
                decision: "reject",
                note: "The trade licence page is cut off.",
            });
        expect(rejected.status).toBe(200);
        expect(rejected.body.data.documents[0]).toMatchObject({
            status: "rejected",
            reviewNote: "The trade licence page is cut off.",
        });
    });

    it("answers eligibility rules with the default, then versions and audits a change", async () => {
        const analyst = await seedStaff("analyst.rules@example.test", "analyst");

        const initial = await request(app)
            .get(`${prefix}/verification/rules`)
            .set(staffAuth(analyst))
            .expect(200);
        expect(initial.body.data.rules).toHaveLength(6);
        for (const rule of initial.body.data.rules) {
            expect(rule).toMatchObject({ mode: "warn", isDefault: true, version: 1 });
        }

        const changed = await request(app)
            .patch(`${prefix}/verification/rules/budget`)
            .set({ ...staffAuth(analyst), "idempotency-key": key() })
            .send({ version: 1, mode: "block" })
            .expect(200);
        expect(changed.body.data).toMatchObject({ key: "budget", mode: "block", version: 2 });

        const stale = await request(app)
            .patch(`${prefix}/verification/rules/budget`)
            .set({ ...staffAuth(analyst), "idempotency-key": key() })
            .send({ version: 1, mode: "off" });
        expect(stale.status).toBe(409);

        const after = await request(app)
            .get(`${prefix}/verification/rules`)
            .set(staffAuth(analyst))
            .expect(200);
        const budget = after.body.data.rules.find((rule: { key: string }) => rule.key === "budget");
        expect(budget).toMatchObject({ mode: "block", isDefault: false, version: 2 });

        const audited = await AuditEventModel.findOne({
            event: "verification.rule_changed",
        }).exec();
        expect(audited?.metadata).toMatchObject({
            key: "budget",
            fromMode: "warn",
            toMode: "block",
        });
    });

    it("assigns an open application to a staff member, and refuses a stranger or a decided one", async () => {
        const analyst = await seedStaff("analyst.assign@example.test", "analyst");
        await seedStaff("admin.assign@example.test", "admin");
        const { applicationId } = await seedAgencyApplication("Assignable Studio");
        const assignee = await StaffModel.findOne({ email: "admin.assign@example.test" })
            .select({ _id: 1 })
            .lean()
            .exec();

        // The queue carries the roster the assignee picker reads.
        const list = await request(app)
            .get(`${prefix}/verification/applications`)
            .set(staffAuth(analyst))
            .expect(200);
        expect(list.body.data.staff.map((member: { id: string }) => member.id)).toContain(
            assignee!._id.toString(),
        );

        const assigned = await request(app)
            .post(`${prefix}/verification/applications/${applicationId}/assignee`)
            .set(staffAuth(analyst))
            .send({ assigneeId: assignee!._id.toString() })
            .expect(200);
        expect(assigned.body.data.assigneeId).toBe(assignee!._id.toString());

        const cleared = await request(app)
            .post(`${prefix}/verification/applications/${applicationId}/assignee`)
            .set(staffAuth(analyst))
            .send({ assigneeId: null })
            .expect(200);
        expect(cleared.body.data.assigneeId).toBeNull();

        const stranger = await request(app)
            .post(`${prefix}/verification/applications/${applicationId}/assignee`)
            .set(staffAuth(analyst))
            .send({ assigneeId: new Types.ObjectId().toString() });
        expect(stranger.status).toBe(404);

        await verificationApplicationService.decide(applicationId, assignee!._id.toString(), {
            version: cleared.body.data.version,
            decision: "reject",
            reason: "Incomplete evidence.",
        });
        const decided = await request(app)
            .post(`${prefix}/verification/applications/${applicationId}/assignee`)
            .set(staffAuth(analyst))
            .send({ assigneeId: assignee!._id.toString() });
        expect(decided.status).toBe(409);
    });

    it("counts the queue by status, including suspensions", async () => {
        const analyst = await seedStaff("analyst.summary@example.test", "analyst");
        const { applicationId } = await seedAgencyApplication("Summary Studio");
        const application = await VerificationApplicationModel.findById(applicationId).exec();
        await verificationApplicationService.decide(
            applicationId,
            new Types.ObjectId().toString(),
            {
                version: application?.version as number,
                decision: "suspend",
                reason: "Duplicate application from the same company.",
            },
        );

        const summary = await request(app)
            .get(`${prefix}/verification/summary`)
            .set(staffAuth(analyst))
            .expect(200);
        expect(summary.body.data.suspended).toBeGreaterThanOrEqual(1);
        expect(summary.body.data.rejected).toBeGreaterThanOrEqual(1);
    });
});
