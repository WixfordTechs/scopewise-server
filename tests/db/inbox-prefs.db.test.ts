import type { Express } from "express";
import type { Types } from "mongoose";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { withTransaction } from "@shared/database/transaction.js";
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
import { FundModel } from "@modules/money/models/fund.model.js";
import { LedgerEntryModel } from "@modules/money/models/ledger-entry.model.js";
import { FeeVersionModel } from "@modules/money/models/fee-version.model.js";
import { MoneyLockModel } from "@modules/money/models/money-lock.model.js";
import { RefundModel } from "@modules/money/models/refund.model.js";
import { feeService } from "@modules/money/services/fee.service.js";
import { hashPassword } from "@shared/security/password.service.js";
import { connectIsolatedDb } from "./helpers.js";

/**
 * Inbox organising against a real replica set (R3-05): star, archive, a private note and search, kept per side, and an
 * archived conversation that comes back when the other side writes.
 */
const user_bff = "test-user-bff-secret-0123456789-abcdefgh";
const prefix = "/api/v1/auth";

let app: Express;
let cleanup: () => Promise<void>;
let ip = 0;
let seq = 0;

beforeAll(async () => {
    cleanup = await connectIsolatedDb("inboxprefs");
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
        FundModel.init(),
        LedgerEntryModel.init(),
        FeeVersionModel.init(),
        MoneyLockModel.init(),
        RefundModel.init(),
        VerificationApplicationModel.init(),
    ]);
    const { AppFactory } = await import("@app");
    app = AppFactory.create({ rateLimit: false });
    await withTransaction((s) =>
        feeService.schedule(
            null,
            {
                category: "transaction",
                value: 100,
                effectiveFrom: new Date(),
                tax: "No tax",
                region: "All countries",
                keepExisting: true,
            },
            s,
        ),
    );
});
afterAll(async () => {
    await cleanup();
});

const headers = (token: string, withKey = true) => ({
    "x-user-bff-key": user_bff,
    "x-user-client-ip": `10.7.${Math.floor(++ip / 250)}.${(ip % 250) + 1}`,
    authorization: `Bearer ${token}`,
    ...(withKey
        ? { "idempotency-key": `7a1b3c4d-4444-4333-8444-${String(++seq).padStart(12, "0")}` }
        : {}),
});
const person = async (role: "client" | "agency", name: string) => {
    const user = await UserModel.create({
        email: `mj${++seq}@example.com`,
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
    await AgencyProfileModel.create({ userId: agency._id, agencyName: name, slug: `s-${++seq}` });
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

const outline = [{ scope: "Everything", sharePercent: 100 }];
const offer = { amountMinor: 60_000_000, weeks: 10, milestones: outline };
const setup = async () => {
    const client = await person("client", "Rahim Traders");
    const created = await post(client.token, "/market/projects", {
        title: "Clinic booking platform",
        scope: ["Booking"],
        budgetMinor: 60_000_000,
    });
    const projectId = created.body.data.id as string;
    await post(client.token, `/market/projects/${projectId}/publish`);
    const agency = await person("agency", "Studio One");
    await verify(agency, "Studio One");
    await post(agency.token, `/market/projects/${projectId}/bids`, offer);
    return { client, agency, projectId };
};
const prefs = (t: string, projectId: string, body: object) =>
    request(app)
        .patch(`${prefix}/market/projects/${projectId}/threads/prefs`)
        .set(headers(t))
        .send(body);
const threads = async (t: string, query = "") =>
    (await get(t, `/market/inbox${query}`)).body.data.threads as {
        projectId: string;
        starred: boolean;
        archived: boolean;
        note: string;
    }[];

describe("inbox organising", () => {
    it("keeps a star, an archive flag and a note per side, and files conversations by folder", async () => {
        const { client, agency, projectId } = await setup();
        const msgs = `/market/projects/${projectId}/messages`;
        await post(agency.token, msgs, { text: "Happy to discuss the booking flow" });

        // The conversation must exist before it can be organised.
        const other = await person("agency", "Studio Two");
        await verify(other, "Studio Two");
        await post(other.token, `/market/projects/${projectId}/bids`, offer);
        expect((await prefs(other.token, projectId, { starred: true })).status).toBe(409);

        expect(
            (
                await prefs(client.token, projectId, {
                    agencyId: agency.id,
                    starred: true,
                    note: "Strong portfolio",
                })
            ).status,
        ).toBe(200);
        const mine = (await threads(client.token))[0]!;
        expect(mine).toMatchObject({ starred: true, archived: false, note: "Strong portfolio" });
        // The agency sees none of the client's organising.
        expect((await threads(agency.token))[0]).toMatchObject({ starred: false, note: "" });
        expect(await threads(client.token, "?folder=starred")).toHaveLength(1);

        await prefs(client.token, projectId, { agencyId: agency.id, archived: true });
        expect(await threads(client.token)).toHaveLength(0);
        expect(await threads(client.token, "?folder=starred")).toHaveLength(0);
        expect(await threads(client.token, "?folder=archived")).toHaveLength(1);
        expect(await threads(agency.token)).toHaveLength(1);

        // A new message from the agency brings it back.
        await post(agency.token, msgs, { text: "Following up" });
        expect(await threads(client.token)).toHaveLength(1);
    });

    it("searches the project title and the last message as text, not as a pattern", async () => {
        const { client, agency, projectId } = await setup();
        await post(agency.token, `/market/projects/${projectId}/messages`, {
            text: "We can start in January",
        });
        expect(await threads(client.token, "?q=clinic")).toHaveLength(1);
        expect(await threads(client.token, "?q=january")).toHaveLength(1);
        expect(await threads(client.token, "?q=zebra")).toHaveLength(0);
        expect(await threads(client.token, "?q=.*")).toHaveLength(0);
    });
});
