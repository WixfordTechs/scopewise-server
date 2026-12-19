import type { Express } from "express";
import { Types } from "mongoose";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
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
import { AttachmentModel } from "@modules/media/models/attachment.model.js";
import { MediaModel } from "@modules/media/models/media.model.js";
import { FileService, fileService } from "@modules/media/services/file.service.js";
import { eicar_test_signature } from "@modules/media/services/malware-scanner.js";
import { hashPassword } from "@shared/security/password.service.js";
import { connectIsolatedDb } from "./helpers.js";

/**
 * Files on a project (R5-01, R5-02): only the two parties reach them, the real bytes decide the type, a name with
 * contact details is refused (D8), the uploader is the only one who removes a file, and storage is never left with
 * bytes nobody tracks.
 */
const user_bff = "test-user-bff-secret-0123456789-abcdefgh";
const prefix = "/api/v1/auth";

const storage = vi.hoisted(() => ({
    destroyed: [] as string[],
    uploads: [] as { scope: string; deliveryType?: string }[],
    seq: 0,
}));

vi.mock("@shared/media/cloudinary.storage.js", () => ({
    mediaStorage: {
        isConfigured: () => true,
        upload: (input: {
            scope: string;
            filename?: string;
            bytes: Buffer;
            deliveryType?: string;
        }) => {
            storage.seq += 1;
            storage.uploads.push(input);
            const publicId = `scopewise/${input.scope}/test-${storage.seq}`;
            return Promise.resolve({
                publicId,
                url: `https://res.cloudinary.com/test-cloud/raw/private/v1/${publicId}`,
                resourceType: "raw",
                format: (input.filename ?? "").split(".").pop() ?? "",
                bytes: input.bytes.byteLength,
                width: 0,
                height: 0,
                deliveryType: input.deliveryType ?? "upload",
            });
        },
        // The real adapter asks Cloudinary for a signed, expiring link; the test stands the same shape in.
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
        destroy: (publicId: string) => {
            storage.destroyed.push(publicId);
            return Promise.resolve({ result: "ok" });
        },
    },
}));

let app: Express;
let cleanup: () => Promise<void>;
let ip = 0;
let seq = 0;

beforeAll(async () => {
    cleanup = await connectIsolatedDb("files");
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
        AttachmentModel.init(),
        MediaModel.init(),
        VerificationApplicationModel.init(),
    ]);
    const { AppFactory } = await import("@app");
    app = AppFactory.create({ rateLimit: false });
});
afterAll(async () => {
    await cleanup();
});

