import type { Express } from "express";
import { Types } from "mongoose";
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
import { VerificationApplicationModel } from "@modules/verification/models/verification-application.model.js";
import { verification_checks } from "@modules/profile/models/client-profile.model.js";
import { BidModel } from "@modules/marketplace/models/bid.model.js";
import { CampaignModel } from "@modules/marketplace/models/sponsorship-campaign.model.js";
import { FlagModel } from "@modules/marketplace/models/flag.model.js";
import { NdaAcceptanceModel } from "@modules/marketplace/models/nda-acceptance.model.js";
import { ProjectModel } from "@modules/marketplace/models/project.model.js";
import { MessageModel } from "@modules/messaging/models/message.model.js";
import { AgencyProfileModel } from "@modules/profile/models/agency-profile.model.js";
import { hashPassword } from "@shared/security/password.service.js";
import { sponsorshipService } from "@modules/marketplace/services/sponsorship.service.js";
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
    cleanup = await connectIsolatedDb("marketplace");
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
        MessageModel.init(),
        NdaAcceptanceModel.init(),
        CampaignModel.init(),
        VerificationApplicationModel.init(),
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
    const agency = await customer("agency", "Bid Studio");
    const project = await ProjectModel.create({
        clientId: client._id,
        title: "Distributor portal",
        budgetMinor: 50_000_000,
        status: "published",
        scope: ["Auth", "Reports"],
    });
    const bid = await BidModel.create({
        projectId: project._id,
        agencyId: agency._id,
        amountMinor: 40_000_000,
        weeks: 8,
        status: "shortlisted",
    });
    return { client, agency, project, bid };
};

const post = (token: string, path: string, body: object = {}) =>
    request(app).post(`${prefix}${path}`).set(as(token, true)).send(body);

