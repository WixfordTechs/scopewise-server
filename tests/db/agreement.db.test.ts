import type { Express } from "express";
import type { Types } from "mongoose";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AuditEventModel } from "@shared/audit/audit.model.js";
import { OutboxModel } from "@shared/outbox/outbox.model.js";
import { IdempotencyModel } from "@shared/idempotency/idempotency.model.js";
import { UserModel } from "@modules/user-auth/models/user.model.js";
import { UserRoleModel } from "@modules/user-auth/models/user-role.model.js";
import { UserSessionModel } from "@modules/user-auth/models/user-session.model.js";
import { UserNotificationModel } from "@modules/notifications/models/user-notification.model.js";
import { userSessionService } from "@modules/user-auth/services/user-session.service.js";
import { AgencyProfileModel } from "@modules/profile/models/agency-profile.model.js";
import { verification_checks } from "@modules/profile/models/client-profile.model.js";
import { VerificationApplicationModel } from "@modules/verification/models/verification-application.model.js";
import { ProjectModel } from "@modules/marketplace/models/project.model.js";
import { BidModel } from "@modules/marketplace/models/bid.model.js";
import { MilestoneModel } from "@modules/delivery/models/milestone.model.js";
import { AgreementModel } from "@modules/delivery/models/agreement.model.js";
import { agreementService } from "@modules/delivery/services/agreement.service.js";
import { ProjectActivityModel } from "@modules/delivery/models/project-activity.model.js";
import { LegalPageModel } from "@modules/settings/models/legal-page.model.js";
import { hashPassword } from "@shared/security/password.service.js";
import { connectIsolatedDb } from "./helpers.js";

/**
 * The service agreement a hire is held to (R4-02, D7): version 1 is written from the accepted plan, both parties
 * accept it with time and address recorded, the lock waits for both acceptances, and an approved change writes the
 * next version that needs accepting again.
 */
const user_bff = "test-user-bff-secret-0123456789-abcdefgh";
const prefix = "/api/v1/auth";

let app: Express;
let cleanup: () => Promise<void>;
let ip = 0;
let seq = 0;

beforeAll(async () => {
    cleanup = await connectIsolatedDb("agreement");
    await Promise.all([
        AuditEventModel.init(),
        OutboxModel.init(),
        IdempotencyModel.init(),
        UserModel.init(),
        UserRoleModel.init(),
        UserSessionModel.init(),
        UserNotificationModel.init(),
        ProjectModel.init(),
        BidModel.init(),
        MilestoneModel.init(),
        AgreementModel.init(),
        ProjectActivityModel.init(),
        VerificationApplicationModel.init(),
        LegalPageModel.init(),
    ]);
    const { AppFactory } = await import("@app");
    app = AppFactory.create({ rateLimit: false });
});
afterAll(async () => {
    await cleanup();
});

