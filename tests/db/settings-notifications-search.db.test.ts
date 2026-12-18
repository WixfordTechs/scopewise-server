import type { Express } from "express";
import request from "supertest";
import { Types } from "mongoose";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { StaffLoginAttemptModel } from "@modules/staff-auth/models/staff-login-attempt.model.js";
import { StaffSessionModel } from "@modules/staff-auth/models/staff-session.model.js";
import { StaffTokenModel } from "@modules/staff-auth/models/staff-token.model.js";
import { StaffModel } from "@modules/staff-auth/models/staff.model.js";
import { staffRepository } from "@modules/staff-auth/repositories/staff.repository.js";
import { StaffNotificationModel } from "@modules/notifications/models/staff-notification.model.js";
import { UserModel } from "@modules/user-auth/models/user.model.js";
import { ReviewModel } from "@modules/review/models/review.model.js";
import { AgencyProfileModel } from "@modules/profile/models/agency-profile.model.js";
import { VerificationApplicationModel } from "@modules/verification/models/verification-application.model.js";
import { hashPassword } from "@shared/security/password.service.js";
import type { StaffRole } from "@modules/staff-auth/constants/staff-auth.constants.js";
import { connectIsolatedDb } from "./helpers.js";

const secret = "test-bff-secret-0123456789-abcdefghijkl";
const password = "Admin@123456";
const prefix = "/api/v1/staff";

let app: Express;
let cleanup: () => Promise<void>;
let ipCounter = 0;

beforeAll(async () => {
    cleanup = await connectIsolatedDb("settings-notif-search");
    await Promise.all([
        StaffModel.init(),
        StaffSessionModel.init(),
        StaffTokenModel.init(),
        StaffLoginAttemptModel.init(),
        StaffNotificationModel.init(),
        UserModel.init(),
        ReviewModel.init(),
        AgencyProfileModel.init(),
        VerificationApplicationModel.init(),
    ]);
    const { AppFactory } = await import("@app");
    app = AppFactory.create({ rateLimit: false });
});

afterAll(async () => {
    await cleanup();
});

const bff = () => ({
    "x-staff-bff-key": secret,
    "x-staff-client-ip": `10.8.${Math.floor(++ipCounter / 250)}.${(ipCounter % 250) + 1}`,
});

const seedStaff = async (email: string, role: StaffRole, name?: string) =>
    staffRepository.create({
        email,
        role,
        status: "active",
        passwordHash: await hashPassword(password),
        ...(name ? { name } : {}),
    });

const signIn = async (email: string): Promise<string> => {
    const res = await request(app)
        .post(`${prefix}/auth/login`)
        .set(bff())
        .send({ email, password });
    expect(res.status).toBe(200);
    return res.body.data.token as string;
};

const call = (path: string, token?: string) =>
    request(app)
        .get(`${prefix}${path}`)
        .set({ ...bff(), ...(token ? { authorization: `Bearer ${token}` } : {}) });

describe("GET /api/v1/staff/settings", () => {
    it("returns each section's status and the decision that owns it to the settings holder", async () => {
        const member = await seedStaff("settings.admin@example.com", "admin");
        const token = await signIn(member.email);

        const res = await call("/settings", token);

        expect(res.status).toBe(200);
        expect(res.body.data.viewer).toMatchObject({ id: member._id.toString(), role: "admin" });
        expect(res.body.data.sections.legal).toMatchObject({
            status: "live",
            decision: "X-POL-01",
        });
        expect(res.body.data.sections.fx).toMatchObject({ status: "closed", decision: "N-FIN-03" });
        expect(res.body.data.sections.templates.status).toBe("readonly");
        expect(res.body.data.sections.templates.reason).toContain("dispute.decided");
        expect(res.body.data.sections.privacy).toMatchObject({
            status: "readonly",
            decision: "DS-11",
        });
        expect(res.body.data.sections.service.status).toBe("readonly");
        expect(res.body.data.sections.tenants.status).toBe("closed");
    });

    it("forbids roles without the settings permission", async () => {
        for (const role of ["analyst", "finance", "support"] as const) {
            const member = await seedStaff(`settings.${role}@example.com`, role);
            const token = await signIn(member.email);
            const res = await call("/settings", token);
            expect([role, res.status]).toEqual([role, 403]);
            expect(res.body.error.code).toBe("FORBIDDEN");
        }
    });

    it("requires a valid staff session", async () => {
        expect((await call("/settings")).status).toBe(401);
        expect((await call("/settings", "not-a-real-token")).status).toBe(401);
    });
});

