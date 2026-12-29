import type { Express } from "express";
import type { ClientSession } from "mongoose";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AuditEventModel } from "@shared/audit/audit.model.js";
import { OutboxModel } from "@shared/outbox/outbox.model.js";
import { StaffLoginAttemptModel } from "@modules/staff-auth/models/staff-login-attempt.model.js";
import { StaffModel } from "@modules/staff-auth/models/staff.model.js";
import { StaffSessionModel } from "@modules/staff-auth/models/staff-session.model.js";
import { StaffTokenModel } from "@modules/staff-auth/models/staff-token.model.js";
import { staffRepository } from "@modules/staff-auth/repositories/staff.repository.js";
import type { StaffRole } from "@modules/staff-auth/constants/staff-auth.constants.js";
import { UserModel } from "@modules/user-auth/models/user.model.js";
import { UserRoleModel } from "@modules/user-auth/models/user-role.model.js";
import { UserSessionModel } from "@modules/user-auth/models/user-session.model.js";
import { UserNotificationModel } from "@modules/notifications/models/user-notification.model.js";
import { ChangeRequestModel } from "@modules/delivery/models/change-request.model.js";
import { DisputeModel } from "@modules/delivery/models/dispute.model.js";
import { MilestoneModel } from "@modules/delivery/models/milestone.model.js";
import { ReviewModel } from "@modules/delivery/models/review.model.js";
import { changeRequestService } from "@modules/delivery/services/change-request.service.js";
import { disputeService } from "@modules/delivery/services/dispute.service.js";
import { reviewModerationService } from "@modules/delivery/services/review-moderation.service.js";
import { withTransaction } from "@shared/database/transaction.js";
import { BidModel } from "@modules/marketplace/models/bid.model.js";
import { FlagModel } from "@modules/marketplace/models/flag.model.js";
import { NdaAcceptanceModel } from "@modules/marketplace/models/nda-acceptance.model.js";
import { ProjectModel } from "@modules/marketplace/models/project.model.js";
import { AgencyProfileModel } from "@modules/profile/models/agency-profile.model.js";
import { hashPassword } from "@shared/security/password.service.js";
import { connectIsolatedDb } from "./helpers.js";
import { driveOutbox } from "./outbox-drive.js";

/**
 * P6 marketplace moderation and sponsorship against a real replica set: the state machines (reversible hold and
 * hide, final remove), permissions, audit, idempotent replay, the flag suspension in one transaction, the
 * sponsorship eligibility gate, and the in-app notice that never carries the staff reason.
 */
const bff_secret = "test-bff-secret-0123456789-abcdefghijkl";
const password = "Staff@123456";
const prefix = "/api/v1/staff";

let app: Express;
let cleanup: () => Promise<void>;
let ip = 0;
let seq = 0;

beforeAll(async () => {
    cleanup = await connectIsolatedDb("delivery");
    await Promise.all([
        AuditEventModel.init(),
        OutboxModel.init(),
        StaffModel.init(),
        StaffSessionModel.init(),
        StaffTokenModel.init(),
        StaffLoginAttemptModel.init(),
        UserModel.init(),
        UserRoleModel.init(),
        UserSessionModel.init(),
        UserNotificationModel.init(),
        ProjectModel.init(),
        BidModel.init(),
        FlagModel.init(),
        NdaAcceptanceModel.init(),
        ChangeRequestModel.init(),
        DisputeModel.init(),
        MilestoneModel.init(),
        ReviewModel.init(),
    ]);
    const { AppFactory } = await import("@app");
    app = AppFactory.create({ rateLimit: false });
});

afterAll(async () => {
    await cleanup();
});

const bff = () => ({
    "x-staff-bff-key": bff_secret,
    "x-staff-client-ip": `10.9.${Math.floor(++ip / 250)}.${(ip % 250) + 1}`,
});
const key = (): string => `6f1b3c4d-2222-4333-8444-${String(++seq).padStart(12, "0")}`;