const headers = (token: string, withKey = true) => ({
    "x-user-bff-key": user_bff,
    "x-user-client-ip": `10.9.${Math.floor(++ip / 250)}.${(ip % 250) + 1}`,
    authorization: `Bearer ${token}`,
    ...(withKey
        ? { "idempotency-key": `8b2c3d4e-5555-4444-9555-${String(++seq).padStart(12, "0")}` }
        : {}),
});
const person = async (role: "client" | "agency", name: string) => {
    const user = await UserModel.create({
        email: `ag${++seq}@example.com`,
        name,
        status: "active",
        passwordHash: await hashPassword("Strong-Pass-1"),
        termsVersion: "draft-1",
        termsAcceptedAt: new Date(),
    });
    await UserRoleModel.create({ userId: user._id, role });
    const session = await userSessionService.create(user, true);
    return { id: user.id as string, _id: user._id, token: session.token };
};
const verify = async (agency: { _id: Types.ObjectId }, name: string) => {
    await AgencyProfileModel.create({ userId: agency._id, agencyName: name, slug: `a-${++seq}` });
    await VerificationApplicationModel.create({
        agencyUserId: agency._id,
        status: "verified",
        tier: "verified",
        checks: Object.fromEntries(verification_checks.map((c) => [c, 1])),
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
};
const post = (t: string, path: string, body: object = {}) =>
    request(app).post(`${prefix}${path}`).set(headers(t)).send(body);
const get = (t: string, path: string) =>
    request(app).get(`${prefix}${path}`).set(headers(t, false));

const offer = {
    amountMinor: 60_000_000,
    weeks: 10,
    milestones: [{ scope: "All", sharePercent: 100 }],
};
const plan = {
    milestones: [
        { scope: "Booking flow", amountMinor: 30_000_000 },
        { scope: "Admin console", amountMinor: 30_000_000 },
    ],
};
/** A hired project, its plan proposed, and the agreement it gets when the client accepts the plan. */
const hired = async (acceptPlan = true) => {
    const client = await person("client", "Rahim Traders");
    const created = await post(client.token, "/market/projects", {
        title: "A clinic booking platform",
        scope: ["Booking"],
        budgetMinor: 60_000_000,
    });
    const projectId = created.body.data.id as string;
    await post(client.token, `/market/projects/${projectId}/publish`);
    const agency = await person("agency", "Studio One");
    await verify(agency, "Studio One");
    const bid = await post(agency.token, `/market/projects/${projectId}/bids`, offer);
    await post(client.token, `/market/bids/${bid.body.data.id as string}/hire`);
    expect((await post(agency.token, `/market/projects/${projectId}/plan`, plan)).status).toBe(200);
    if (acceptPlan) {
        expect((await post(client.token, `/market/projects/${projectId}/plan/accept`)).status).toBe(
            200,
        );
    }
    return { client, agency, projectId };
};

const view = async (t: string, projectId: string) => {
    const res = await get(t, `/market/projects/${projectId}/agreement`);
    expect(res.status).toBe(200);
    return res.body.data as {
        party: string;
        version: number;
        stage: string;
        text: string | null;
        checksum: string | null;
        lockedAt: string | null;
        you: { readAt: string | null; acceptedAt: string | null; ip?: string | null };
        them: { readAt: string | null; acceptedAt: string | null; ip?: string | null };
    };
};

describe("the agreement a hire is held to", () => {
    it("has no version until the plan is accepted, then writes version 1 from it", async () => {
        const { client, projectId } = await hired(false);
        const early = await view(client.token, projectId);
        expect(early).toMatchObject({ version: 0, stage: "required", text: null });
        expect(
            (await post(client.token, `/market/projects/${projectId}/agreement/accept`)).status,
        ).toBe(404);

        expect((await post(client.token, `/market/projects/${projectId}/plan/accept`)).status).toBe(
            200,
        );
        const v1 = await view(client.token, projectId);
        expect(v1.version).toBe(1);
        expect(v1.stage).toBe("draft");
        expect(v1.checksum).toMatch(/^[0-9a-f]{64}$/);
        expect(v1.text).toContain("ScopeWise service agreement — version 1");
        expect(v1.text).toContain("Client: Rahim Traders");
        expect(v1.text).toContain("Agency: Studio One");
        expect(v1.text).toContain("1. Booking flow — 300000.00 BDT");
        expect(v1.text).toContain("2. Admin console — 300000.00 BDT");
        expect(v1.text).toContain("Total: 600000.00 BDT");
        // The generated version is the milestone plan, not a copy of the client's budget.
        expect(await MilestoneModel.countDocuments({ projectId })).toBe(2);
        // The platform has not published legal terms, so the agreement says so and claims none (R9).
        expect(v1.text).toContain("terms of service are not published yet");
    });

    it("moves through reviewed, signed, acknowledged and locked, recording who, when and from where", async () => {
        const { client, agency, projectId } = await hired();
        expect(
            (await post(client.token, `/market/projects/${projectId}/agreement/read`)).status,
        ).toBe(200);
        const half = await view(client.token, projectId);
        expect(half.stage).toBe("draft");
        await post(agency.token, `/market/projects/${projectId}/agreement/read`);
        expect((await view(client.token, projectId)).stage).toBe("reviewed");

        // The lock is refused until both sides accepted the same version.
        const early = await post(client.token, `/market/projects/${projectId}/agreement/lock`);
        expect(early.status).toBe(412);

        expect(
            (await post(client.token, `/market/projects/${projectId}/agreement/accept`)).status,
        ).toBe(200);
        const signed = await view(agency.token, projectId);
        expect(signed.stage).toBe("signed");
        expect(signed.them.acceptedAt).toBeTruthy();
        // The other party's accepting address is never sent; your own is.
        expect(signed.them).not.toHaveProperty("ip");
        expect(signed.you.ip).toBeNull();
        const mine = await view(client.token, projectId);
        expect(mine.you.ip).toMatch(/^10\.9\./);

        expect(
            (await post(agency.token, `/market/projects/${projectId}/agreement/accept`)).status,
        ).toBe(200);
        expect((await view(client.token, projectId)).stage).toBe("acknowledged");

        // Accepting again changes nothing.
        const again = await post(agency.token, `/market/projects/${projectId}/agreement/accept`);
        expect(again.status).toBe(200);
        expect((await view(client.token, projectId)).you.acceptedAt).toBe(mine.you.acceptedAt);

        expect(
            (await post(agency.token, `/market/projects/${projectId}/agreement/lock`)).status,
        ).toBe(200);
        const locked = await view(client.token, projectId);
        expect(locked.stage).toBe("locked");
        expect(locked.lockedAt).toBeTruthy();
        expect((await AgreementModel.findOne({ projectId }).lean())?.lockedBy).toBe("agency");

        const kinds = (
            await get(client.token, `/market/projects/${projectId}/activity`)
        ).body.data.activity.map((a: { kind: string }) => a.kind);
        expect(kinds.slice(0, 5)).toEqual([
            "agreement_locked",
            "agreement_accepted",
            "agreement_accepted",
            "agreement_created",
            "plan_accepted",
        ]);
        const audited = await AuditEventModel.find({
            targetType: "agreement",
            event: { $in: ["delivery.agreement_accepted", "delivery.agreement_locked"] },
        }).lean();
        expect(audited.map((e) => e.event).sort()).toEqual([
            "delivery.agreement_accepted",
            "delivery.agreement_accepted",
            "delivery.agreement_locked",
        ]);
    });

    it("writes the next version when a change request is approved, and needs both clicks again", async () => {
        const { client, agency, projectId } = await hired();
        await post(client.token, `/market/projects/${projectId}/agreement/read`);
        await post(agency.token, `/market/projects/${projectId}/agreement/read`);
        await post(client.token, `/market/projects/${projectId}/agreement/accept`);
        await post(agency.token, `/market/projects/${projectId}/agreement/accept`);
        await post(client.token, `/market/projects/${projectId}/agreement/lock`);
        const v1 = await view(client.token, projectId);
        expect(v1.stage).toBe("locked");

        const raised = await post(client.token, `/market/projects/${projectId}/change-requests`, {
            request: "Add a payments screen to the booking flow",
            costMinor: 5_000_000,
            weeks: 2,
        });
        expect(raised.status).toBe(200);
        expect(
            (
                await post(
                    agency.token,
                    `/market/change-requests/${raised.body.data.id as string}/decide`,
                    {
                        approve: true,
                    },
                )
            ).status,
        ).toBe(200);

        const v2 = await view(client.token, projectId);
        expect(v2.version).toBe(2);
        expect(v2.stage).toBe("draft");
        expect(v2.checksum).not.toBe(v1.checksum);
        expect(v2.text).toContain("version 2");
        expect(v2.text).toContain("scope version 2");
        expect(v2.you.acceptedAt).toBeNull();
        // Version 1 keeps its own records: a new version clears nothing that was recorded.
        const kept = await AgreementModel.findOne({ projectId, version: 1 }).lean();
        expect(kept?.lockedAt).toBeTruthy();
        expect(kept?.acceptedByClient).toBeTruthy();
        expect(kept?.checksum).toBe(v1.checksum);

        // The locked v1 does not lock v2, and funding reads the current version.
        expect(await agreementService.isLocked(projectId)).toBe(false);
    });

    it("keeps the agreement between the two parties only", async () => {
        const { projectId } = await hired();
        const stranger = await person("client", "Someone Else");
        expect((await get(stranger.token, `/market/projects/${projectId}/agreement`)).status).toBe(
            404,
        );
        expect(
            (await post(stranger.token, `/market/projects/${projectId}/agreement/accept`)).status,
        ).toBe(404);
        expect(
            (await post(stranger.token, `/market/projects/${projectId}/agreement/read`)).status,
        ).toBe(404);
        expect(
            (await post(stranger.token, `/market/projects/${projectId}/agreement/lock`)).status,
        ).toBe(404);
        // A bidder who was not hired sees nothing either.
        const other = await person("agency", "Studio Two");
        expect((await get(other.token, `/market/projects/${projectId}/agreement`)).status).toBe(
            404,
        );
    });
});
