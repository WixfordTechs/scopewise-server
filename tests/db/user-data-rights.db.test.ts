import type { Express } from "express";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { hashPassword } from "@shared/security/password.service.js";
import { AuditEventModel } from "@shared/audit/audit.model.js";
import { BriefModel } from "@modules/brief/models/brief.model.js";
import { UserRoleModel } from "@modules/user-auth/models/user-role.model.js";
import { UserSessionModel } from "@modules/user-auth/models/user-session.model.js";
import { UserTokenModel } from "@modules/user-auth/models/user-token.model.js";
import { UserModel } from "@modules/user-auth/models/user.model.js";
import { UserVerificationCodeModel } from "@modules/user-auth/models/user-verification-code.model.js";
import { userRepository } from "@modules/user-auth/repositories/user.repository.js";
import { userDataService, shortenIp } from "@modules/user-auth/services/user-data.service.js";
import { userSessionService } from "@modules/user-auth/services/user-session.service.js";
import { deletion_grace_ms } from "@modules/user-auth/constants/user-auth.constants.js";
import { googleToken, jwksResponse } from "../helpers/google.js";
import { OutboxModel } from "@shared/outbox/outbox.model.js";
import { connectIsolatedDb } from "./helpers.js";
import { driveOutbox, waitForOutboxMail } from "./outbox-drive.js";

interface Sent {
    to: string;
    subject: string;
    text: string;
}

const mail = vi.hoisted(() => ({ sent: [] as Sent[] }));

vi.mock("@utils/mailer.js", () => ({
    mailer: {
        isConfigured: () => true,
        send: (message: Sent) => {
            mail.sent.push(message);
            return Promise.resolve({
                accepted: true,
                messageId: "test-message",
                response: "250 ok",
            });
        },
        verify: () => Promise.resolve(true),
        close: () => Promise.resolve(),
    },
}));

const secret = "test-user-bff-secret-0123456789-abcdefgh";
const base = "/api/v1/auth";
const password = "Strong-Pass-1";

let app: Express;
let cleanup: () => Promise<void>;
let counter = 0;
let ipCounter = 0;

beforeAll(async () => {
    cleanup = await connectIsolatedDb("userdata");
    await Promise.all([
        UserModel.init(),
        UserRoleModel.init(),
        UserSessionModel.init(),
        UserTokenModel.init(),
        UserVerificationCodeModel.init(),
        OutboxModel.init(),
    ]);
    vi.stubGlobal(
        "fetch",
        vi.fn(async () => jwksResponse()),
    );
    const { AppFactory } = await import("@app");
    app = AppFactory.create({ rateLimit: false });
});

afterAll(async () => {
    vi.unstubAllGlobals();
    await cleanup();
});

beforeEach(() => {
    mail.sent.length = 0;
});

const bff = (token?: string) => ({
    "x-user-bff-key": secret,
    "x-user-client-ip": `10.9.${Math.floor(++ipCounter / 250)}.${(ipCounter % 250) + 1}`,
    ...(token && { authorization: `Bearer ${token}` }),
});

const makeUser = async (extra: object = {}) => {
    const user = await userRepository.create({
        email: `data${++counter}@example.com`,
        name: "Data Person",
        status: "active",
        passwordHash: await hashPassword(password),
        termsVersion: "draft-1",
        termsAcceptedAt: new Date(),
        ...extra,
    });
    await UserRoleModel.create({ userId: user._id, role: "client" });
    const { token } = await userSessionService.create(user, true, { userAgent: "TestBrowser/1" });
    return { user, token };
};

const api = (method: "get" | "post" | "delete", path: string, token: string, body?: object) =>
    request(app)
        [method](`${base}${path}`)
        .set(bff(token))
        .send(body ?? {});

const profile = async (token: string) => (await api("get", "/profile", token)).body.data;
const linkToken = async (to: string): Promise<string> => {
    await driveOutbox();
    const text = mail.sent.filter((m) => m.to === to).at(-1)?.text ?? "";
    return /token=([\w-]{20,})/.exec(text)?.[1] ?? "";
};