describe("GET /api/v1/staff/notifications", () => {
    it("returns an empty, available feed while the caller has no notifications", async () => {
        const member = await seedStaff("notif.empty@example.com", "support");
        const token = await signIn(member.email);

        const res = await call("/notifications", token);

        expect(res.status).toBe(200);
        expect(res.body.data.viewer.id).toBe(member._id.toString());
        expect(res.body.data.items).toEqual([]);
        expect(res.body.data.unreadCount).toBe(0);
        expect(res.body.data.available).toBe(true);
        expect(res.body.data.meta).toMatchObject({ hasNext: false, limit: 20 });
    });

    it("never returns another staff member's notifications", async () => {
        const owner = await seedStaff("notif.owner@example.com", "admin");
        const other = await seedStaff("notif.other@example.com", "analyst");
        await StaffNotificationModel.create({
            recipientId: other._id,
            title: "Private to other",
            subtitle: "must not leak",
            icon: "clock",
            tone: "red",
            href: "/queue",
        });
        await StaffNotificationModel.create({
            recipientId: owner._id,
            title: "Mine",
            subtitle: "visible",
            icon: "queue",
            tone: "blue",
            href: "/queue",
        });

        const ownerToken = await signIn(owner.email);
        const res = await call("/notifications", ownerToken);

        expect(res.status).toBe(200);
        const titles = (res.body.data.items as { title: string }[]).map((i) => i.title);
        expect(titles).toEqual(["Mine"]);
        expect(titles).not.toContain("Private to other");
        expect(res.body.data.unreadCount).toBe(1);
    });

    it("requires a valid staff session", async () => {
        expect((await call("/notifications")).status).toBe(401);
    });
});

