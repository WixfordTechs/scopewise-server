import type { Express } from "express";
import { Types } from "mongoose";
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
import { CampaignModel } from "@modules/marketplace/models/sponsorship-campaign.model.js";
import { ReviewModel } from "@modules/delivery/models/review.model.js";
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
 * Ranking and comparison against a real replica set (R1, X-MKT-01): the fit score stored on a bid, the agency's own
 * fit on a project, the client's comparison with its sorting, labels and floor, and the rule that paying for
 * placement never moves a score.
 */
const user_bff = "test-user-bff-secret-0123456789-abcdefgh";
const prefix = "/api/v1/auth";

let app: Express;
let cleanup: () => Promise<void>;
let ip = 0;
let seq = 0;

beforeAll(async () => {
    cleanup = await connectIsolatedDb("compare");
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
const offer = (over: object = {}) => ({
    amountMinor: 60_000_000,
    weeks: 10,
    milestones: outline,
    ...over,
});
const bidPath = (projectId: string) => `/market/projects/${projectId}/bids`;

/** A verified agency whose profile lists the given stack and domains. */
const agencyWith = async (name: string, stack: string[], domains: string[]) => {
    const agency = await person("agency", name);
    await verify(agency, name);
    await AgencyProfileModel.updateOne({ userId: agency._id }, { $set: { stack, domains } });
    return agency;
};
const projectWanting = async () => {
    const client = await person("client", "Client Co");
    const created = await post(client.token, "/market/projects", {
        title: "A clinic booking platform",
        scope: ["Booking", "Reminders"],
        budgetMinor: 60_000_000,
        stack: ["react", "node"],
        domains: ["health"],
        desiredWeeks: 10,
    });
    expect(created.status).toBe(200);
    const projectId = created.body.data.id as string;
    expect((await post(client.token, `/market/projects/${projectId}/publish`)).status).toBe(200);
    return { client, projectId };
};

describe("fit and comparison", () => {
    it("stores the fit on a bid and shows an agency its own fit on the project", async () => {
        const { projectId } = await projectWanting();
        const strong = await agencyWith("Strong Studio", ["react", "node"], ["health"]);
        const browse = await get(strong.token, "/market/browse");
        const seen = browse.body.data.projects.find((p: { id: string }) => p.id === projectId);
        expect(seen).toMatchObject({
            stack: ["react", "node"],
            domains: ["health"],
            desiredWeeks: 10,
        });
        expect(seen.fit).toBeGreaterThanOrEqual(90);

        const placed = await post(strong.token, bidPath(projectId), offer());
        const row = await BidModel.findById(placed.body.data.id).lean();
        expect(row?.fit).toBeGreaterThanOrEqual(90);
    });

    it("sorts by fit, labels the best match, and leaves out bids below the minimum fit until asked", async () => {
        const { client, projectId } = await projectWanting();
        const strong = await agencyWith("Strong Studio", ["react", "node"], ["health"]);
        const middling = await agencyWith("Middle Studio", ["react"], ["health"]);
        const weak = await agencyWith("Weak Studio", ["cobol"], ["mining"]);
        const bids: Record<string, string> = {};
        for (const [key, agency, over] of [
            ["weak", weak, { amountMinor: 62_000_000 }],
            ["middling", middling, {}],
            ["strong", strong, { weeks: 9 }],
        ] as const) {
            const res = await post(agency.token, bidPath(projectId), offer(over));
            expect(res.status).toBe(200);
            bids[key] = res.body.data.id as string;
        }

        const list = await get(client.token, `/market/projects/${projectId}/compare`);
        expect(list.status).toBe(200);
        const data = list.body.data;
        expect(data.bids.map((b: { agency: string }) => b.agency)).toEqual([
            "Strong Studio",
            "Middle Studio",
        ]);
        expect(data.hiddenBelowFit).toBe(1);
        expect(data.minimumFit).toBe(60);
        expect(data.bids[0].labels).toEqual(["BEST MATCH"]);
        expect(data.bids[1].labels).toEqual([]);
        expect(data.bids[0].factors.map((f: { key: string }) => f.key)).toEqual([
            "stack",
            "domain",
            "budget",
            "timeline",
            "locale",
            "reputation",
        ]);
        expect(
            data.bids[0].factors.find((f: { key: string }) => f.key === "locale").score,
        ).toBeNull();

        const all = await get(
            client.token,
            `/market/projects/${projectId}/compare?includeBelow=true`,
        );
        expect(all.body.data.bids).toHaveLength(3);
        expect(all.body.data.bids.at(-1)).toMatchObject({ agency: "Weak Studio", listed: false });

        const byPrice = await get(
            client.token,
            `/market/projects/${projectId}/compare?sort=price&includeBelow=true`,
        );
        expect(byPrice.body.data.bids.map((b: { agency: string }) => b.agency)).toEqual([
            "Strong Studio",
            "Middle Studio",
            "Weak Studio",
        ]);
        const byWeeks = await get(client.token, `/market/projects/${projectId}/compare?sort=weeks`);
        expect(byWeeks.body.data.bids[0].agency).toBe("Strong Studio");
    });

    it("never lets a sponsorship change the score, only the label", async () => {
        const { client, projectId } = await projectWanting();
        const agency = await agencyWith("Paying Studio", ["react"], ["health"]);
        await post(agency.token, bidPath(projectId), offer());
        const before = (await get(client.token, `/market/projects/${projectId}/compare`)).body.data
            .bids[0];

        await CampaignModel.create({
            agencyId: agency._id,
            categories: ["Web"],
            status: "active",
            affiliated: false,
            affiliationDisclosed: true,
            startedAt: new Date(),
        });
        const after = (await get(client.token, `/market/projects/${projectId}/compare`)).body.data
            .bids[0];
        expect(after.fit).toBe(before.fit);
        expect(after.factors).toEqual(before.factors);
        expect(after.labels).toContain("SPONSORED");
        expect(before.labels).not.toContain("SPONSORED");
    });

    it("reads published reviews into the reputation factor and the card", async () => {
        const { client, projectId } = await projectWanting();
        const agency = await agencyWith("Reviewed Studio", ["react", "node"], ["health"]);
        await post(agency.token, bidPath(projectId), offer());
        await ReviewModel.create({
            projectId: new Types.ObjectId(),
            clientId: new Types.ObjectId(),
            agencyId: agency._id,
            stars: 5,
            text: "Excellent",
            status: "published",
        });
        await ReviewModel.create({
            projectId: new Types.ObjectId(),
            clientId: new Types.ObjectId(),
            agencyId: agency._id,
            stars: 1,
            text: "Hidden one",
            status: "hidden",
        });
        const card = (await get(client.token, `/market/projects/${projectId}/compare`)).body.data
            .bids[0];
        expect(card.reviews).toEqual({ average: 5, count: 1 });
        expect(card.factors.find((f: { key: string }) => f.key === "reputation").score).toBe(100);
    });

    it("keeps the comparison to the project's own client", async () => {
        const { projectId } = await projectWanting();
        const stranger = await person("client", "Someone Else");
        expect((await get(stranger.token, `/market/projects/${projectId}/compare`)).status).toBe(
            404,
        );
    });
});

describe("browse filters", () => {
    const publishOne = async (client: { token: string }, body: object) => {
        const created = await post(client.token, "/market/projects", {
            title: "Project",
            scope: ["Something"],
            budgetMinor: 10_000_000,
            ...body,
        });
        expect(created.status).toBe(200);
        await post(client.token, `/market/projects/${created.body.data.id}/publish`);
        return created.body.data.id as string;
    };
    const titles = (res: { body: { data: { projects: { title: string }[] } } }) =>
        res.body.data.projects.map((p) => p.title).filter((t) => mine.includes(t));
    const mine = ["Clinic app", "Mine tracker", "Plain site"];

    it("searches, filters, sorts, and leaves out poor fits until asked", async () => {
        const client = await person("client", "Browse Client");
        const agency = await agencyWith("Browser Studio", ["react"], ["health"]);
        await publishOne(client, {
            title: "Clinic app",
            stack: ["react"],
            domains: ["health"],
            budgetMinor: 30_000_000,
        });
        await publishOne(client, {
            title: "Mine tracker",
            stack: ["cobol"],
            domains: ["mining"],
            budgetMinor: 90_000_000,
        });
        await publishOne(client, { title: "Plain site", budgetMinor: 5_000_000 });

        const all = await get(agency.token, "/market/browse");
        expect(titles(all).sort()).toEqual(["Clinic app", "Plain site"]);
        expect(all.body.data.hiddenBelowFit).toBe(1);

        const everything = await get(agency.token, "/market/browse?includeBelow=true&sort=budget");
        expect(titles(everything)).toEqual(["Mine tracker", "Clinic app", "Plain site"]);

        expect(titles(await get(agency.token, "/market/browse?q=clinic"))).toEqual(["Clinic app"]);
        expect(titles(await get(agency.token, "/market/browse?q=.*"))).toEqual([]);
        expect(titles(await get(agency.token, "/market/browse?stack=react"))).toEqual([
            "Clinic app",
        ]);
        expect(
            titles(
                await get(
                    agency.token,
                    "/market/browse?minBudgetMinor=10000000&maxBudgetMinor=40000000",
                ),
            ),
        ).toEqual(["Clinic app"]);
        expect(titles(await get(agency.token, "/market/browse?sort=fit"))[0]).toBe("Clinic app");
    });
});