describe("marketplace moderation (P6)", () => {
    it("holds a project reversibly, hides its bid from the client's view, and tells the client without the reason", async () => {
        const admin = await staffToken("admin");
        const { client, project } = await setup();

        const held = await post(admin, `/marketplace/projects/${project._id}/hold`, {
            reason: "Looks like an off-platform job offer",
        });
        expect(held.status).toBe(200);
        expect(
            held.body.data.projects.find((p: { id: string }) => p.id === project.id).status,
        ).toBe("held");

        const again = await post(admin, `/marketplace/projects/${project._id}/hold`, {
            reason: "Looks like an off-platform job offer",
        });
        expect(again.status).toBe(409);

        const released = await post(admin, `/marketplace/projects/${project._id}/release`);
        expect(released.status).toBe(200);
        expect((await ProjectModel.findById(project._id))?.status).toBe("published");

        await driveOutbox();
        const notes = await UserNotificationModel.find({ userId: client._id });
        expect(notes.map((n) => n.kind).sort()).toEqual([
            "marketplace.project_held",
            "marketplace.project_released",
        ]);
        expect(JSON.stringify(notes)).not.toContain("off-platform");

        const audit = await AuditEventModel.find({ event: "marketplace.project_held" });
        expect(audit).toHaveLength(1);
        expect(audit[0]?.metadata).toMatchObject({
            reason: "Looks like an off-platform job offer",
        });
    });

    it("replays an idempotent retry instead of acting twice", async () => {
        const admin = await staffToken("admin");
        const { project } = await setup();
        const headers = as(admin, true);
        const first = await request(app)
            .post(`${prefix}/marketplace/projects/${project._id}/hold`)
            .set(headers)
            .send({ reason: "Duplicate listing of another job" });
        const replay = await request(app)
            .post(`${prefix}/marketplace/projects/${project._id}/hold`)
            .set(headers)
            .send({ reason: "Duplicate listing of another job" });
        expect(first.status).toBe(200);
        expect(replay.status).toBe(200);
        expect(
            await AuditEventModel.countDocuments({
                event: "marketplace.project_held",
                targetId: project._id,
            }),
        ).toBe(1);
    });

    it("removes a project for good, closes its open bids and refuses when a bid has already won", async () => {
        const admin = await staffToken("admin");
        const { project, bid } = await setup();
        const removed = await post(admin, `/marketplace/projects/${project._id}/remove`, {
            reason: "Illegal service requested",
        });
        expect(removed.status).toBe(200);
        expect((await BidModel.findById(bid._id))?.status).toBe("rejected");
        expect((await post(admin, `/marketplace/projects/${project._id}/release`)).status).toBe(
            409,
        );

        const second = await setup();
        await BidModel.updateOne({ _id: second.bid._id }, { status: "won" });
        const refused = await post(admin, `/marketplace/projects/${second.project._id}/remove`, {
            reason: "Illegal service requested",
        });
        expect(refused.status).toBe(409);
        expect((await ProjectModel.findById(second.project._id))?.status).toBe("published");
    });

    it("hides a bid with a fixed reason, restores it to where it was, and removes only a hidden bid", async () => {
        const admin = await staffToken("support");
        const { bid } = await setup();

        expect(
            (await post(admin, `/marketplace/bids/${bid._id}/hide`, { reason: "Anything" })).status,
        ).toBe(400);
        expect((await post(admin, `/marketplace/bids/${bid._id}/remove`)).status).toBe(409);

        const hidden = await post(admin, `/marketplace/bids/${bid._id}/hide`, {
            reason: "Contact details in the bid",
        });
        expect(hidden.status).toBe(200);
        expect((await BidModel.findById(bid._id))?.previousStatus).toBe("shortlisted");

        const restored = await post(admin, `/marketplace/bids/${bid._id}/restore`);
        expect(restored.status).toBe(200);
        expect((await BidModel.findById(bid._id))?.status).toBe("shortlisted");

        await post(admin, `/marketplace/bids/${bid._id}/hide`, {
            reason: "Copied from another bid",
        });
        expect((await post(admin, `/marketplace/bids/${bid._id}/remove`)).status).toBe(200);
        expect((await post(admin, `/marketplace/bids/${bid._id}/restore`)).status).toBe(409);
    });

    it("never hides a won bid", async () => {
        const admin = await staffToken("admin");
        const { bid } = await setup();
        await BidModel.updateOne({ _id: bid._id }, { status: "won" });
        const res = await post(admin, `/marketplace/bids/${bid._id}/hide`, { reason: "Other" });
        expect(res.status).toBe(409);
    });

    it("resolves a flag once, counts strikes for warn and suspend, and suspends the agency in the same step", async () => {
        const admin = await staffToken("admin");
        const { agency, project } = await setup();
        const mk = () =>
            FlagModel.create({
                kind: "contact",
                severity: "red",
                agencyId: agency._id,
                projectId: project._id,
                location: "Bid",
                text: "Contact details in a bid",
            });
        const [a, b, c] = [await mk(), await mk(), await mk()];

        expect(
            (await post(admin, `/marketplace/flags/${a._id}/resolve`, { action: "dismiss" }))
                .status,
        ).toBe(200);
        const warn = await post(admin, `/marketplace/flags/${b._id}/resolve`, { action: "warn" });
        expect(warn.body.data.flags.find((f: { id: string }) => f.id === b.id).strikes).toBe(1);
        expect(
            (await post(admin, `/marketplace/flags/${b._id}/resolve`, { action: "warn" })).status,
        ).toBe(409);

        const suspend = await post(admin, `/marketplace/flags/${c._id}/resolve`, {
            action: "suspend",
        });
        expect(suspend.status).toBe(200);
        expect(suspend.body.data.flags.find((f: { id: string }) => f.id === c.id).strikes).toBe(2);
        expect((await UserModel.findById(agency._id))?.status).toBe("suspended");
        expect(
            await AuditEventModel.countDocuments({ event: "user.suspended" }),
        ).toBeGreaterThanOrEqual(1);
    });

    it("rolls the flag back if the suspension cannot happen", async () => {
        const admin = await staffToken("admin");
        const { agency } = await setup();
        await UserModel.updateOne({ _id: agency._id }, { status: "deleted" });
        const flag = await FlagModel.create({
            kind: "price",
            severity: "amber",
            agencyId: agency._id,
            location: "Bid",
            text: "Price far below scope",
        });
        const res = await post(admin, `/marketplace/flags/${flag._id}/resolve`, {
            action: "suspend",
        });
        expect(res.status).toBe(409);
        expect((await FlagModel.findById(flag._id))?.status).toBe("open");
    });

    it("lists names, money and NDA records, and keeps support to moderation only", async () => {
        const admin = await staffToken("admin");
        const analyst = await staffToken("analyst");
        const { client, project } = await setup();
        await NdaAcceptanceModel.create({ projectId: project._id, userId: client._id, version: 2 });

        const snap = await request(app).get(`${prefix}/marketplace/moderation`).set(as(admin));
        expect(snap.status).toBe(200);
        expect(snap.body.data.projects[0]).toMatchObject({
            client: "Client Co",
            budgetMinor: 50_000_000,
        });
        expect(snap.body.data.bids[0]).toMatchObject({ agency: "Bid Studio", fit: null });
        expect(snap.body.data.ndas[0]).toMatchObject({ version: 2, project: "Distributor portal" });

        expect(
            (await request(app).get(`${prefix}/marketplace/moderation`).set(as(analyst))).status,
        ).toBe(403);
        expect(
            (
                await post(analyst, `/marketplace/projects/${project._id}/hold`, {
                    reason: "Not allowed",
                })
            ).status,
        ).toBe(403);
        const support = await staffToken("support");
        expect((await request(app).get(`${prefix}/sponsorship`).set(as(support))).status).toBe(403);
    });
});

