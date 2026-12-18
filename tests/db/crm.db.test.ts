import type { Express } from "express";
import { Types } from "mongoose";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { IdempotencyModel } from "@shared/idempotency/idempotency.model.js";
import { AuditEventModel } from "@shared/audit/audit.model.js";
import { StaffLoginAttemptModel } from "@modules/staff-auth/models/staff-login-attempt.model.js";
import { StaffSessionModel } from "@modules/staff-auth/models/staff-session.model.js";
import { StaffTokenModel } from "@modules/staff-auth/models/staff-token.model.js";
import { StaffModel } from "@modules/staff-auth/models/staff.model.js";
import { staffRepository } from "@modules/staff-auth/repositories/staff.repository.js";
import type { StaffRole } from "@modules/staff-auth/constants/staff-auth.constants.js";
import { hashPassword } from "@shared/security/password.service.js";
import { withTransaction } from "@shared/database/transaction.js";
import { CrmLeadModel } from "@modules/crm/models/crm-lead.model.js";
import { ConsultationModel } from "@modules/crm/models/consultation.model.js";
import { ConsentTextModel } from "@modules/crm/models/consent-text.model.js";
import { crmService } from "@modules/crm/services/crm.service.js";
import { consultationService } from "@modules/crm/services/consultation.service.js";
import { StaffNotificationModel } from "@modules/notifications/models/staff-notification.model.js";
import { OutboxModel } from "@shared/outbox/outbox.model.js";
import { UserModel } from "@modules/user-auth/models/user.model.js";
import { connectIsolatedDb } from "./helpers.js";

/**
 * CRM and consultations (M9-T18; N-ADM-04, N-ADM-05, N-ADM-06) against a real MongoDB replica set.
 */
const bff_secret = "test-bff-secret-0123456789-abcdefghijkl";
const password = "Admin@123456";
const prefix = "/api/v1/staff";

let app: Express;
let cleanup: () => Promise<void>;
let ipCounter = 0;
let sequence = 0;
let keyCounter = 0;

beforeAll(async () => {
    cleanup = await connectIsolatedDb("crm");
    await Promise.all([
        StaffModel.init(),
        StaffSessionModel.init(),
        StaffTokenModel.init(),
        StaffLoginAttemptModel.init(),
        IdempotencyModel.init(),
        AuditEventModel.init(),
        CrmLeadModel.init(),
        ConsultationModel.init(),
        ConsentTextModel.init(),
        StaffNotificationModel.init(),
        OutboxModel.init(),
    ]);
    const { AppFactory } = await import("@app");
    app = AppFactory.create({ rateLimit: false });
});

afterAll(async () => {
    await cleanup();
});

const bff = () => ({
    "x-staff-bff-key": bff_secret,
    "x-staff-client-ip": `10.8.${Math.floor(++ipCounter / 250)}.${(ipCounter % 250) + 1}`,
});

const staffAs = async (role: StaffRole) => {
    sequence += 1;
    const staff = await staffRepository.create({
        email: `crm.${role}.${sequence}@example.com`,
        name: `${role} ${sequence}`,
        role,
        status: "active",
        passwordHash: await hashPassword(password),
    });
    const res = await request(app)
        .post(`${prefix}/auth/login`)
        .set(bff())
        .send({ email: staff.email, password });
    expect(res.status).toBe(200);
    return { id: staff._id.toString(), token: res.body.data.token as string };
};

const auth = (token: string, key?: string) => ({
    ...bff(),
    authorization: `Bearer ${token}`,
    "idempotency-key": key ?? `crm-key-${++keyCounter}`,
});

const addLead = (token: string, body: object, key?: string) =>
    request(app).post(`${prefix}/crm/leads`).set(auth(token, key)).send(body);

