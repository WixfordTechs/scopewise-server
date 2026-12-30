/**
 * Manual sandbox verification against the real ShurjoPay public Sandbox.
 *
 * Not part of the test suite (it needs the network and the SP_* sandbox credentials). It boots an isolated
 * throwaway MongoDB replica set, seeds one eligible milestone and drives the public payment routes:
 * initiate → real sandbox checkout URL → verify. No real money exists in the sandbox.
 *
 *   node --env-file=.env --import tsx scripts/sp-sandbox-check.ts
 */
import { readFileSync } from "node:fs";
import { MongoMemoryReplSet } from "mongodb-memory-server";

const envFile = readFileSync(new URL("../.env", import.meta.url), "utf8");
const fromFile = (name: string): string =>
    envFile
        .split("\n")
        .find((line) => line.startsWith(`${name}=`))
        ?.slice(name.length + 1)
        .trim() ?? "";

const main = async (): Promise<number> => {
    const replSet = await MongoMemoryReplSet.create({
        binary: { version: process.env.MONGOMS_VERSION ?? "8.2.6" },
        replSet: { count: 1, storageEngine: "wiredTiger", ip: "127.0.0.1" },
    });
    process.env.NODE_ENV = "development";
    process.env.PORT = "5099";
    process.env.LOG_LEVEL = "fatal";
    process.env.MONGODB_URI = replSet.getUri();
    process.env.USER_BFF_SECRET = "check-user-bff-secret-0123456789-abcdefgh";
    process.env.STAFF_BFF_SECRET = "check-staff-bff-secret-0123456789-abcdefgh";
    process.env.SP_ENDPOINT = fromFile("SP_ENDPOINT");
    process.env.SP_USERNAME = fromFile("SP_USERNAME");
    process.env.SP_PASSWORD = fromFile("SP_PASSWORD");
    process.env.SP_PREFIX = fromFile("SP_PREFIX");
    process.env.SP_RETURN_URL = fromFile("SP_RETURN_URL");

    process.env.PAYMENT_ENABLED_PROVIDERS = "shurjopay";
    process.env.PAYMENT_DEFAULT_PROVIDER = "shurjopay";

    const mongoose = (await import("mongoose")).default;
    const request = (await import("supertest")).default;
    const { AppFactory } = await import("@app");
    await mongoose.connect(process.env.MONGODB_URI);
    const app = AppFactory.create({ rateLimit: false });

    const { UserModel } = await import("@modules/user-auth/models/user.model.js");
    const { UserRoleModel } = await import("@modules/user-auth/models/user-role.model.js");
    const { AgencyProfileModel } = await import("@modules/profile/models/agency-profile.model.js");
    const { ProjectModel } = await import("@modules/marketplace/models/project.model.js");
    const { MilestoneModel } = await import("@modules/delivery/models/milestone.model.js");
    const { AgreementModel } = await import("@modules/delivery/models/agreement.model.js");
    const { userSessionService } =
        await import("@modules/user-auth/services/user-session.service.js");

    const client = await UserModel.create({
        email: `sp-check-client-${Date.now()}@example.com`,
        name: "Sandbox Client",
        status: "active",
        termsVersion: "draft-1",
        termsAcceptedAt: new Date(),
        emailVerifiedAt: new Date(),
        phone: "01700000000",
    });
    await UserRoleModel.create({ userId: client._id, role: "client" });
    const agency = await UserModel.create({
        email: `sp-check-agency-${Date.now()}@example.com`,
        name: "Sandbox Studio",
        status: "active",
        termsVersion: "draft-1",
        termsAcceptedAt: new Date(),
        emailVerifiedAt: new Date(),
    });
    await UserRoleModel.create({ userId: agency._id, role: "agency" });
    await AgencyProfileModel.create({
        userId: agency._id,
        slug: `sp-check-${Date.now()}`,
        agencyName: "Sandbox Studio",
        tier: "listed",
    });
    const project = await ProjectModel.create({
        clientId: client._id,
        agencyId: agency._id,
        title: "Sandbox payment check",
        budgetMinor: 2_000_000,
        status: "published",
        planStatus: "accepted",
    });
    const milestone = await MilestoneModel.create({
        projectId: project._id,
        number: 1,
        scope: "Sandbox verification",
        amountMinor: 1_000_000,
        state: "in_progress",
    });
    await AgreementModel.create({
        projectId: project._id,
        version: 1,
        scopeVersion: 1,
        text: "Sandbox check agreement",
        checksum: "0".repeat(64),
        lockedAt: new Date(),
        lockedBy: "client",
    });
    const issued = await userSessionService.create(client, true);
    const headers = {
        "x-user-bff-key": process.env.USER_BFF_SECRET,
        "x-user-client-ip": "10.20.30.40",
        authorization: `Bearer ${issued.token}`,
    };
    const prefix = "/api/v1/auth";

    const initiated = await request(app)
        .post(`${prefix}/market/milestones/${milestone.id}/payments`)
        .set(headers)
        .send({});
    console.log(
        "INITIATE",
        initiated.status,
        JSON.stringify(initiated.body.data ?? initiated.body),
    );
    const providerOrderId = initiated.body?.data?.providerOrderId as string | undefined;
    const checkoutUrl = initiated.body?.data?.checkoutUrl as string | undefined;
    if (initiated.status !== 200 || !providerOrderId || !checkoutUrl) {
        console.log("STOP: initiate did not return a sandbox checkout.");
        await mongoose.disconnect();
        await replSet.stop({ doCleanup: true, force: true });
        return 1;
    }
    console.log("CHECKOUT_HOST", new URL(checkoutUrl).host);

    const verified = await request(app)
        .post(`${prefix}/market/payments/verify`)
        .set(headers)
        .send({ providerOrderId, provider: "shurjopay" });
    console.log("VERIFY", verified.status, JSON.stringify(verified.body.data ?? verified.body));

    const again = await request(app)
        .post(`${prefix}/market/payments/verify`)
        .set(headers)
        .send({ providerOrderId, provider: "shurjopay" });
    console.log(
        "VERIFY_REPLAY",
        again.status,
        JSON.stringify(again.body.data?.status ?? again.body),
    );

    const history = await request(app)
        .get(`${prefix}/market/projects/${project.id}/payments`)
        .set(headers);
    console.log(
        "HISTORY",
        history.status,
        JSON.stringify(
            (history.body.data?.payments ?? []).map((row: { status: string }) => row.status),
        ),
    );

    await mongoose.disconnect();
    await replSet.stop({ doCleanup: true, force: true });
    return 0;
};

main().then(
    (code) => process.exit(code),
    (error) => {
        console.error("SANDBOX CHECK FAILED", error);
        process.exit(1);
    },
);