const verifiedApplication = (agencyUserId: Types.ObjectId) =>
    VerificationApplicationModel.create({
        agencyUserId,
        status: "verified",
        tier: "verified",
        checks: Object.fromEntries(verification_checks.map((check) => [check, 1])),
        checkMeta: {},
        documents: [],
        references: [],
        affiliated: false,
        version: 1,
        submittedAt: new Date(),
        createdAt: new Date(),
        updatedAt: new Date(),
        suspended: false,
    });

describe("sponsorship (P6)", () => {
    it("approves only a verified agency, never changes a fit score, and keeps one open campaign per agency", async () => {
        const admin = await staffToken("admin");
        const { agency, bid } = await setup();
        const campaignId = await sponsorshipService.apply(agency.id, {
            categories: ["Web"],
            affiliated: false,
            affiliationDisclosed: false,
        });
        await expect(
            sponsorshipService.apply(agency.id, {
                categories: ["Web"],
                affiliated: false,
                affiliationDisclosed: false,
            }),
        ).rejects.toThrow(/open campaign/);

        const refused = await post(admin, `/sponsorship/campaigns/${campaignId}/approve`);
        expect(refused.status).toBe(409);

        await verifiedApplication(agency._id);
        await BidModel.updateOne({ _id: bid._id }, { fit: 71 });
        const ok = await post(admin, `/sponsorship/campaigns/${campaignId}/approve`);
        expect(ok.status).toBe(200);
        expect(ok.body.data.campaigns[0]).toMatchObject({
            status: "active",
            verified: true,
            impressions: 0,
        });
        expect((await BidModel.findById(bid._id))?.fit).toBe(71);
    });

    it("rejects and stops with a reason, both final, and tells the agency without the reason", async () => {
        const admin = await staffToken("admin");
        const one = await setup();
        const two = await setup();
        const a = await sponsorshipService.apply(one.agency.id, {
            categories: ["Web"],
            affiliated: false,
            affiliationDisclosed: false,
        });
        const b = await sponsorshipService.apply(two.agency.id, {
            categories: ["Mobile"],
            affiliated: false,
            affiliationDisclosed: false,
        });
        await verifiedApplication(two.agency._id);

        expect(
            (await post(admin, `/sponsorship/campaigns/${a}/reject`, { reason: "no" })).status,
        ).toBe(400);
        expect(
            (
                await post(admin, `/sponsorship/campaigns/${a}/reject`, {
                    reason: "Not enough completed work",
                })
            ).status,
        ).toBe(200);
        expect((await post(admin, `/sponsorship/campaigns/${a}/approve`)).status).toBe(409);
        expect(
            (await post(admin, `/sponsorship/campaigns/${a}/stop`, { reason: "Not active at all" }))
                .status,
        ).toBe(409);

        await post(admin, `/sponsorship/campaigns/${b}/approve`);
        expect(
            (
                await post(admin, `/sponsorship/campaigns/${b}/stop`, {
                    reason: "Disclosure was missing",
                })
            ).status,
        ).toBe(200);

        await driveOutbox();
        const notes = await UserNotificationModel.find({ userId: one.agency._id });
        expect(notes.map((n) => n.title)).toEqual(["Your sponsorship was not approved"]);
        expect(JSON.stringify(notes)).not.toContain("completed work");
        // The agency may apply again once the old campaign is final.
        await expect(
            sponsorshipService.apply(one.agency.id, {
                categories: ["Web"],
                affiliated: false,
                affiliationDisclosed: false,
            }),
        ).resolves.toBeTypeOf("string");
    });
});