describe("GET /api/v1/staff/search", () => {
    const seedUser = async (
        email: string,
        name: string,
        status: "pending" | "active" | "suspended" | "deleted",
    ) =>
        UserModel.create({
            email,
            name,
            status,
            termsVersion: "draft-1",
            termsAcceptedAt: new Date(),
        });

    it("searches staff for a settings holder and customers via the audit permission", async () => {
        const admin = await seedStaff("search.admin@example.com", "admin", "Ada Admin");
        await seedStaff("search.target@example.com", "analyst", "Zebra Analyst");
        await seedUser("search.customer@example.com", "Zebra Customer", "active");
        await seedUser("search.pending@example.com", "Zebra Pending", "pending");

        const token = await signIn(admin.email);
        const res = await call("/search?q=zebra", token);

        expect(res.status).toBe(200);
        const kinds = (res.body.data.entries as { kind: string; title: string }[]).map(
            (e) => `${e.kind}:${e.title}`,
        );
        expect(kinds).toContain("staff:Zebra Analyst");
        expect(kinds).toContain("user:Zebra Customer");
        expect(kinds.join(",")).not.toContain("Zebra Pending");
        // Every registry kind is searchable now, so nothing is reported as pending.
        expect(res.body.data.pendingKinds).toEqual([]);
    });

    it("finds leads, projects, bids, change requests and disputes for the roles that hold the screen", async () => {
        const { CrmLeadModel } = await import("@modules/crm/models/crm-lead.model.js");
        const { ProjectModel } = await import("@modules/marketplace/models/project.model.js");
        const { BidModel } = await import("@modules/marketplace/models/bid.model.js");
        const { ChangeRequestModel } =
            await import("@modules/delivery/models/change-request.model.js");
        const { DisputeModel } = await import("@modules/delivery/models/dispute.model.js");
        const ownerId = new Types.ObjectId();
        const lead = await CrmLeadModel.create({
            kind: "client",
            name: "Walrus Client",
            project: "Walrus booking platform",
            stage: "Visitor",
            lastActivityAt: new Date(),
            createdAt: new Date(),
        });
        const project = await ProjectModel.create({
            title: "Walrus booking platform",
            clientId: ownerId,
            status: "published",
            budgetMinor: 60_000_000,
        });
        const bid = await BidModel.create({
            projectId: project._id,
            agencyId: new Types.ObjectId(),
            amountMinor: 60_000_000,
            weeks: 8,
            milestones: [{ scope: "All", sharePercent: 100 }],
        });
        const change = await ChangeRequestModel.create({
            projectId: project._id,
            raisedBy: "client",
            raisedById: ownerId,
            scopeVersion: 1,
            request: "Add a Walrus loyalty programme",
            costMinor: 1_000_000,
            weeks: 1,
            mvp: "loyalty",
            status: "awaiting",
        });
        const dispute = await DisputeModel.create({
            milestoneId: new Types.ObjectId(),
            projectId: project._id,
            openedBy: "client",
            openedById: ownerId,
            title: "Walrus milestone disagreement",
        });

        const support = await seedStaff("search.walrus.support@example.com", "support");
        const token = await signIn(support.email);
        const res = await call("/search?q=walrus", token);
        expect(res.status).toBe(200);
        const entries = res.body.data.entries as { kind: string; id: string; href: string }[];
        expect(entries.find((e) => e.kind === "lead")).toMatchObject({
            id: lead._id.toString(),
            href: `/crm?kind=client&view=list&drawer=lead&id=${lead._id.toString()}`,
        });
        expect(entries.find((e) => e.kind === "mproj")).toMatchObject({
            id: project._id.toString(),
            href: `/moderation?drawer=mproj&id=${project._id.toString()}`,
        });
        expect(entries.find((e) => e.kind === "bid")).toMatchObject({
            id: bid._id.toString(),
            href: "/moderation?tab=bids",
        });
        expect(entries.find((e) => e.kind === "cr")).toMatchObject({
            id: change._id.toString(),
            href: "/change-requests?tab=all",
        });
        expect(entries.find((e) => e.kind === "dispute")).toMatchObject({
            id: dispute._id.toString(),
            href: `/disputes?drawer=dispute&id=${dispute._id.toString()}`,
        });

        // An analyst may open neither CRM nor moderation: no ops section leaks to them.
        const analyst = await seedStaff("search.walrus.analyst@example.com", "analyst");
        const analystToken = await signIn(analyst.email);
        const hidden = await call("/search?q=walrus", analystToken);
        expect(hidden.body.data.entries).toEqual([]);
    });

    it("hides customer results from roles without the audit permission", async () => {
        const analyst = await seedStaff("search.analyst@example.com", "analyst");
        const token = await signIn(analyst.email);

        const res = await call("/search?q=zebra", token);

        expect(res.status).toBe(200);
        const entries = res.body.data.entries as { kind: string }[];
        // Analyst holds neither staff/settings nor audit: no section at all.
        expect(entries).toEqual([]);
    });

    it("finds review requests and agency applications for the roles that may open those queues", async () => {
        const review = await ReviewModel.create({
            reference: "R-9101",
            status: "open",
            version: 1,
            type: "scope",
            confidence: 62,
            language: "en",
            brief: "Confidential brief text that search must never read.",
            clientSnapshot: { name: "Quokka Client", company: "Quokka Co" },
            projectSnapshot: { title: "Quokka Marketplace" },
            items: [],
            openQuestions: [],
            answeredQuestions: [],
            note: "",
            estimate: { buildHours: 60, lowMinor: 210_000, highMinor: 320_000, currency: "BDT" },
            createdBy: new Types.ObjectId(),
        });
        const agencyUserId = new Types.ObjectId();
        await AgencyProfileModel.create({
            userId: agencyUserId,
            agencyName: "Quokka Studio",
            slug: "quokka-studio",
            city: "Dhaka",
        });
        const application = await VerificationApplicationModel.create({
            agencyUserId,
            status: "review",
            tier: "listed",
            checks: {},
            checkMeta: {},
            documents: [],
            references: [],
            version: 1,
        });

        const analyst = await seedStaff("search.quokka.analyst@example.com", "analyst");
        const token = await signIn(analyst.email);
        const res = await call("/search?q=quokka", token);

        expect(res.status).toBe(200);
        const entries = res.body.data.entries as {
            kind: string;
            id: string;
            title: string;
            subtitle: string;
            href: string;
        }[];
        expect(entries.find((e) => e.kind === "review")).toMatchObject({
            id: review._id.toString(),
            title: "R-9101 · Quokka Marketplace",
            href: `/queue?drawer=review&id=${review._id.toString()}`,
        });
        expect(entries.find((e) => e.kind === "app")).toMatchObject({
            id: application._id.toString(),
            title: "Quokka Studio",
            subtitle: "Agency application · In review",
            href: `/vetting?drawer=app&id=${application._id.toString()}`,
        });
        expect(JSON.stringify(entries)).not.toContain("Confidential brief");
        // These kinds are searchable now, so they are no longer reported as pending.
        expect(res.body.data.pendingKinds).not.toContain("review");
        expect(res.body.data.pendingKinds).not.toContain("app");

        // Search never widens access: finance and support cannot open either queue.
        for (const role of ["finance", "support"] as const) {
            const member = await seedStaff(`search.quokka.${role}@example.com`, role);
            const memberToken = await signIn(member.email);
            const hidden = await call("/search?q=quokka", memberToken);
            expect([role, hidden.body.data.entries]).toEqual([role, []]);
        }
    });

    it("rejects short and unknown queries with the standard envelope", async () => {
        const admin = await seedStaff("search.invalid@example.com", "admin");
        const token = await signIn(admin.email);

        for (const path of ["/search?q=a", "/search?q=ab&extra=1", "/search"]) {
            const res = await call(path, token);
            expect([path, res.status]).toEqual([path, 400]);
            expect(res.body.error.code).toBe("VALIDATION_FAILED");
        }
    });

    it("escapes regexp metacharacters in the query", async () => {
        const admin = await seedStaff("search.regexp@example.com", "admin");
        const token = await signIn(admin.email);

        const res = await call(`/search?q=${encodeURIComponent(".*")}`, token);
        expect(res.status).toBe(200);
        expect(res.body.data.entries).toEqual([]);
    });

    it("requires a valid staff session", async () => {
        expect((await call("/search?q=ab")).status).toBe(401);
    });
});
