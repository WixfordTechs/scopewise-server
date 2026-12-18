import type { Express } from "express";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AuditEventModel } from "@shared/audit/audit.model.js";
import { OutboxModel } from "@shared/outbox/outbox.model.js";
import { IdempotencyModel } from "@shared/idempotency/idempotency.model.js";
import { UserModel } from "@modules/user-auth/models/user.model.js";
import { UserRoleModel } from "@modules/user-auth/models/user-role.model.js";
import { UserSessionModel } from "@modules/user-auth/models/user-session.model.js";
import { userSessionService } from "@modules/user-auth/services/user-session.service.js";
import { AgencyProfileModel } from "@modules/profile/models/agency-profile.model.js";
import { QuoteModel } from "@modules/quotes/models/quote.model.js";
import { hashPassword } from "@shared/security/password.service.js";
import { connectIsolatedDb } from "./helpers.js";

/**
 * An agency's quotes to its own clients (R4-06) and the private link the client answers through (R4-07): versions,
 * the status ladder, one live token at a time, expiry and revocation, and nobody else reaching any of it.
 */
const user_bff = "test-user-bff-secret-0123456789-abcdefgh";
const prefix = "/api/v1/auth";

let app: Express;
let cleanup: () => Promise<void>;
let ip = 0;
let seq = 0;

beforeAll(async () => {
    cleanup = await connectIsolatedDb("quotes");
    await Promise.all([
        AuditEventModel.init(),
        OutboxModel.init(),
        IdempotencyModel.init(),
        UserModel.init(),
        UserRoleModel.init(),
        UserSessionModel.init(),
        AgencyProfileModel.init(),
        QuoteModel.init(),
    ]);
    const { AppFactory } = await import("@app");
    app = AppFactory.create({ rateLimit: false });
});
afterAll(async () => {
    await cleanup();
});

const headers = (token: string, withKey = true) => ({
    "x-user-bff-key": user_bff,
    "x-user-client-ip": `10.17.${Math.floor(++ip / 250)}.${(ip % 250) + 1}`,
    authorization: `Bearer ${token}`,
    ...(withKey
        ? { "idempotency-key": `3f607182-9999-4888-d999-${String(++seq).padStart(12, "0")}` }
        : {}),
});
const agency = async (name: string) => {
    const user = await UserModel.create({
        email: `q${++seq}@example.com`,
        name,
        status: "active",
        passwordHash: await hashPassword("Strong-Pass-1"),
        termsVersion: "draft-1",
        termsAcceptedAt: new Date(),
    });
    await UserRoleModel.create({ userId: user._id, role: "agency" });
    await AgencyProfileModel.create({ userId: user._id, agencyName: name, slug: `q-${++seq}` });
    const session = await userSessionService.create(user, true);
    return { id: user.id as string, token: session.token };
};
const client = async (name: string) => {
    const user = await UserModel.create({
        email: `qc${++seq}@example.com`,
        name,
        status: "active",
        passwordHash: await hashPassword("Strong-Pass-1"),
        termsVersion: "draft-1",
        termsAcceptedAt: new Date(),
    });
    await UserRoleModel.create({ userId: user._id, role: "client" });
    const session = await userSessionService.create(user, true);
    return { id: user.id as string, token: session.token };
};
const post = (t: string, path: string, body: object = {}) =>
    request(app).post(`${prefix}${path}`).set(headers(t)).send(body);
const patch = (t: string, path: string, body: object = {}) =>
    request(app).patch(`${prefix}${path}`).set(headers(t)).send(body);
const get = (t: string, path: string) =>
    request(app).get(`${prefix}${path}`).set(headers(t, false));
/** A guest holds the private link, no account: the web BFF still forwards it, so the shared key is sent. */
const guestGet = (path: string) =>
    request(app).get(`${prefix}${path}`).set(headers("guest", false));
const guestPost = (path: string, body: object) =>
    request(app).post(`${prefix}${path}`).set(headers("guest", false)).send(body);

const quoteInput = {
    title: "Clinic booking platform",
    clientName: "Ayesha Rahman",
    clientCompany: "CityCare Clinics",
    summary: "A booking platform for four clinics, with reminders and a staff calendar.",
    features: [
        { name: "Booking flow", amountMinor: 30_000_000 },
        { name: "Staff calendar", amountMinor: 20_000_000 },
    ],
    note: "Valid for 30 days.",
};