describe("account deletion", () => {
    it("needs the password and says nothing about the account when it is wrong", async () => {
        const { token } = await makeUser();
        expect((await api("post", "/account/deletion", token, {})).status).toBe(400);
        expect(
            (await api("post", "/account/deletion", token, { password: "Wrong-Pass-9" })).status,
        ).toBe(401);
        expect((await profile(token)).deletionScheduledAt).toBeNull();
    });

    it("schedules deletion 14 days out, emails, audits, and repeats the same date", async () => {
        const { user, token } = await makeUser();
        const first = await api("post", "/account/deletion", token, { password });
        expect(first.status).toBe(200);

        const at = new Date(first.body.data.scheduledFor).getTime();
        expect(Math.abs(at - (Date.now() + deletion_grace_ms))).toBeLessThan(60_000);
        expect((await profile(token)).deletionScheduledAt).toBe(first.body.data.scheduledFor);

        const again = await api("post", "/account/deletion", token, { password });
        expect(again.body.data.scheduledFor).toBe(first.body.data.scheduledFor);

        await waitForOutboxMail(() =>
            mail.sent.some((m) => m.to === user.email && /deleted/i.test(m.subject)),
        );
        const events = await AuditEventModel.find({
            event: "user.deletion_requested",
            actorId: user._id,
        })
            .lean()
            .exec();
        expect(events).toHaveLength(1);
        expect(events[0]?.metadata).toEqual({ method: "password" });
    });

    it("can be cancelled, and cancelling twice is harmless", async () => {
        const { token } = await makeUser();
        await api("post", "/account/deletion", token, { password });
        expect((await api("delete", "/account/deletion", token)).status).toBe(204);
        expect((await profile(token)).deletionScheduledAt).toBeNull();
        expect((await api("delete", "/account/deletion", token)).status).toBe(204);
    });

    it("is cancelled by signing in again", async () => {
        const { user, token } = await makeUser();
        await api("post", "/account/deletion", token, { password });

        const login = await request(app)
            .post(`${base}/login`)
            .set(bff())
            .send({ email: user.email, password });
        expect(login.status).toBe(200);
        expect((await profile(token)).deletionScheduledAt).toBeNull();
        const cancelled = await AuditEventModel.findOne({
            event: "user.deletion_cancelled",
            actorId: user._id,
        })
            .lean()
            .exec();
        expect(cancelled?.metadata).toEqual({ reason: "signed_in" });
    });

    it("lets a Google-only account confirm with a fresh Google sign-in", async () => {
        const claims = { sub: `sub-${Date.now()}`, email: `g${++counter}@example.com` };
        const { token } = await makeUser({
            email: claims.email,
            googleSubject: claims.sub,
            passwordHash: undefined,
        });

        expect((await api("post", "/account/deletion", token, { password })).status).toBe(403);
        const other = googleToken({ sub: "someone-else", email: claims.email });
        expect((await api("post", "/account/deletion", token, { idToken: other })).status).toBe(
            401,
        );
        const mine = await api("post", "/account/deletion", token, {
            idToken: googleToken(claims),
        });
        expect(mine.status).toBe(200);
    });
});

describe("erasure", () => {
    it("erases personal data once the period is over, and only then", async () => {
        const { user, token } = await makeUser({ phone: "+8801700000000" });
        await api("post", "/account/deletion", token, { password });
        const { email } = user;

        expect(await userDataService.erasePending(new Date())).toBe(0);
        expect((await userRepository.findById(user._id))?.status).toBe("active");

        const later = new Date(Date.now() + deletion_grace_ms + 60_000);
        expect(await userDataService.erasePending(later)).toBeGreaterThanOrEqual(1);

        const row = await UserModel.findById(user._id).select("+passwordHash").lean().exec();
        expect(row).toMatchObject({ status: "deleted", name: "Deleted user" });
        expect(row?.email).toBe(`erased-${user._id.toString()}@erased.invalid`);
        expect(row?.passwordHash).toBeUndefined();
        expect(row?.phone).toBeUndefined();
        expect(row?.googleSubject).toBeUndefined();
        expect(row?.deletionScheduledAt).toBeUndefined();
        expect(row?.erasedAt).toBeDefined();
        expect(await UserSessionModel.countDocuments({ userId: user._id })).toBe(0);
        expect(await UserRoleModel.countDocuments({ userId: user._id })).toBe(0);

        const erased = await AuditEventModel.find({
            event: "user.account_erased",
            actorId: user._id,
        })
            .lean()
            .exec();
        expect(erased).toHaveLength(1);
        expect(JSON.stringify(erased)).not.toContain(email);

        await waitForOutboxMail(() =>
            mail.sent.some((m) => m.to === email && /deleted/i.test(m.subject)),
        );
        expect((await api("get", "/profile", token)).status).toBe(401);
        expect(
            (await request(app).post(`${base}/login`).set(bff()).send({ email, password })).status,
        ).toBe(401);
    });

    it("anonymises the customer's briefs and keeps the text (DS-11)", async () => {
        const { user, token } = await makeUser();
        const created = await request(app)
            .post(`${base}/briefs`)
            .set(bff(token))
            .send({ text: "A marketplace where sellers list items and buyers pay by card." });
        expect(created.status).toBe(200);
        const briefId = created.body.data.id as string;
        await request(app)
            .post(`${base}/briefs/${briefId}/submit`)
            .set(bff(token))
            .send({ version: 1 });

        await api("post", "/account/deletion", token, { password });
        await userDataService.erasePending(new Date(Date.now() + deletion_grace_ms + 60_000));

        const brief = await BriefModel.findById(briefId).lean().exec();
        // The text stays — it is the basis of what was agreed — and the person is gone.
        expect(brief?.text).toMatch(/marketplace where sellers/);
        expect(brief?.userId).toBeNull();
        expect(brief?.anonymisedAt).not.toBeNull();
        expect(brief?.status).toBe("submitted");

        const audit = await AuditEventModel.findOne({ event: "brief.anonymised" }).lean().exec();
        expect(audit?.metadata).toMatchObject({ briefs: 1 });
    });

    it("frees the email address for a new sign-up", async () => {
        const { user, token } = await makeUser();
        const { email } = user;
        await api("post", "/account/deletion", token, { password });
        await userDataService.erasePending(new Date(Date.now() + deletion_grace_ms + 60_000));

        const signUp = await request(app)
            .post(`${base}/signup`)
            .set(bff())
            .send({ email, name: "Fresh Start", password, role: "client", acceptTerms: true });
        expect(signUp.status).toBe(202);
        expect((await userRepository.findByEmail(email))?.name).toBe("Fresh Start");
    });
});