describe("moderation thread access (X-MSG-01 / M12-T12)", () => {
    it("reads only the flagged project's conversation with that agency, audits every read and refuses other roles", async () => {
        const admin = await staffToken("admin");
        const analyst = await staffToken("analyst");
        const { client, agency, project } = await setup();
        const otherAgency = await customer("agency", "Other Studio");
        await MessageModel.create([
            {
                projectId: project._id,
                agencyId: agency._id,
                senderId: client._id,
                text: "Hello there",
                files: [],
            },
            {
                projectId: project._id,
                agencyId: agency._id,
                senderId: agency._id,
                text: "We can help",
                files: [
                    {
                        attachmentId: new Types.ObjectId(),
                        filename: "brief.pdf",
                        url: "https://private.example/should-not-leak",
                        contentType: "application/pdf",
                        bytes: 120,
                    },
                ],
            },
            {
                projectId: project._id,
                agencyId: otherAgency._id,
                senderId: otherAgency._id,
                text: "Unrelated conversation",
                files: [],
            },
        ]);
        const flag = await FlagModel.create({
            kind: "contact",
            severity: "red",
            agencyId: agency._id,
            projectId: project._id,
            location: "Message",
            text: "Tried to share contact details 3 times (latest in: message).",
        });
        const noProject = await FlagModel.create({
            kind: "contact",
            severity: "amber",
            agencyId: agency._id,
            projectId: null,
            location: "Profile",
            text: "Tried to share contact details 3 times (latest in: profile).",
        });
        const path = `${prefix}/marketplace/flags/${flag._id.toString()}/thread`;

        const read = await request(app).get(path).set(as(admin));
        expect(read.status).toBe(200);
        expect(read.body.data).toMatchObject({
            flagId: flag.id,
            projectId: project.id,
            project: "Distributor portal",
            client: "Client Co",
            agencyId: agency.id,
            agency: "Bid Studio",
        });
        expect(
            read.body.data.messages.map((m: { from: string; text: string }) => [m.from, m.text]),
        ).toEqual([
            ["client", "Hello there"],
            ["agency", "We can help"],
        ]);
        expect(read.body.data.messages[1].files).toEqual([{ filename: "brief.pdf", bytes: 120 }]);
        expect(JSON.stringify(read.body)).not.toContain("should-not-leak");
        expect(JSON.stringify(read.body)).not.toContain("Unrelated conversation");

        // Every read is audited with ids/counts only — never the message text.
        const audits = () =>
            AuditEventModel.find({ event: "marketplace.thread_viewed", targetId: flag._id }).lean();
        const first = await audits();
        expect(first).toHaveLength(1);
        expect(first[0]?.metadata).toMatchObject({
            flagId: flag.id,
            projectId: project.id,
            messageCount: 2,
        });
        expect(JSON.stringify(first[0]?.metadata)).not.toContain("Hello there");
        expect((await request(app).get(path).set(as(admin))).status).toBe(200);
        expect(await audits()).toHaveLength(2);

        // Other roles are refused, a malformed id is a 400 and a flag without a project has no thread.
        expect((await request(app).get(path).set(as(analyst))).status).toBe(403);
        expect(
            (await request(app).get(`${prefix}/marketplace/flags/not-an-id/thread`).set(as(admin)))
                .status,
        ).toBe(400);
        expect(
            (
                await request(app)
                    .get(`${prefix}/marketplace/flags/${noProject._id.toString()}/thread`)
                    .set(as(admin))
            ).status,
        ).toBe(404);
        expect(await audits()).toHaveLength(2);
    });
});
