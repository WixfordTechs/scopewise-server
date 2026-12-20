import express, { type Express } from "express";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { Types } from "mongoose";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { connectIsolatedDb } from "./helpers.js";
import type * as MalwareScannerModule from "@modules/media/services/malware-scanner.js";
import type { MetricsRegistry as MetricsRegistryClass } from "@middleware/metrics.middleware.js";
import { ServiceUnavailableError } from "@shared/errors/app.error.js";
import { AuditEventModel } from "@shared/audit/audit.model.js";
import { IdempotencyModel } from "@shared/idempotency/idempotency.model.js";
import { OutboxModel } from "@shared/outbox/outbox.model.js";
import { UserModel } from "@modules/user-auth/models/user.model.js";
import { UserRoleModel } from "@modules/user-auth/models/user-role.model.js";
import { UserSessionModel } from "@modules/user-auth/models/user-session.model.js";
import { UserNotificationModel } from "@modules/notifications/models/user-notification.model.js";
import { MediaModel } from "@modules/media/models/media.model.js";
import { AttachmentModel } from "@modules/media/models/attachment.model.js";
import { ProjectModel } from "@modules/marketplace/models/project.model.js";
import { hashPassword } from "@shared/security/password.service.js";
import { ErrorMiddleware } from "@middleware/error.middleware.js";
import { RequestTimeoutMiddleware } from "@middleware/request-timeout.middleware.js";
import { requireUploadSlot } from "@shared/media/upload-concurrency.middleware.js";

vi.hoisted(() => {
    process.env.UPLOAD_CONCURRENCY = "2";
});

interface StoredMediaShape {
    readonly publicId: string;
    readonly url: string;
    readonly resourceType: string;
    readonly format: string;
    readonly bytes: number;
    readonly width: number;
    readonly height: number;
    readonly deliveryType: string;
}

const controls = vi.hoisted(() => {
    let seq = 0;
    const makeStored = (input: {
        scope: string;
        filename?: string;
        bytes: Buffer;
        deliveryType?: string;
    }): StoredMediaShape => {
        seq += 1;
        const publicId = `scopewise/${input.scope}/gate-${seq}`;
        return {
            publicId,
            url: `https://res.cloudinary.com/test-cloud/raw/private/v1/${publicId}`,
            resourceType: "raw",
            format: (input.filename ?? "").split(".").pop() ?? "",
            bytes: input.bytes.byteLength,
            width: 0,
            height: 0,
            deliveryType: input.deliveryType ?? "upload",
        };
    };
    return {
        scanCalls: 0,
        uploadCalls: 0,
        destroyCalls: 0,
        scanBehavior: null as
            | ((
                  bytes: Uint8Array,
              ) => Promise<{ status: "clean" } | { status: "infected"; signature: string }>)
            | null,
        uploadBehavior: null as
            | ((input: {
                  scope: string;
                  filename?: string;
                  bytes: Buffer;
                  deliveryType?: string;
              }) => Promise<StoredMediaShape>)
            | null,
        makeStored,
        reset(): void {
            controls.scanCalls = 0;
            controls.uploadCalls = 0;
            controls.destroyCalls = 0;
            controls.scanBehavior = null;
            controls.uploadBehavior = null;
        },
    };
});

vi.mock("@modules/media/services/malware-scanner.js", async (importOriginal) => {
    const actual = await importOriginal<typeof MalwareScannerModule>();
    return {
        ...actual,
        malwareScanner: {
            scan: (bytes: Buffer) => {
                controls.scanCalls += 1;
                return controls.scanBehavior
                    ? controls.scanBehavior(bytes)
                    : Promise.resolve({ status: "clean" as const });
            },
            healthCheck: () => Promise.resolve(),
        },
    };
});

vi.mock("@shared/media/cloudinary.storage.js", () => ({
    mediaStorage: {
        isConfigured: () => true,
        upload: (input: {
            scope: string;
            filename?: string;
            bytes: Buffer;
            deliveryType?: string;
        }) => {
            controls.uploadCalls += 1;
            return controls.uploadBehavior
                ? controls.uploadBehavior(input)
                : Promise.resolve(controls.makeStored(input));
        },
        destroy: (_publicId: string) => {
            controls.destroyCalls += 1;
            return Promise.resolve(true);
        },
        signedDownloadUrl: (input: {
            publicId: string;
            deliveryType: string;
            ttlSeconds: number;
        }) => {
            const expiresAtSeconds = Math.floor(Date.now() / 1000) + input.ttlSeconds;
            return {
                url:
                    `https://api.cloudinary.com/v1_1/test-cloud/raw/download?public_id=` +
                    `${encodeURIComponent(input.publicId)}&type=${input.deliveryType}` +
                    `&expires_at=${expiresAtSeconds}&signature=test`,
                expiresAt: new Date(expiresAtSeconds * 1000).toISOString(),
            };
        },
    },
}));