describe("data export", () => {
    it("emails a link, then returns the account's data once", async () => {
        const { user, token } = await makeUser({ phone: "+8801700000000" });
        await UserRoleModel.updateOne({ userId: user._id }, { $set: { role: "agency" } });
        await AuditEventModel.collection.insertOne({
            event: "user.login_succeeded",
            actorId: user._id,
            ip: "203.0.113.77",
            metadata: {},
            createdAt: new Date(),
        });

        expect((await api("post", "/account/export", token)).status).toBe(202);
        await waitForOutboxMail(() => mail.sent.some((m) => m.to === user.email));
        const link = await linkToken(user.email);

        const res = await api("post", "/account/export/download", token, { token: link });
        expect(res.status).toBe(200);
        expect(res.body.data).toMatchObject({
            account: {
                email: user.email,
                name: "Data Person",
                phone: "+8801700000000",
                roles: ["agency"],
                signInMethods: ["password"],
            },
            consents: { termsVersion: "draft-1" },
            devices: [{ device: "TestBrowser/1" }],
        });
        expect(res.body.data.activity).toEqual(
            expect.arrayContaining([
                expect.objectContaining({ event: "user.login_succeeded", ip: "203.0.113.0" }),
            ]),
        );
        const text = JSON.stringify(res.body);
        expect(text).not.toMatch(/passwordHash|argon2|203\.0\.113\.77/);

        const replay = await api("post", "/account/export/download", token, { token: link });
        expect(replay.status).toBe(400);
        const events = await AuditEventModel.find({ actorId: user._id, event: /export/ })
            .lean()
            .exec();
        expect(events.map((e) => e.event).sort()).toEqual([
            "user.export_downloaded",
            "user.export_requested",
        ]);
    });

    it("refuses a link for another account, an expired link and a made-up one", async () => {
        const owner = await makeUser();
        const stranger = await makeUser();
        await api("post", "/account/export", owner.token);
        await waitForOutboxMail(() => mail.sent.some((m) => m.to === owner.user.email));
        const link = await linkToken(owner.user.email);

        expect(
            (await api("post", "/account/export/download", stranger.token, { token: link })).status,
        ).toBe(400);
        expect(
            (await api("post", "/account/export/download", owner.token, { token: "z".repeat(43) }))
                .status,
        ).toBe(400);

        await UserTokenModel.updateMany(
            { userId: owner.user._id },
            { $set: { expiresAt: new Date(Date.now() - 1000) } },
        );
        expect(
            (await api("post", "/account/export/download", owner.token, { token: link })).status,
        ).toBe(400);
    });

    it("sends no second link within a minute", async () => {
        const { user, token } = await makeUser();
        await api("post", "/account/export", token);
        await api("post", "/account/export", token);
        await waitForOutboxMail(() => mail.sent.filter((m) => m.to === user.email).length === 1);
    });
});

describe("shortenIp", () => {
    it("keeps the network, drops the host", () => {
        expect(shortenIp("203.0.113.77")).toBe("203.0.113.0");
        expect(shortenIp("2001:db8:abcd:12::1")).toBe("2001:db8:abcd::");
        expect(shortenIp(undefined)).toBeNull();
        expect(shortenIp("garbage")).toBeNull();
    });
});