describe("CRM leads (N-ADM-04, N-ADM-05)", () => {
    it("creates a lead at the first stage and keeps one open lead per kind and email", async () => {
        const { token } = await staffAs("support");
        const first = await addLead(token, {
            kind: "client",
            name: "Rahim",
            email: "Rahim@Example.com",
        }).expect(200);
        expect(first.body.data.created).toBe(true);

        // A different key, same person: the open lead is returned, not duplicated.
        const again = await addLead(token, {
            kind: "client",
            name: "Rahim",
            email: "rahim@example.com",
        }).expect(200);
        expect(again.body.data).toMatchObject({ created: false, leadId: first.body.data.leadId });
        expect(await CrmLeadModel.countDocuments({ email: "rahim@example.com" })).toBe(1);

        // The same email as an agency is a different kind, so it is a different lead.
        const agency = await addLead(token, { kind: "agency", email: "rahim@example.com" }).expect(
            200,
        );
        expect(agency.body.data.created).toBe(true);

        const lead = await request(app)
            .get(`${prefix}/crm/leads/${first.body.data.leadId}`)
            .set(auth(token))
            .expect(200);
        expect(lead.body.data).toMatchObject({
            stage: "Visitor",
            outcome: "open",
            messageCount: 0,
        });
        expect(lead.body.data.slaAt).not.toBeNull();
    });

    it("replays a retried request with the same key instead of acting twice", async () => {
        const { token } = await staffAs("support");
        const created = await addLead(token, { kind: "client", name: "Retry Co" }).expect(200);
        const id = created.body.data.leadId as string;
        const key = "same-key-for-message";
        const send = () =>
            request(app)
                .post(`${prefix}/crm/leads/${id}/messages`)
                .set(auth(token, key))
                .send({ channel: "Email", text: "Hello" });
        await send().expect(200);
        await send().expect(200);
        const doc = await CrmLeadModel.findById(id);
        expect(doc?.messages).toHaveLength(1);
    });

    it("moves stages within the lead's kind only, and audits the move", async () => {
        const { token } = await staffAs("support");
        const id = (await addLead(token, { kind: "client", name: "Stage Co" })).body.data
            .leadId as string;
        const move = (stage: string) =>
            request(app).patch(`${prefix}/crm/leads/${id}/stage`).set(auth(token)).send({ stage });

        expect((await move("Paid")).body.data.stage).toBe("Paid");
        expect((await move("Visitor")).body.data.stage).toBe("Visitor");
        await move("Verified").expect(400);
        await move("Visitor").expect(400);
        const event = await AuditEventModel.findOne({ event: "crm.stage_changed" })
            .sort({ _id: -1 })
            .lean();
        expect(event?.metadata).toMatchObject({ from: "Paid", to: "Visitor" });
    });

    it("assigns an owner, meets the response SLA and lists no message bodies", async () => {
        const { token } = await staffAs("support");
        const analyst = await staffAs("analyst");
        const id = (await addLead(token, { kind: "client", name: "Owner Co" })).body.data
            .leadId as string;

        await request(app)
            .patch(`${prefix}/crm/leads/${id}/owner`)
            .set(auth(token))
            .send({ ownerId: analyst.id })
            .expect(200);
        await request(app)
            .post(`${prefix}/crm/leads/${id}/messages`)
            .set(auth(token))
            .send({ channel: "WhatsApp", text: "Secret body" })
            .expect(200);
        await request(app)
            .patch(`${prefix}/crm/leads/${id}/owner`)
            .set(auth(token))
            .send({ ownerId: new Types.ObjectId().toString() })
            .expect(404);

        const board = await request(app).get(`${prefix}/crm`).set(auth(token)).expect(200);
        const row = board.body.data.leads.find((l: { id: string }) => l.id === id);
        expect(row).toMatchObject({ ownerId: analyst.id, messageCount: 1, slaAt: null });
        expect(JSON.stringify(board.body)).not.toContain("Secret body");
        expect(board.body.data.rules).toMatchObject({
            leadSlaHours: 4,
            estimateValidDays: 30,
            expiryWindowDays: 7,
        });

        const drawer = await request(app)
            .get(`${prefix}/crm/leads/${id}`)
            .set(auth(token))
            .expect(200);
        expect(drawer.body.data.messages[0].text).toBe("Secret body");
    });

    it("never blocks a stage move on a task, and tasks, notes and reminders are logged", async () => {
        const { token } = await staffAs("support");
        const id = (await addLead(token, { kind: "client", name: "Task Co" })).body.data
            .leadId as string;
        const withTask = await request(app)
            .post(`${prefix}/crm/leads/${id}/tasks`)
            .set(auth(token))
            .send({ text: "Call back", dueHours: 24 })
            .expect(200);
        const taskId = withTask.body.data.tasks[0].id as string;
        await request(app)
            .patch(`${prefix}/crm/leads/${id}/stage`)
            .set(auth(token))
            .send({ stage: "Estimate Viewed" })
            .expect(200);
        await request(app)
            .patch(`${prefix}/crm/leads/${id}/tasks/${taskId}`)
            .set(auth(token))
            .send({ done: true })
            .expect(200);
        await request(app)
            .patch(`${prefix}/crm/leads/${id}/note`)
            .set(auth(token))
            .send({ note: "Prefers Bangla" })
            .expect(200);
        const reminded = await request(app)
            .post(`${prefix}/crm/leads/${id}/reminders`)
            .set(auth(token))
            .send({ channel: "Email", text: "Your estimate expires soon" })
            .expect(200);
        expect(reminded.body.data).toMatchObject({
            notes: "Prefers Bangla",
            reminder: { channel: "Email" },
        });
        expect(reminded.body.data.tasks[0].done).toBe(true);
    });

    it("needs a reason to mark lost, restores on reopen, and refuses a double outcome", async () => {
        const { token } = await staffAs("support");
        const id = (await addLead(token, { kind: "client", name: "Outcome Co" })).body.data
            .leadId as string;
        const outcome = (body: object) =>
            request(app).post(`${prefix}/crm/leads/${id}/outcome`).set(auth(token)).send(body);

        await outcome({ outcome: "lost" }).expect(400);
        await outcome({ outcome: "lost", lostReason: "Not in the list" }).expect(400);
        const lost = await outcome({
            outcome: "lost",
            lostReason: "Price too high",
            lostNote: "Budget",
        }).expect(200);
        expect(lost.body.data).toMatchObject({
            outcome: "lost",
            lostReason: "Price too high",
            stage: "Visitor",
        });
        await outcome({ outcome: "won" }).expect(409);
        const reopened = await outcome({ outcome: "reopen" }).expect(200);
        expect(reopened.body.data).toMatchObject({ outcome: "open", lostReason: null });
        // Once reopened the same email may be captured again as the open lead.
        expect(await CrmLeadModel.countDocuments({ open: true, _id: new Types.ObjectId(id) })).toBe(
            1,
        );
    });

    it("refuses an estimate refresh for a lead with no linked estimate", async () => {
        const { token } = await staffAs("support");
        const id = (await addLead(token, { kind: "client", name: "No Brief" })).body.data
            .leadId as string;
        await request(app)
            .post(`${prefix}/crm/leads/${id}/estimate-refresh`)
            .set(auth(token))
            .expect(412);
    });

    it("keeps the CRM from analysts and finance (SA-16)", async () => {
        const analyst = await staffAs("analyst");
        const finance = await staffAs("finance");
        await request(app).get(`${prefix}/crm`).set(auth(analyst.token)).expect(403);
        await request(app).get(`${prefix}/crm`).set(auth(finance.token)).expect(403);
        await addLead(analyst.token, { kind: "client" }).expect(403);
    });
});

