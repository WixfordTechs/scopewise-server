import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { MongoMemoryReplSet } from "mongodb-memory-server";
import mongoose from "mongoose";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { hashPassword } from "@shared/security/password.service.js";

const { MongoClient } = mongoose.mongo;
type Client = InstanceType<typeof MongoClient>;
const run = promisify(execFile);
const db = "scopewise_roles";
const root = { user: "root", pwd: "root-pass-123" };
const app = { user: "app_user", pwd: "app-pass-123" };
const deploy = { user: "deploy_user", pwd: "deploy-pass-123" };

let replSet: MongoMemoryReplSet;
let hosts: string;
let rootClient: Client;

const uriFor = (creds: { user: string; pwd: string }, authSource: string): string =>
    `mongodb://${creds.user}:${creds.pwd}@${hosts}/${db}?authSource=${authSource}&replicaSet=testset`;

const script = (file: string, env: Record<string, string>) =>
    run("node", ["--import", "tsx", file], {
        env: { PATH: process.env.PATH ?? "", NODE_ENV: "development", LOG_LEVEL: "fatal", ...env },
    }).then(
        (result) => ({ code: 0, out: result.stdout }),
        (error: { code?: number; stdout?: string; stderr?: string }) => ({
            code: error.code ?? 1,
            out: `${error.stdout ?? ""}${error.stderr ?? ""}`,
        }),
    );

beforeAll(async () => {
    replSet = await MongoMemoryReplSet.create({
        binary: { version: process.env.MONGOMS_VERSION ?? "8.2.6" },
        replSet: {
            count: 1,
            storageEngine: "wiredTiger",
            ip: "127.0.0.1",
            auth: { enable: true, customRootName: root.user, customRootPwd: root.pwd },
        },
    });
    hosts = new URL(replSet.getUri()).host;
    rootClient = await MongoClient.connect(uriFor(root, "admin"));
    const provisioned = await script("scripts/provision-db-roles.ts", {
        MONGODB_ADMIN_URI: uriFor(root, "admin"),
        MONGODB_DB_NAME: db,
        APP_DB_USER: app.user,
        APP_DB_PASSWORD: app.pwd,
        DEPLOY_DB_USER: deploy.user,
        DEPLOY_DB_PASSWORD: deploy.pwd,
    });
    expect(provisioned.code, provisioned.out).toBe(0);
}, 180_000);

afterAll(async () => {
    await mongoose.disconnect();
    await rootClient?.close();
    await replSet?.stop();
});

const envFor = (uri: string) => ({
    MONGODB_URI: uri,
    STAFF_BFF_SECRET: "test-bff-secret-0123456789-abcdefghijkl",
    USER_BFF_SECRET: "test-user-bff-secret-0123456789-abcdefgh",
});