const staffToken = async (role: StaffRole): Promise<string> => {
    const email = `mkt${++seq}@example.test`;
    await staffRepository.create({
        email,
        role,
        status: "active",
        passwordHash: await hashPassword(password),
    });
    const res = await request(app)
        .post(`${prefix}/auth/login`)
        .set(bff())
        .send({ email, password });
    expect(res.status).toBe(200);
    return res.body.data.token as string;
};
const as = (token: string, withKey = false) => ({
    ...bff(),
    authorization: `Bearer ${token}`,
    ...(withKey ? { "idempotency-key": key() } : {}),
});

const customer = async (role: "client" | "agency", name: string) => {
    const user = await UserModel.create({
        email: `mk${++seq}@example.com`,
        name,
        status: "active",
        passwordHash: await hashPassword(password),
        termsVersion: "draft-1",
        termsAcceptedAt: new Date(),
        emailVerifiedAt: new Date(),
    });
    await UserRoleModel.create({ userId: user._id, role });
    if (role === "agency") {
        await AgencyProfileModel.create({
            userId: user._id,
            slug: `agency-${seq}`,
            agencyName: name,
            tier: "listed",
        });
    }
    return user;
};

const setup = async () => {
    const client = await customer("client", "Client Co");
    const agency = await customer("agency", "Delivery Studio");
    const project = await ProjectModel.create({
        clientId: client._id,
        agencyId: agency._id,
        title: "Logistics portal",
        budgetMinor: 100_000_000,
        status: "published",
    });
    const milestone = await MilestoneModel.create({
        projectId: project._id,
        number: 1,
        scope: "Tracking MVP",
        amountMinor: 30_000_000,
        state: "submitted",
        submittedAt: new Date(),
        fundId: "FND-1",
        via: "bKash",
        fundedAt: new Date(),
    });
    return { client, agency, project, milestone };
};

const post = (token: string, path: string, body: object = {}) =>
    request(app).post(`${prefix}${path}`).set(as(token, true)).send(body);
const inTx = <T>(work: (s: ClientSession) => Promise<T>) => withTransaction(work);

describe("change requests (P7 D-01…D-03)", () => {
    it("lets staff note and nudge, never decide, and limits nudges to one a day", async () => {
        const admin = await staffToken("admin");
        const { client, project } = await setup();
        const id = await inTx((s) =>
            changeRequestService.raise(
                {
                    projectId: project.id,
                    by: "client",
                    byId: client.id,
                    request: "Live GPS every 5 s",
                    costMinor: 5_800_000,
                    weeks: 3,
                },
                s,
            ),
        );
        const note = await post(admin, `/change-requests/${id}/notes`, {
            text: "Client called, urgent",
        });
        expect(note.status).toBe(200);
        expect(note.body.data.requests[0].notes[0].text).toBe("Client called, urgent");
        expect((await post(admin, `/change-requests/${id}/notes`, { text: "x" })).status).toBe(400);
        // The canonical field is `text`; the CRM-style `note` alias is not accepted.
        expect(
            (await post(admin, `/change-requests/${id}/notes`, { note: "Wrong field" })).status,
        ).toBe(400);
        expect((await post(admin, `/change-requests/${id}/notes`, { text: "   " })).status).toBe(
            400,
        );
        const finance = await staffToken("finance");
        expect(
            (await post(finance, `/change-requests/${id}/notes`, { text: "No permission" })).status,
        ).toBe(403);
        const audit = await AuditEventModel.findOne({
            event: "delivery.change_note_added",
            "metadata.length": "Client called, urgent".length,
        }).lean();
        expect(audit).not.toBeNull();
        expect(audit?.targetType).toBe("change_request");

        expect((await post(admin, `/change-requests/${id}/nudge`)).status).toBe(200);
        const again = await post(admin, `/change-requests/${id}/nudge`);
        expect(again.status).toBe(409);
        expect(again.body.error?.message ?? again.body.message).toMatch(/hour/);

        await driveOutbox();
        const agency = await ProjectModel.findById(project._id);
        const notes = await UserNotificationModel.find({ userId: agency?.agencyId });
        expect(notes.map((n) => n.kind)).toEqual(["delivery.change_nudged"]);
        const support = await staffToken("analyst");
        expect((await request(app).get(`${prefix}/change-requests`).set(as(support))).status).toBe(
            403,
        );
    });

    it("is decided only by the other party, once, and approval opens the next scope version", async () => {
        const { client, agency, project } = await setup();
        const id = await inTx((s) =>
            changeRequestService.raise(
                {
                    projectId: project.id,
                    by: "client",
                    byId: client.id,
                    request: "Add Bangla",
                    costMinor: 1_000_000,
                    weeks: 1,
                },
                s,
            ),
        );
        await expect(
            inTx((s) => changeRequestService.decide(client.id, id, true, s)),
        ).rejects.toThrow(/other party/);
        await inTx((s) => changeRequestService.decide(agency.id, id, true, s));
        expect((await ProjectModel.findById(project._id))?.scopeVersion).toBe(2);
        await expect(
            inTx((s) => changeRequestService.decide(agency.id, id, false, s)),
        ).rejects.toThrow(/already decided/);
    });
});