describe("Quick Estimate capture and consent (N-ADM-05 C-11)", () => {
    const capture = (consentVersion: number, email = "visitor@example.com") =>
        withTransaction((session) =>
            crmService.captureQuickEstimate({ name: "Visitor", email, consentVersion }, session),
        );

    it("is off until the consent wording is set, then idempotent and tied to the version", async () => {
        await expect(capture(1)).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });

        const admin = await staffAs("admin");
        const support = await staffAs("support");
        await request(app).get(`${prefix}/settings/consent`).set(auth(admin.token)).expect(200);
        await request(app)
            .patch(`${prefix}/settings/consent`)
            .set(auth(support.token))
            .send({
                version: 0,
                en: "I agree to be contacted about my estimate.",
                bn: "আমার প্রাক্কলন নিয়ে যোগাযোগে আমি সম্মত।",
            })
            .expect(403);
        const saved = await request(app)
            .patch(`${prefix}/settings/consent`)
            .set(auth(admin.token))
            .send({
                version: 0,
                en: "I agree to be contacted about my estimate.",
                bn: "আমার প্রাক্কলন নিয়ে যোগাযোগে আমি সম্মত।",
            })
            .expect(200);
        expect(saved.body.data).toMatchObject({ version: 1, configured: true });
        await request(app)
            .patch(`${prefix}/settings/consent`)
            .set(auth(admin.token))
            .send({
                version: 0,
                en: "Another wording that is long enough.",
                bn: "আরেকটি যথেষ্ট দীর্ঘ শব্দবন্ধ থাকবে।",
            })
            .expect(409);

        await expect(capture(7)).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
        const first = await capture(1);
        const second = await capture(1);
        expect(first.created).toBe(true);
        expect(second).toMatchObject({ created: false, leadId: first.leadId });
        const lead = await CrmLeadModel.findById(first.leadId);
        expect(lead).toMatchObject({ source: "Quick Estimate", consentVersion: "v1" });
    });

    it("survives two captures at the same moment with one lead", async () => {
        const results = await Promise.allSettled([
            capture(1, "race@example.com"),
            capture(1, "race@example.com"),
        ]);
        expect(results.some((r) => r.status === "fulfilled")).toBe(true);
        expect(await CrmLeadModel.countDocuments({ email: "race@example.com", open: true })).toBe(
            1,
        );
    });
});