const headers = (token: string, withKey = true) => ({
    "x-user-bff-key": user_bff,
    "x-user-client-ip": `10.19.${Math.floor(++ip / 250)}.${(ip % 250) + 1}`,
    authorization: `Bearer ${token}`,
    ...(withKey
        ? { "idempotency-key": `4a718293-aaaa-4999-eaaa-${String(++seq).padStart(12, "0")}` }
        : {}),
});
const person = async (role: "client" | "agency", name: string) => {
    const user = await UserModel.create({
        email: `fl${++seq}@example.com`,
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
    await AgencyProfileModel.create({ userId: agency._id, agencyName: name, slug: `f-${++seq}` });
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
/** The upload route takes the file's own bytes, not JSON. */
const upload = (t: string, projectId: string, filename: string, bytes: Buffer, type: string) =>
    request(app)
        .post(`${prefix}/market/projects/${projectId}/files`)
        .set(headers(t))
        .set("Content-Type", type)
        .set("x-file-name", encodeURIComponent(filename))
        .send(bytes);

const pdf = (text = "ScopeWise"): Buffer =>
    Buffer.concat([Buffer.from("%PDF-1.4\n"), Buffer.from(text), Buffer.from("\n%%EOF\n")]);

/** A hired project: the two parties are the client and studio one. */
const hired = async () => {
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
    const bid = await post(agency.token, `/market/projects/${projectId}/bids`, {
        amountMinor: 60_000_000,
        weeks: 10,
        milestones: [{ scope: "All", sharePercent: 100 }],
    });
    await post(client.token, `/market/bids/${bid.body.data.id as string}/hire`);
    return { client, agency, projectId };
};

describe("files on a project", () => {
    it("stores the bytes, shows them to both parties and to nobody else", async () => {
        const { client, agency, projectId } = await hired();
        const uploaded = await upload(
            client.token,
            projectId,
            "discovery-notes.pdf",
            pdf(),
            "application/pdf",
        );
        expect(uploaded.status).toBe(200);
        expect(uploaded.body.data).toMatchObject({
            filename: "discovery-notes.pdf",
            contentType: "application/pdf",
            mine: true,
            // The upload was scanned before storage and answered clean (X-FILE-01).
            scan: "clean",
        });
        // Confidential files are stored private and reach the browser only as a short-lived signed link (X-FILE-02).
        expect(uploaded.body.data.url).toContain("api.cloudinary.com");
        expect(uploaded.body.data.url).toContain("expires_at=");
        expect(uploaded.body.data.url).toContain("type=private");
        expect(storage.uploads.at(-1)?.deliveryType).toBe("private");
        const expiry = Date.parse(uploaded.body.data.urlExpiresAt as string);
        expect(expiry).toBeGreaterThan(Date.now() + 60_000);
        const stored = await AttachmentModel.findById(uploaded.body.data.id).lean();
        expect(stored).toMatchObject({ deliveryType: "private", storageType: "raw" });

        const forClient = await get(client.token, `/market/projects/${projectId}/files`);
        expect(forClient.body.data.files).toHaveLength(1);
        const forAgency = await get(agency.token, `/market/projects/${projectId}/files`);
        expect(forAgency.body.data.files[0]).toMatchObject({
            filename: "discovery-notes.pdf",
            mine: false,
        });
        // The agency may read one file by id; it is a party to the project.
        expect((await get(agency.token, `/market/files/${uploaded.body.data.id}`)).status).toBe(
            200,
        );

        const stranger = await person("client", "Someone Else");
        expect((await get(stranger.token, `/market/projects/${projectId}/files`)).status).toBe(404);
        expect((await get(stranger.token, `/market/files/${uploaded.body.data.id}`)).status).toBe(
            404,
        );
        expect(
            (await upload(stranger.token, projectId, "mine.pdf", pdf(), "application/pdf")).status,
        ).toBe(404);
        // An agency that never bid on this project is not a party either.
        const other = await person("agency", "Studio Two");
        expect((await get(other.token, `/market/projects/${projectId}/files`)).status).toBe(404);
    });

    it("decides the type from the bytes and refuses a name that carries contact details", async () => {
        const { client, projectId } = await hired();
        // PDF bytes under a .png name: the sniffer refuses the mismatch before storage is touched.
        const spoofed = await upload(client.token, projectId, "notes.png", pdf(), "image/png");
        expect(spoofed.status).toBe(400);
        expect(JSON.stringify(spoofed.body)).toMatch(/does not match its extension/i);

        const named = await upload(
            client.token,
            projectId,
            "invoice for ayesha@example.com.pdf",
            pdf(),
            "application/pdf",
        );
        expect(named.status).toBe(400);
        expect(JSON.stringify(named.body)).toMatch(/contact details/i);

        // A `.doc` (the old Office container) is on the allowed list, so its bytes are recognised.
        const doc = Buffer.concat([
            Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]),
            Buffer.from("word payload"),
        ]);
        expect(
            (await upload(client.token, projectId, "brief.doc", doc, "application/msword")).status,
        ).toBe(200);

        const empty = await upload(
            client.token,
            projectId,
            "empty.pdf",
            Buffer.alloc(0),
            "application/pdf",
        );
        expect(empty.status).toBe(400);

        // Executable bytes under a text name are unknown content and never reach storage.
        const exe = Buffer.concat([Buffer.from("MZ"), Buffer.from([0x90, 0x00, 0x03])]);
        const disguised = await upload(client.token, projectId, "notes.txt", exe, "text/plain");
        expect(disguised.status).toBe(400);
        expect(JSON.stringify(disguised.body)).toMatch(/could not be verified/i);

        // Over 10 MB is refused as a business limit before storage (X-FILE-01).
        const before = storage.uploads.length;
        const huge = await upload(
            client.token,
            projectId,
            "huge.pdf",
            Buffer.concat([pdf(), Buffer.alloc(10 * 1024 * 1024)]),
            "application/pdf",
        );
        expect(huge.status).toBe(422);
        expect(JSON.stringify(huge.body)).toMatch(/larger than 10 MB/i);
        expect(storage.uploads.length).toBe(before);
    });

    it("lets only the uploader remove a file, and only while the record allows it", async () => {
        const { client, agency, projectId } = await hired();
        const uploaded = await upload(
            agency.token,
            projectId,
            "quote.pdf",
            pdf(),
            "application/pdf",
        );
        const fileId = uploaded.body.data.id as string;
        expect((await post(client.token, `/market/files/${fileId}/remove`)).status).toBe(403);
        expect(
            (await get(agency.token, `/market/projects/${projectId}/files`)).body.data.files,
        ).toHaveLength(1);
        expect((await post(agency.token, `/market/files/${fileId}/remove`)).status).toBe(200);
        expect(
            (await get(agency.token, `/market/projects/${projectId}/files`)).body.data.files,
        ).toHaveLength(0);
        // The bytes went through the media lifecycle rather than being forgotten.
        expect(storage.destroyed.length).toBeGreaterThan(0);
        // Removing it twice is not an error the second time; it is simply gone.
        expect((await post(agency.token, `/market/files/${fileId}/remove`)).status).toBe(404);
    });

    it("carries a file on a message, and only the uploader's own file moves", async () => {
        const { client, agency, projectId } = await hired();
        const uploaded = await upload(
            agency.token,
            projectId,
            "wireframes.pdf",
            pdf(),
            "application/pdf",
        );
        const fileId = uploaded.body.data.id as string;

        // The client cannot put the agency's file on its own message.
        expect(
            (
                await post(client.token, `/market/projects/${projectId}/messages`, {
                    agencyId: agency.id,
                    text: "That file is mine to send",
                    fileId,
                })
            ).status,
        ).toBe(403);
        // The agency sends it with a note.
        const sent = await post(agency.token, `/market/projects/${projectId}/messages`, {
            text: "Here are the wireframes",
            fileId,
        });
        expect(sent.status).toBe(200);

        const thread = await get(
            client.token,
            `/market/projects/${projectId}/messages?agencyId=${agency.id}`,
        );
        expect(thread.body.data.messages[0]).toMatchObject({
            text: "Here are the wireframes",
            files: [
                {
                    filename: "wireframes.pdf",
                    contentType: "application/pdf",
                },
            ],
        });
        // The thread mints a fresh signed link on read rather than handing back the address stored at send time.
        expect(thread.body.data.messages[0].files[0].url).toContain("api.cloudinary.com");
        expect(thread.body.data.messages[0].files[0].url).toContain("type=private");
        expect(thread.body.data.messages[0].files[0].urlExpiresAt).toEqual(expect.any(String));
        // The file now belongs to the message, not to the project.
        expect(
            (await get(agency.token, `/market/projects/${projectId}/files`)).body.data.files,
        ).toHaveLength(0);
    });

    it("lets either party add evidence to a dispute, and refuses the other side's file", async () => {
        const { client, agency, projectId } = await hired();
        const rows = await get(client.token, `/market/projects/${projectId}`);
        void rows;
        // A dispute needs a submitted, funded milestone; the money module is not part of this test, so the dispute
        // is opened through the model the way the cancellation flow does, then evidence is added over HTTP.
        const { DisputeModel } = await import("@modules/delivery/models/dispute.model.js");
        const { MilestoneModel } = await import("@modules/delivery/models/milestone.model.js");
        const milestone = await MilestoneModel.create([
            {
                projectId,
                number: 1,
                scope: "Booking flow",
                amountMinor: 30_000_000,
                state: "submitted",
                submittedAt: new Date(),
                fundId: "FND-1",
                disputed: true,
            },
        ]).then((docs) => docs[0]!);
        const dispute = await DisputeModel.create({
            milestoneId: milestone._id,
            projectId,
            openedBy: "client",
            openedById: client._id,
            title: "Scope disagreement",
            lockedScope: "Booking flow",
            clientStatement: "The booking flow is not what we agreed.",
            status: "open",
        });

        const agencyFile = await upload(
            agency.token,
            projectId,
            "our-notes.pdf",
            pdf(),
            "application/pdf",
        );
        const clientFile = await upload(
            client.token,
            projectId,
            "their-notes.pdf",
            pdf(),
            "application/pdf",
        );

        // The client cannot attach the agency's file: to the client it does not exist (J-12).
        expect(
            (
                await post(client.token, `/market/disputes/${dispute._id.toString()}/evidence`, {
                    fileId: agencyFile.body.data.id,
                })
            ).status,
        ).toBe(404);
        expect(
            (
                await post(client.token, `/market/disputes/${dispute._id.toString()}/evidence`, {
                    fileId: clientFile.body.data.id,
                })
            ).status,
        ).toBe(200);
        expect(
            (
                await post(agency.token, `/market/disputes/${dispute._id.toString()}/evidence`, {
                    fileId: agencyFile.body.data.id,
                })
            ).status,
        ).toBe(200);
        const after = await DisputeModel.findById(dispute._id).lean();
        expect(after?.evidence.map((e) => [e.party, e.name])).toEqual([
            ["client", "their-notes.pdf"],
            ["agency", "our-notes.pdf"],
        ]);
        // The list the two sides read names the files, not their storage ids.
        const listed = await get(client.token, `/market/projects/${projectId}/disputes`);
        expect(listed.body.data.disputes[0].evidence).toEqual([
            { party: "client", file: "their-notes.pdf" },
            { party: "agency", file: "our-notes.pdf" },
        ]);
    });

    it("quarantines an infected upload without storing its bytes, audits it, and deletes the record after 30 days", async () => {
        const { client, projectId } = await hired();
        const uploadsBefore = storage.uploads.length;
        const infected = Buffer.from(eicar_test_signature, "ascii");

        const refused = await upload(client.token, projectId, "eicar.txt", infected, "text/plain");
        expect(refused.status).toBe(422);
        expect(JSON.stringify(refused.body)).toMatch(/security check/i);
        // The infected bytes never reached Cloudinary.
        expect(storage.uploads).toHaveLength(uploadsBefore);
        expect(
            (await get(client.token, `/market/projects/${projectId}/files`)).body.data.files,
        ).toHaveLength(0);

        const quarantined = await AttachmentModel.findOne({
            scan: "quarantined",
            ownerId: client._id,
        }).lean();
        expect(quarantined).toMatchObject({
            scan: "quarantined",
            publicId: null,
            url: null,
            mediaId: null,
            resourceType: null,
            resourceId: null,
        });
        // A quarantined row cannot be fetched or attached by guessing its id.
        expect(
            (await get(client.token, `/market/files/${quarantined!._id.toString()}`)).status,
        ).toBe(404);

        const audit = await AuditEventModel.findOne({ event: "file.quarantined" }).lean();
        expect(audit?.targetId?.toString()).toBe(quarantined!._id.toString());
        expect(audit?.metadata).toMatchObject({ signature: "Eicar-Test-Signature" });

        // Eight days later the seven-day orphan sweep still leaves it alone; after 30 days the quarantine sweep
        // removes the record (it holds no bytes, so nothing is destroyed in storage).
        const now = Date.now();
        await AttachmentModel.collection.updateOne(
            { _id: quarantined!._id },
            { $set: { createdAt: new Date(now - 8 * 24 * 60 * 60 * 1000) } },
        );
        await fileService.sweepOrphans(new Date(), 1000);
        expect(await AttachmentModel.findById(quarantined!._id)).not.toBeNull();

        await AttachmentModel.collection.updateOne(
            { _id: quarantined!._id },
            { $set: { createdAt: new Date(now - 31 * 24 * 60 * 60 * 1000) } },
        );
        expect(await fileService.sweepQuarantine(new Date(), 1000)).toBeGreaterThanOrEqual(1);
        expect(await AttachmentModel.findById(quarantined!._id)).toBeNull();
    });

    it("fails closed with 503 when the scanner cannot answer, storing nothing", async () => {
        const { client, projectId } = await hired();
        const uploadsBefore = storage.uploads.length;
        const broken = new FileService(undefined, {
            scan: () => Promise.reject(new Error("clamd is down")),
        });

        await expect(
            broken.upload(
                client.id,
                { type: "project", id: projectId },
                { filename: "notes.pdf", contentType: "application/pdf", bytes: pdf() },
            ),
        ).rejects.toMatchObject({ httpStatus: 503, code: "SERVICE_UNAVAILABLE" });
        expect(storage.uploads).toHaveLength(uploadsBefore);
        expect(
            (await get(client.token, `/market/projects/${projectId}/files`)).body.data.files,
        ).toHaveLength(0);
    });

    it("sweeps a file that was never attached, and keeps one that was (N-FILE-01)", async () => {
        const { client, projectId } = await hired();
        const kept = await upload(client.token, projectId, "kept.pdf", pdf(), "application/pdf");
        const orphan = await AttachmentModel.create({
            mediaId: new Types.ObjectId(),
            publicId: "scopewise/market-files/orphan",
            url: "https://res.cloudinary.com/test-cloud/raw/upload/v1/scopewise/market-files/orphan",
            filename: "orphan.pdf",
            contentType: "application/pdf",
            bytes: 10,
            ownerId: new Types.ObjectId(client.id),
            resourceType: null,
            resourceId: null,
            scan: "unscanned",
            createdAt: new Date(Date.now() - 8 * 24 * 60 * 60 * 1000),
        });
        // A claimed file stays, however old it is.
        await AttachmentModel.updateOne(
            { _id: kept.body.data.id },
            { $set: { createdAt: new Date(Date.now() - 30 * 24 * 60 * 60 * 1000) } },
        );
        const removed = await fileService.sweepOrphans();
        expect(removed).toBeGreaterThanOrEqual(1);
        expect(await AttachmentModel.findById(orphan._id)).toBeNull();
        expect(
            (await get(client.token, `/market/projects/${projectId}/files`)).body.data.files,
        ).toHaveLength(1);
    });
});