const user_bff = "test-user-bff-secret-0123456789-abcdefgh";
const prefix = "/api/v1/auth";

let app: Express;
let cleanup: () => Promise<void>;
let MetricsRegistry: typeof MetricsRegistryClass;
let seq = 0;

const deferred = () => {
    let resolve!: () => void;
    const promise = new Promise<void>((done) => {
        resolve = done;
    });
    return { promise, resolve };
};

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

beforeAll(async () => {
    cleanup = await connectIsolatedDb("upload-concurrency");
    await Promise.all([
        AuditEventModel.init(),
        IdempotencyModel.init(),
        OutboxModel.init(),
        UserModel.init(),
        UserRoleModel.init(),
        UserSessionModel.init(),
        UserNotificationModel.init(),
        MediaModel.init(),
        AttachmentModel.init(),
        ProjectModel.init(),
    ]);
    const [{ AppFactory }, metrics] = await Promise.all([
        import("@app"),
        import("@middleware/metrics.middleware.js"),
    ]);
    app = AppFactory.create({ rateLimit: false });
    MetricsRegistry = metrics.MetricsRegistry;
});

afterAll(async () => {
    await cleanup();
});

beforeEach(() => {
    controls.reset();
});

const metricValue = async (name: string): Promise<number> => {
    const text = await MetricsRegistry.get().render();
    const matcher = new RegExp(`^${name}(?:\\{[^}]*\\})?\\s+([-+eE0-9.]+)$`);
    for (const entry of text.split("\n")) {
        const match = matcher.exec(entry.trim());
        if (match) return Number(match[1]);
    }
    return 0;
};

const waitFor = async (
    predicate: () => Promise<boolean> | boolean,
    timeoutMs = 4_000,
): Promise<void> => {
    const startedAt = Date.now();
    while (Date.now() - startedAt < timeoutMs) {
        if (await predicate()) return;
        await sleep(10);
    }
    throw new Error("timed out waiting for condition");
};

const person = async (role: "client" | "agency") => {
    seq += 1;
    const user = await UserModel.create({
        email: `upload-gate-${seq}@example.com`,
        name: `Upload Gate ${seq}`,
        status: "active",
        passwordHash: await hashPassword("Strong-Pass-1"),
        termsVersion: "draft-1",
        termsAcceptedAt: new Date(),
        emailVerifiedAt: new Date(),
    });
    await UserRoleModel.create({ userId: user._id, role });
    const session = await import("@modules/user-auth/services/user-session.service.js").then(
        ({ userSessionService }) => userSessionService.create(user, true),
    );
    return { id: user._id.toString(), token: session.token };
};

const pdf = (text = "upload gate") =>
    Buffer.concat([Buffer.from("%PDF-1.4\n"), Buffer.from(text), Buffer.from("\n%%EOF\n")]);

const headers = (token: string) => ({
    "x-user-bff-key": user_bff,
    authorization: `Bearer ${token}`,
});

const uploadProfile = (token: string, filename = "doc.pdf", bytes = pdf()) =>
    request(app)
        .post(`${prefix}/profile/media/portfolio`)
        .set(headers(token))
        .set("Content-Type", "application/pdf")
        .set("x-file-name", encodeURIComponent(filename))
        .send(bytes);

const uploadProject = (token: string, projectId: string, filename = "doc.pdf", bytes = pdf()) =>
    request(app)
        .post(`${prefix}/market/projects/${projectId}/files`)
        .set(headers(token))
        .set("Content-Type", "application/pdf")
        .set("x-file-name", encodeURIComponent(filename))
        .send(bytes);