describe("public Quick Estimate capture route (M9-T16)", () => {
    const userBff = { "x-user-bff-key": "test-user-bff-secret-0123456789-abcdefgh" };
    const post = (body: object) =>
        request(app).post("/api/v1/auth/leads/quick-estimate").set(userBff).send(body);

    it("creates one lead, answers the same for a known email, and rejects a stale consent version", async () => {
        const consent = await request(app)
            .get("/api/v1/auth/leads/consent")
            .set(userBff)
            .expect(200);
        expect(consent.body.data.configured).toBe(true);
        const version = consent.body.data.version as number;

        const first = await post({
            name: "Web Visitor",
            email: "web.visitor@example.com",
            consentVersion: version,
            project: "Clinic",
        });
        const again = await post({
            name: "Web Visitor",
            email: "WEB.visitor@example.com",
            consentVersion: version,
        });
        expect(first.status).toBe(202);
        expect(again.status).toBe(202);
        expect(again.body).toEqual(first.body);
        expect(await CrmLeadModel.countDocuments({ email: "web.visitor@example.com" })).toBe(1);
        expect(await CrmLeadModel.findOne({ email: "web.visitor@example.com" })).toMatchObject({
            source: "Quick Estimate",
            consentVersion: `v${version}`,
        });

        await post({ name: "Late", email: "late@example.com", consentVersion: version + 5 }).expect(
            412,
        );
        await post({ name: "Bad", email: "not-an-email", consentVersion: version }).expect(400);
        await post({
            name: "Extra",
            email: "x@example.com",
            consentVersion: version,
            role: "admin",
        }).expect(400);
        await request(app).post("/api/v1/auth/leads/quick-estimate").send({}).expect(401);
    });

    it("is refused while no consent wording exists", async () => {
        await ConsentTextModel.deleteMany({});
        await post({ name: "Early", email: "early@example.com", consentVersion: 1 }).expect(412);
        expect(await CrmLeadModel.countDocuments({ email: "early@example.com" })).toBe(0);
    });
});

describe("consultations (N-ADM-06)", () => {
    const soon = () => new Date(Date.now() + 86_400_000).toISOString();

    it("books, reassigns and logs an outcome with the right people", async () => {
        const support = await staffAs("support");
        const analystA = await staffAs("analyst");
        const analystB = await staffAs("analyst");
        const leadId = (
            await addLead(support.token, { kind: "client", name: "Call Co", project: "Shop" })
        ).body.data.leadId as string;

        const booked = await request(app)
            .post(`${prefix}/consultations`)
            .set(auth(support.token))
            .send({
                leadId,
                startsAt: soon(),
                channel: "google-meet",
                ownerId: analystA.id,
                questions: ["Payment methods?", "Delivery areas?"],
            })
            .expect(200);
        const row = booked.body.data.consultations.find(
            (c: { leadId: string }) => c.leadId === leadId,
        );
        expect(row).toMatchObject({ client: "Call Co", status: "scheduled", ownerId: analystA.id });
        expect(booked.body.data.rules.priceFrom).toBe(75);

        await request(app)
            .post(`${prefix}/consultations`)
            .set(auth(support.token))
            .send({
                leadId,
                startsAt: new Date(Date.now() - 1000).toISOString(),
                channel: "phone",
                ownerId: analystA.id,
            })
            .expect(400);
        await request(app)
            .post(`${prefix}/consultations`)
            .set(auth(support.token))
            .send({ leadId, startsAt: soon(), channel: "phone", ownerId: support.id })
            .expect(400);
        await request(app)
            .post(`${prefix}/consultations`)
            .set(auth(analystA.token))
            .send({ leadId, startsAt: soon(), channel: "phone", ownerId: analystA.id })
            .expect(403);

        await request(app)
            .patch(`${prefix}/consultations/${row.id}/owner`)
            .set(auth(support.token))
            .send({ ownerId: analystB.id })
            .expect(200);

        // The previous owner no longer sees it; a stranger gets 404, not 403.
        await request(app)
            .post(`${prefix}/consultations/${row.id}/outcome`)
            .set(auth(analystA.token))
            .send({ answered: [0], note: "x" })
            .expect(404);
        await request(app)
            .post(`${prefix}/consultations/${row.id}/outcome`)
            .set(auth(analystB.token))
            .send({ answered: [5], note: "x" })
            .expect(400);
        const done = await request(app)
            .post(`${prefix}/consultations/${row.id}/outcome`)
            .set(auth(analystB.token))
            .send({ answered: [0], note: "Good call" })
            .expect(200);
        expect(
            done.body.data.consultations.find((c: { id: string }) => c.id === row.id),
        ).toMatchObject({ status: "done", answered: [0] });
        await request(app)
            .post(`${prefix}/consultations/${row.id}/outcome`)
            .set(auth(analystB.token))
            .send({ answered: [1], note: "again" })
            .expect(400);
        await request(app)
            .patch(`${prefix}/consultations/${row.id}/owner`)
            .set(auth(support.token))
            .send({ ownerId: analystA.id })
            .expect(400);

        const lead = await request(app)
            .get(`${prefix}/crm/leads/${leadId}`)
            .set(auth(support.token))
            .expect(200);
        expect(lead.body.data.stage).toBe("Visitor");
        expect(lead.body.data.timeline.map((t: { title: string }) => t.title)).toContain(
            "Consultation completed",
        );
    });

    it("lets an admin log an outcome for any call", async () => {
        const support = await staffAs("support");
        const analyst = await staffAs("analyst");
        const admin = await staffAs("admin");
        const leadId = (await addLead(support.token, { kind: "client", name: "Admin Co" })).body
            .data.leadId as string;
        const booked = await request(app)
            .post(`${prefix}/consultations`)
            .set(auth(support.token))
            .send({
                leadId,
                startsAt: soon(),
                channel: "whatsapp",
                ownerId: analyst.id,
                questions: ["One?"],
            })
            .expect(200);
        const id = booked.body.data.consultations.find(
            (c: { leadId: string }) => c.leadId === leadId,
        ).id;
        await request(app)
            .post(`${prefix}/consultations/${id}/outcome`)
            .set(auth(admin.token))
            .send({ answered: [], note: "" })
            .expect(200);
    });
});