describe("disputes (P7 D-04…D-09)", () => {
    it("freezes the milestone, takes one question at a time, and decides once without moving money", async () => {
        const admin = await staffToken("admin");
        const { client, agency, project, milestone } = await setup();
        const id = await inTx((s) =>
            disputeService.open(
                {
                    milestoneId: milestone.id,
                    by: "client",
                    byId: client.id,
                    title: "Reports are missing",
                    statement: "Half the reports are not there",
                },
                s,
            ),
        );
        expect((await MilestoneModel.findById(milestone._id))?.disputed).toBe(true);
        await expect(
            inTx((s) =>
                disputeService.open(
                    {
                        milestoneId: milestone.id,
                        by: "agency",
                        byId: agency.id,
                        title: "Again",
                        statement: "x",
                    },
                    s,
                ),
            ),
        ).rejects.toThrow(/already has a dispute/);

        const ask = await post(admin, `/disputes/${id}/ask`, {
            who: "agency",
            question: "Send the signed acceptance sheet",
        });
        expect(ask.status).toBe(200);
        expect(ask.body.data.disputes[0]).toMatchObject({
            status: "info",
            fundId: "FND-1",
            amountMinor: 30_000_000,
        });
        expect(
            (
                await post(admin, `/disputes/${id}/ask`, {
                    who: "client",
                    question: "Another question please",
                })
            ).status,
        ).toBe(409);
        await inTx((s) => disputeService.answer(agency.id, id, "Here is the sheet", s));
        expect((await DisputeModel.findById(id))?.status).toBe("open");

        const before = await OutboxModel.countDocuments({ type: "dispute.decided" });
        expect(
            (
                await post(admin, `/disputes/${id}/decide`, {
                    kind: "split",
                    agencyPercent: 99,
                    reason: "Both sides share the blame here",
                })
            ).status,
        ).toBe(400);
        expect(
            (await post(admin, `/disputes/${id}/decide`, { kind: "refund", reason: "short" }))
                .status,
        ).toBe(400);
        const decided = await post(admin, `/disputes/${id}/decide`, {
            kind: "split",
            agencyPercent: 60,
            reason: "Both sides share the blame here",
        });
        expect(decided.status).toBe(200);
        expect(decided.body.data.disputes[0].outcome).toMatchObject({
            kind: "split",
            agencyPercent: 60,
        });

        const m = await MilestoneModel.findById(milestone._id);
        expect(m).toMatchObject({ disputed: false, result: "split", state: "submitted" });
        const events = await OutboxModel.find({ type: "dispute.decided" });
        expect(events).toHaveLength(before + 1);
        expect(events[0]?.payload).toEqual({
            disputeId: id,
            milestoneId: milestone.id,
            fundId: "FND-1",
            kind: "split",
            agencyPercent: 60,
        });
        expect(JSON.stringify(events[0]?.payload)).not.toContain("blame");
        // No ledger or fund write exists in this phase: the decision only records and emits.
        expect(
            (
                await post(admin, `/disputes/${id}/decide`, {
                    kind: "release",
                    reason: "Changed my mind about it",
                })
            ).status,
        ).toBe(409);

        await driveOutbox();
        for (const user of [project.clientId, project.agencyId]) {
            const notes = await UserNotificationModel.find({
                userId: user,
                kind: "dispute.decided",
            });
            expect(notes).toHaveLength(1);
            expect(JSON.stringify(notes)).not.toContain("blame");
        }
    });

    it("approves the milestone on a release and refuses a dispute on an unfunded or unsubmitted milestone", async () => {
        const admin = await staffToken("admin");
        const { client, milestone } = await setup();
        const id = await inTx((s) =>
            disputeService.open(
                {
                    milestoneId: milestone.id,
                    by: "client",
                    byId: client.id,
                    title: "Late",
                    statement: "It is late",
                },
                s,
            ),
        );
        await post(admin, `/disputes/${id}/decide`, {
            kind: "release",
            reason: "Work matches the locked scope exactly",
        });
        expect(await MilestoneModel.findById(milestone._id)).toMatchObject({
            state: "approved",
            disputed: false,
        });

        const other = await setup();
        await MilestoneModel.updateOne({ _id: other.milestone._id }, { fundId: null });
        await expect(
            inTx((s) =>
                disputeService.open(
                    {
                        milestoneId: other.milestone.id,
                        by: "client",
                        byId: other.client.id,
                        title: "x",
                        statement: "x",
                    },
                    s,
                ),
            ),
        ).rejects.toThrow(/funded/);
    });
});