const draft = async (t: string) => {
    const created = await post(t, "/market/quotes", quoteInput);
    expect(created.status).toBe(200);
    return created.body.data.id as string;
};

describe("quotes to an agency's own clients", () => {
    it("starts as a draft with one version and no link, and edits in place until it is sent", async () => {
        const one = await agency("Studio One");
        const id = await draft(one.token);
        const view = await get(one.token, `/market/quotes/${id}`);
        expect(view.status).toBe(200);
        expect(view.body.data).toMatchObject({
            status: "draft",
            currentVersion: 1,
            sentAt: null,
            reply: null,
            link: { live: false, expiresAt: null, revokedAt: null },
        });
        // The server adds the lines up; the client's number is never taken.
        expect(view.body.data.versions[0].totalMinor).toBe(50_000_000);

        expect(
            (
                await patch(one.token, `/market/quotes/${id}`, {
                    features: [{ name: "Booking flow", amountMinor: 35_000_000 }],
                })
            ).status,
        ).toBe(200);
        const edited = await get(one.token, `/market/quotes/${id}`);
        expect(edited.body.data.versions).toHaveLength(1);
        expect(edited.body.data.versions[0].totalMinor).toBe(35_000_000);
        // What the edit left out is kept.
        expect(edited.body.data.versions[0].clientCompany).toBe("CityCare Clinics");
    });

    it("sends once, answers through the private link, and takes the ladder to active", async () => {
        const one = await agency("Studio One");
        const id = await draft(one.token);
        const sent = await post(one.token, `/market/quotes/${id}/send`);
        expect(sent.status).toBe(200);
        const link = sent.body.data.link as string;
        expect(link.length).toBeGreaterThan(20);
        const stored = await QuoteModel.findById(id).lean();
        // The token itself is never stored, only its hash.
        expect(stored?.guestTokenHash).not.toBe(link);
        expect(JSON.stringify(stored)).not.toContain(link);

        const guest = await guestGet(`/market/quotes/link/${link}`);
        expect(guest.status).toBe(200);
        expect(guest.body.data).toMatchObject({
            title: "Clinic booking platform",
            totalMinor: 50_000_000,
            version: 1,
            status: "waiting",
            agency: "Studio One",
        });

        // Sending twice is refused, and the guest confirms.
        expect((await post(one.token, `/market/quotes/${id}/send`)).status).toBe(409);
        const answered = await guestPost(`/market/quotes/link/${link}/answer`, {
            choice: "confirm",
        });
        expect(answered.status).toBe(200);
        // One answer per send.
        expect(
            (await guestPost(`/market/quotes/link/${link}/answer`, { choice: "confirm" })).status,
        ).toBe(409);

        const replied = await get(one.token, `/market/quotes/${id}`);
        expect(replied.body.data.status).toBe("client_replied");
        expect(replied.body.data.reply).toMatchObject({ choice: "confirm" });
        expect((await post(one.token, `/market/quotes/${id}/accept`)).status).toBe(200);
        expect((await post(one.token, `/market/quotes/${id}/start`)).status).toBe(200);
        expect((await get(one.token, `/market/quotes/${id}`)).body.data.status).toBe("active");
    });

    it("writes a new version and a new link when a sent quote changes, and the old link dies", async () => {
        const one = await agency("Studio One");
        const id = await draft(one.token);
        const first = (await post(one.token, `/market/quotes/${id}/send`)).body.data.link as string;
        expect(
            (
                await patch(one.token, `/market/quotes/${id}`, {
                    features: [
                        { name: "Booking flow", amountMinor: 30_000_000 },
                        { name: "Staff calendar", amountMinor: 25_000_000 },
                    ],
                })
            ).status,
        ).toBe(200);
        const view = await get(one.token, `/market/quotes/${id}`);
        expect(view.body.data.versions.map((v: { number: number }) => v.number)).toEqual([1, 2]);
        expect(view.body.data.currentVersion).toBe(2);
        expect(view.body.data.status).toBe("waiting");
        expect(view.body.data.versions[1].totalMinor).toBe(55_000_000);
        // The link that was out is dead; the client is shown the version they are answering.
        expect((await guestGet(`/market/quotes/link/${first}`)).status).toBe(404);
    });

    it("revokes a link, refuses an expired one, and keeps every quote to its own agency", async () => {
        const one = await agency("Studio One");
        const two = await agency("Studio Two");
        const id = await draft(one.token);
        const link = (await post(one.token, `/market/quotes/${id}/send`)).body.data.link as string;

        const other = await get(two.token, `/market/quotes/${id}`);
        expect(other.status).toBe(404);
        expect(
            (await patch(two.token, `/market/quotes/${id}`, { title: "Hijacked quote" })).status,
        ).toBe(404);
        const aClient = await client("Someone Else");
        expect((await get(aClient.token, "/market/quotes")).status).toBe(403);
        expect((await post(aClient.token, "/market/quotes", quoteInput)).status).toBe(403);

        expect((await post(one.token, `/market/quotes/${id}/link/revoke`)).status).toBe(200);
        expect((await guestGet(`/market/quotes/link/${link}`)).status).toBe(404);
        expect(
            (await guestPost(`/market/quotes/link/${link}/answer`, { choice: "confirm" })).status,
        ).toBe(404);
        const revoked = await get(one.token, `/market/quotes/${id}`);
        expect(revoked.body.data.link).toMatchObject({ live: false });
        expect(revoked.body.data.link.revokedAt).toBeTruthy();
    });

    it("refuses every move the status does not allow", async () => {
        const one = await agency("Studio One");
        const id = await draft(one.token);
        // Nothing is accepted or started before it has been sent and answered.
        expect((await post(one.token, `/market/quotes/${id}/accept`)).status).toBe(409);
        expect((await post(one.token, `/market/quotes/${id}/start`)).status).toBe(409);
        expect((await post(one.token, `/market/quotes/${id}/link/revoke`)).status).toBe(409);

        const link = (await post(one.token, `/market/quotes/${id}/send`)).body.data.link as string;
        expect((await post(one.token, `/market/quotes/${id}/accept`)).status).toBe(409);
        await guestPost(`/market/quotes/link/${link}/answer`, { choice: "confirm" });
        expect((await post(one.token, `/market/quotes/${id}/start`)).status).toBe(409);
        expect((await post(one.token, `/market/quotes/${id}/accept`)).status).toBe(200);
        // An agreed quote is not edited: a change starts a new quote.
        expect(
            (await patch(one.token, `/market/quotes/${id}`, { title: "Another title" })).status,
        ).toBe(409);
        expect((await post(one.token, `/market/quotes/${id}/start`)).status).toBe(200);
        expect((await post(one.token, `/market/quotes/${id}/start`)).status).toBe(409);
    });

    it("stops working the moment the link expires", async () => {
        const one = await agency("Studio One");
        const id = await draft(one.token);
        const link = (await post(one.token, `/market/quotes/${id}/send`)).body.data.link as string;
        // Move the expiry into the past, as 14 days of waiting would.
        await QuoteModel.updateOne(
            { _id: id },
            { $set: { guestTokenExpiresAt: new Date(Date.now() - 1_000) } },
        );
        expect((await guestGet(`/market/quotes/link/${link}`)).status).toBe(404);
        expect(
            (await guestPost(`/market/quotes/link/${link}/answer`, { choice: "confirm" })).status,
        ).toBe(404);
        const view = await get(one.token, `/market/quotes/${id}`);
        expect(view.body.data.link.live).toBe(false);
        // The quote itself is untouched and can still be sent again by revising it.
        expect(view.body.data.status).toBe("waiting");
    });

    it("lists only the agency's own quotes, newest first", async () => {
        const one = await agency("Studio One");
        const two = await agency("Studio Two");
        await draft(one.token);
        await draft(one.token);
        await draft(two.token);
        const mine = await get(one.token, "/market/quotes?limit=10");
        expect(mine.status).toBe(200);
        expect(mine.body.data.quotes).toHaveLength(2);
        expect(mine.body.data.next).toBeNull();
        const page = await get(one.token, "/market/quotes?limit=1");
        expect(page.body.data.quotes).toHaveLength(1);
        expect(page.body.data.next).toBeTruthy();
    });
});