describe("upload concurrency gate (actual route/service integration)", () => {
    it("caps concurrent uploads, rejects excess before scanning/buffering, and releases slots after success", async () => {
        const agency = await person("agency");
        const gates = [deferred(), deferred()];
        let call = 0;
        controls.uploadBehavior = async (input) => {
            const gate = gates[call];
            call += 1;
            await gate!.promise;
            return controls.makeStored(input);
        };
        const baseScanCalls = controls.scanCalls;
        const rejectedBefore = await metricValue("upload_concurrency_rejections_total");

        const first = uploadProfile(agency.token, "first.pdf").then((response) => response);
        const second = uploadProfile(agency.token, "second.pdf").then((response) => response);
        await waitFor(async () => (await metricValue("upload_active_operations")) === 2);
        await waitFor(() => controls.uploadCalls === 2);

        const rejected = await uploadProfile(agency.token, "third.pdf");
        expect(rejected.status).toBe(503);
        expect(rejected.headers["retry-after"]).toBe("1");
        expect(rejected.body).toMatchObject({
            success: false,
            error: { code: "SERVICE_UNAVAILABLE" },
        });
        // The excess request never reached the body scanner or storage.
        expect(controls.uploadCalls).toBe(2);
        expect(controls.scanCalls - baseScanCalls).toBe(2);
        expect(await metricValue("upload_concurrency_rejections_total")).toBe(rejectedBefore + 1);
        expect(await metricValue("upload_active_operations")).toBe(2);

        gates[0]!.resolve();
        gates[1]!.resolve();
        const [one, two] = await Promise.all([first, second]);
        expect(one.status).toBe(200);
        expect(two.status).toBe(200);
        await waitFor(async () => (await metricValue("upload_active_operations")) === 0);

        controls.uploadBehavior = null;
        const after = await uploadProfile(agency.token, "after.pdf");
        expect(after.status).toBe(200);
        expect(await metricValue("upload_active_operations")).toBe(0);
    });

    it("releases slots after validation, scanner and storage failures without leaking across repetitions", async () => {
        const agency = await person("agency");

        // Validation failure (bad filename extension) at the route/service level.
        const spoofed = await uploadProfile(agency.token, "bad.png", pdf());
        expect(spoofed.status).toBe(400);
        expect(await metricValue("upload_active_operations")).toBe(0);

        // Scanner failure (503) repeated more times than the concurrency limit.
        controls.scanBehavior = () => Promise.reject(new Error("clamd down"));
        for (let index = 0; index < 8; index += 1) {
            const failed = await uploadProfile(agency.token, `scanner-${index}.pdf`);
            expect(failed.status).toBe(503);
            expect(failed.body.error.code).toBe("SERVICE_UNAVAILABLE");
            expect(await metricValue("upload_active_operations")).toBe(0);
        }

        // Storage failure (503) repeated.
        controls.scanBehavior = null;
        controls.uploadBehavior = () =>
            Promise.reject(new ServiceUnavailableError("cloudinary down"));
        for (let index = 0; index < 5; index += 1) {
            const failed = await uploadProfile(agency.token, `storage-${index}.pdf`);
            expect(failed.status).toBe(503);
            expect(failed.body.error.code).toBe("SERVICE_UNAVAILABLE");
            expect(await metricValue("upload_active_operations")).toBe(0);
        }

        // Both slots are still available after all failures: two simultaneous slow uploads both run.
        controls.uploadBehavior = null;
        const gates = [deferred(), deferred()];
        let call = 0;
        controls.uploadBehavior = async (input) => {
            const gate = gates[call];
            call += 1;
            await gate!.promise;
            return controls.makeStored(input);
        };
        const first = uploadProfile(agency.token, "post-failure-1.pdf").then(
            (response) => response,
        );
        const second = uploadProfile(agency.token, "post-failure-2.pdf").then(
            (response) => response,
        );
        await waitFor(async () => (await metricValue("upload_active_operations")) === 2);
        gates[0]!.resolve();
        gates[1]!.resolve();
        const [one, two] = await Promise.all([first, second]);
        expect(one.status).toBe(200);
        expect(two.status).toBe(200);
        await waitFor(async () => (await metricValue("upload_active_operations")) === 0);
    });

    it("releases slots after client disconnect during an upload", async () => {
        const agency = await person("agency");
        const server = http.createServer(app);
        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
        const port = (server.address() as AddressInfo).port;
        const abortedRequests: http.ClientRequest[] = [];

        try {
            for (let index = 0; index < 2; index += 1) {
                const req = http.request({
                    host: "127.0.0.1",
                    port,
                    path: `${prefix}/profile/media/portfolio`,
                    method: "POST",
                    headers: {
                        ...headers(agency.token),
                        "content-type": "application/pdf",
                        "x-file-name": `abort-${index}.pdf`,
                        "content-length": String(1024 * 1024),
                    },
                });
                req.on("error", () => undefined);
                req.write(Buffer.alloc(1024));
                abortedRequests.push(req);
            }
            await waitFor(async () => (await metricValue("upload_active_operations")) === 2);
            for (const req of abortedRequests) req.destroy();
            await waitFor(async () => (await metricValue("upload_active_operations")) === 0);

            controls.uploadBehavior = null;
            const after = await uploadProfile(agency.token, "after-disconnect.pdf");
            expect(after.status).toBe(200);
            expect(await metricValue("upload_active_operations")).toBe(0);
        } finally {
            for (const req of abortedRequests) req.destroy();
            server.closeAllConnections?.();
            await new Promise<void>((resolve) => server.close(() => resolve()));
        }
    });

    it("releases slots after request timeout and unexpected route exceptions", async () => {
        const timeoutApp = express();
        timeoutApp.use(new RequestTimeoutMiddleware(120).handle());
        timeoutApp.use(requireUploadSlot());
        timeoutApp.post("/slow", (_req, _res) => {
            // Intentionally never responds; the request-timeout middleware ends it with 503.
        });
        timeoutApp.post("/boom", () => {
            throw new Error("unexpected route failure");
        });
        timeoutApp.post("/fast", (_req, res) => {
            res.json({ ok: true });
        });
        timeoutApp.use(ErrorMiddleware.handle());

        const timedOut = await request(timeoutApp).post("/slow").send("slow");
        expect(timedOut.status).toBe(503);
        expect(timedOut.body.error.code).toBe("REQUEST_TIMEOUT");
        await waitFor(async () => (await metricValue("upload_active_operations")) === 0);
        expect((await request(timeoutApp).post("/fast").send("fast")).status).toBe(200);

        const boom = await request(timeoutApp).post("/boom").send("boom");
        expect(boom.status).toBe(500);
        await waitFor(async () => (await metricValue("upload_active_operations")) === 0);
        expect((await request(timeoutApp).post("/fast").send("fast")).status).toBe(200);

        // Body-parser validation failure (raw limit exceeded) also releases its slot.
        const parserApp = express();
        parserApp.use(requireUploadSlot());
        parserApp.post("/tiny", express.raw({ type: () => true, limit: "100b" }), (_req, res) => {
            res.json({ ok: true });
        });
        parserApp.post("/fast", (_req, res) => {
            res.json({ ok: true });
        });
        parserApp.use(ErrorMiddleware.handle());
        const tooLarge = await request(parserApp).post("/tiny").send(Buffer.alloc(512));
        expect(tooLarge.status).toBe(400);
        expect(tooLarge.body.error.code).toBe("BAD_REQUEST");
        await waitFor(async () => (await metricValue("upload_active_operations")) === 0);
        expect((await request(parserApp).post("/fast").send("fast")).status).toBe(200);
    });

    it("protects the project-files upload route with the same gate", async () => {
        const client = await person("client");
        const project = await ProjectModel.create({
            clientId: new Types.ObjectId(client.id),
            title: "Upload gate project",
            budgetMinor: 1_000,
            status: "published",
            postedAt: new Date(),
        });
        const gates = [deferred(), deferred()];
        let call = 0;
        controls.uploadBehavior = async (input) => {
            const gate = gates[call];
            call += 1;
            await gate!.promise;
            return controls.makeStored(input);
        };
        const first = uploadProject(client.token, project._id.toString(), "p1.pdf").then(
            (response) => response,
        );
        const second = uploadProject(client.token, project._id.toString(), "p2.pdf").then(
            (response) => response,
        );
        await waitFor(async () => (await metricValue("upload_active_operations")) === 2);
        await waitFor(() => controls.uploadCalls === 2);

        const rejected = await uploadProject(client.token, project._id.toString(), "p3.pdf");
        expect(rejected.status).toBe(503);
        expect(rejected.headers["retry-after"]).toBe("1");
        expect(rejected.body.error.code).toBe("SERVICE_UNAVAILABLE");

        gates[0]!.resolve();
        gates[1]!.resolve();
        const [one, two] = await Promise.all([first, second]);
        expect(one.status).toBe(200);
        expect(two.status).toBe(200);
        await waitFor(async () => (await metricValue("upload_active_operations")) === 0);
    });
});