describe("review moderation (P7 D-10…D-11)", () => {
    const review = async () => {
        const ctx = await setup();
        await MilestoneModel.updateOne({ _id: ctx.milestone._id }, { state: "approved" });
        const id = await inTx((s) =>
            reviewModerationService.submit(
                {
                    projectId: ctx.project.id,
                    clientId: ctx.client.id,
                    stars: 5,
                    text: "Great delivery",
                },
                s,
            ),
        );
        return { ...ctx, id };
    };

    it("starts pending, is published by staff, and can be hidden, restored and removed only after hiding", async () => {
        const admin = await staffToken("support");
        const { id, agency } = await review();
        const snap = await request(app).get(`${prefix}/marketplace/moderation`).set(as(admin));
        expect(snap.body.data.reviews[0]).toMatchObject({
            id,
            status: "pending",
            agency: "Delivery Studio",
            stars: 5,
        });

        expect((await post(admin, `/marketplace/reviews/${id}/remove`)).status).toBe(409);
        expect((await post(admin, `/marketplace/reviews/${id}/publish`)).status).toBe(200);
        expect((await post(admin, `/marketplace/reviews/${id}/publish`)).status).toBe(409);
        expect(
            (await post(admin, `/marketplace/reviews/${id}/hide`, { reason: "no" })).status,
        ).toBe(400);
        expect(
            (
                await post(admin, `/marketplace/reviews/${id}/hide`, {
                    reason: "Contains a phone number",
                })
            ).status,
        ).toBe(200);
        expect((await post(admin, `/marketplace/reviews/${id}/restore`)).status).toBe(200);
        expect((await ReviewModel.findById(id))?.status).toBe("published");
        await post(admin, `/marketplace/reviews/${id}/hide`, { reason: "Contains a phone number" });
        expect((await post(admin, `/marketplace/reviews/${id}/remove`)).status).toBe(200);
        expect((await post(admin, `/marketplace/reviews/${id}/restore`)).status).toBe(409);

        await driveOutbox();
        const notes = await UserNotificationModel.find({ userId: agency._id });
        expect(notes.map((n) => n.kind)).toEqual(["review.published"]);
    });

    it("accepts a review only from the hiring client, after completion, once", async () => {
        const { project, client, agency } = await setup();
        await expect(
            inTx((s) =>
                reviewModerationService.submit(
                    { projectId: project.id, clientId: client.id, stars: 4, text: "Too early" },
                    s,
                ),
            ),
        ).rejects.toThrow(/completed project/);
        await ProjectModel.updateOne({ _id: project._id }, { status: "closed" });
        await expect(
            inTx((s) =>
                reviewModerationService.submit(
                    { projectId: project.id, clientId: agency.id, stars: 4, text: "Not mine" },
                    s,
                ),
            ),
        ).rejects.toThrow(/hired/);
        await inTx((s) =>
            reviewModerationService.submit(
                { projectId: project.id, clientId: client.id, stars: 4, text: "Fine work" },
                s,
            ),
        );
        await expect(
            inTx((s) =>
                reviewModerationService.submit(
                    { projectId: project.id, clientId: client.id, stars: 5, text: "Again" },
                    s,
                ),
            ),
        ).rejects.toThrow(/already reviewed/);
    });
});