describe("customer consultation requests and visibility (R7-04)", () => {
    it("records a request once, tells CRM staff, and shows the booked slot to the customer", async () => {
        const support = await staffAs("support");
        const analyst = await staffAs("analyst");
        const user = await UserModel.create({
            email: "r704.client@example.com",
            name: "R704 Client",
            status: "active",
            termsVersion: "draft-1",
            termsAcceptedAt: new Date(),
        });
        const lead = await CrmLeadModel.create({
            kind: "client",
            name: "R704 Client",
            email: user.email,
            project: "Booking app",
            stage: "Visitor",
            briefRef: { userId: user._id, briefId: new Types.ObjectId() },
            lastActivityAt: new Date(),
            createdAt: new Date(),
        });

        const first = await withTransaction((s) =>
            consultationService.requestForEmail(user.email, s),
        );
        expect(first).toEqual({ requested: true, already: false });
        const again = await withTransaction((s) =>
            consultationService.requestForEmail(user.email, s),
        );
        expect(again).toEqual({ requested: true, already: true });
        // The signed-in route finds the same lead by its brief owner and sees the request already recorded.
        expect(
            await withTransaction((s) => consultationService.requestForCustomer(user.id, s)),
        ).toEqual({ requested: true, already: true });
        // An unknown email gets the same generic answer as a known one (no enumeration).
        expect(
            await withTransaction((s) =>
                consultationService.requestForEmail("nobody-r704@example.com", s),
            ),
        ).toEqual({ requested: false, already: false });

        const notices = await StaffNotificationModel.find({ title: /consultation/i }).lean();
        expect(
            notices.some(
                (row) =>
                    row.recipientId.toString() === support.id &&
                    row.href.includes(lead._id.toString()),
            ),
        ).toBe(true);

        await withTransaction((s) =>
            consultationService.book(
                support.id,
                {
                    leadId: lead._id.toString(),
                    startsAt: new Date(Date.now() + 86_400_000).toISOString(),
                    channel: "google-meet",
                    ownerId: analyst.id,
                    questions: ["Scope?"],
                },
                s,
            ),
        );

        const mine = await consultationService.forCustomer(user.id);
        expect(mine.requested).toBe(true);
        expect(mine.consultations).toHaveLength(1);
        expect(mine.consultations[0]).toMatchObject({
            channel: "google-meet",
            status: "scheduled",
            ownerName: expect.any(String),
            project: "Booking app",
        });
        // The customer's bell gets a notice through the outbox, pointing at their consultations screen.
        const outbox = await OutboxModel.find({ type: "marketplace.notice" }).lean();
        const notice = outbox.find(
            (row) => (row.payload as { userId?: string }).userId === user.id,
        );
        expect(notice?.payload).toMatchObject({
            kind: "consultation.booked",
            href: "/consultations",
        });
    });
});