describe("AUDIT-07 database roles", () => {
    it("provisions idempotently", async () => {
        const again = await script("scripts/provision-db-roles.ts", {
            MONGODB_ADMIN_URI: uriFor(root, "admin"),
            MONGODB_DB_NAME: db,
            APP_DB_USER: app.user,
            APP_DB_PASSWORD: app.pwd,
            DEPLOY_DB_USER: deploy.user,
            DEPLOY_DB_PASSWORD: deploy.pwd,
        });
        expect(again.code, again.out).toBe(0);
        expect(again.out).toContain("Updated role scopewise_app");
    });

    it("lets the deploy user build structure, and nothing else", async () => {
        const sync = await script("scripts/sync-indexes.ts", {
            ...envFor(uriFor(deploy, db)),
            INDEX_CHECK_ON_START: "false",
            ...{},
        });
        expect(sync.code, sync.out).toBe(1); // check mode: collections do not exist yet
        const applied = await run(
            "node",
            ["--import", "tsx", "scripts/sync-indexes.ts", "--apply"],
            {
                env: {
                    PATH: process.env.PATH ?? "",
                    NODE_ENV: "development",
                    LOG_LEVEL: "fatal",
                    ...envFor(uriFor(deploy, db)),
                },
            },
        );
        expect(applied.stdout).toContain("audit_events");

        const asDeploy = await MongoClient.connect(uriFor(deploy, db));
        await expect(asDeploy.db(db).collection("users").findOne({})).rejects.toMatchObject({
            code: 13,
        });
        await asDeploy.close();
    }, 120_000);

    it("lets the app user read and append audit events, but not change or remove them", async () => {
        const asApp = await MongoClient.connect(uriFor(app, db));
        const audit = asApp.db(db).collection("audit_events");
        const users = asApp.db(db).collection("users");
        try {
            const { insertedId } = await audit.insertOne({
                event: "staff.login_failed",
                metadata: {},
            });
            expect(await audit.findOne({ _id: insertedId })).not.toBeNull();
            await expect(
                audit.updateOne({ _id: insertedId }, { $set: { event: "x" } }),
            ).rejects.toMatchObject({ code: 13 });
            await expect(audit.deleteOne({ _id: insertedId })).rejects.toMatchObject({ code: 13 });
            await expect(audit.deleteMany({})).rejects.toMatchObject({ code: 13 });
            await expect(audit.drop()).rejects.toMatchObject({ code: 13 });
            await expect(audit.createIndex({ probe: 1 })).rejects.toMatchObject({ code: 13 });

            await users.insertOne({ email: "a@b.co" });
            expect(
                (await users.updateOne({ email: "a@b.co" }, { $set: { name: "A" } })).modifiedCount,
            ).toBe(1);
            expect((await users.deleteOne({ email: "a@b.co" })).deletedCount).toBe(1);
        } finally {
            await asApp.close();
        }
    });

    it("has a verification command that passes for the app user and fails for an unrestricted one", async () => {
        const restricted = await script("scripts/verify-audit-role.ts", envFor(uriFor(app, db)));
        expect(restricted.code, restricted.out).toBe(0);
        expect(restricted.out).toContain("refused  update");

        const unrestricted = await script(
            "scripts/verify-audit-role.ts",
            envFor(uriFor(root, "admin")),
        );
        expect(unrestricted.code).toBe(1);
        expect(unrestricted.out).toContain("ALLOWED  update");
    }, 120_000);

    it("is enough to run the real application as the app user", async () => {
        const checked = await script("scripts/sync-indexes.ts", envFor(uriFor(app, db)));
        expect(checked.code, checked.out).toBe(0);

        await mongoose.connect(uriFor(app, db), {
            autoIndex: false,
            autoCreate: false,
            serverSelectionTimeoutMS: 10_000,
        });
        const { StaffModel } = await import("@modules/staff-auth/models/staff.model.js");
        await StaffModel.collection.insertOne({
            email: "roles@example.com",
            name: "Roles",
            role: "admin",
            status: "active",
            passwordHash: await hashPassword("Admin@123456"),
            sessionIdleMinutes: 30,
            twoFactorEnabled: false,
            twoFactorSecret: null,
        });
        const { AppFactory } = await import("@app");
        const server = AppFactory.create({ rateLimit: false });
        const headers = {
            "x-staff-bff-key": "test-bff-secret-0123456789-abcdefghijkl",
            "x-staff-client-ip": "10.9.9.9",
        };

        const login = await request(server)
            .post("/api/v1/staff/auth/login")
            .set(headers)
            .send({ email: "roles@example.com", password: "Admin@123456" });
        expect(login.status, JSON.stringify(login.body)).toBe(200);
        const token = login.body.data.token as string;
        expect(
            (
                await request(server)
                    .get("/api/v1/staff/auth/me")
                    .set({ ...headers, authorization: `Bearer ${token}` })
            ).status,
        ).toBe(200);
        expect(
            (
                await request(server)
                    .post("/api/v1/staff/auth/logout")
                    .set({ ...headers, authorization: `Bearer ${token}` })
            ).status,
        ).toBe(204);

        const events = await rootClient
            .db(db)
            .collection("audit_events")
            .countDocuments({ event: { $in: ["staff.login_succeeded", "staff.logout"] } });
        expect(events).toBe(2);

        const userHeaders = {
            "x-user-bff-key": "test-user-bff-secret-0123456789-abcdefgh",
            "x-user-client-ip": "10.9.9.10",
        };
        const signup = await request(server).post("/api/v1/auth/signup").set(userHeaders).send({
            name: "Role Test",
            email: "role.test@example.com",
            password: "Strong-Pass-1",
            role: "client",
            acceptTerms: true,
        });
        expect(signup.status, JSON.stringify(signup.body)).toBeLessThan(300);
        const signupEvent = await rootClient
            .db(db)
            .collection("audit_events")
            .countDocuments({ event: "user.signed_up" });
        expect(signupEvent).toBe(1);
    }, 120_000);
});
