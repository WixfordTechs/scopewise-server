import { Types, type ClientSession } from "mongoose";
import { auditService, type AuditService } from "@shared/audit/audit.service.js";
import {
    BadRequestError,
    ConflictError,
    ForbiddenError,
    NotFoundError,
    ServiceUnavailableError,
    UnprocessableEntityError,
} from "@shared/errors/app.error.js";
import { env } from "@config/env.js";
import type { JobDefinition } from "@shared/jobs/job.types.js";
import { withTransaction } from "@shared/database/transaction.js";
import { logger } from "@utils/logger.js";
import { findContactInfo } from "@modules/profile/services/contact-info.js";
import { ProjectModel } from "@modules/marketplace/models/project.model.js";
import { MessageModel } from "@modules/messaging/models/message.model.js";
import { DisputeModel } from "@modules/delivery/models/dispute.model.js";
import {
    AttachmentModel,
    type AttachmentDoc,
    type AttachmentResource,
} from "@modules/media/models/attachment.model.js";
import { MediaService } from "@modules/media/services/media.service.js";
import {
    malwareScanner,
    type MalwareScanResult,
    type MalwareScanner,
} from "@modules/media/services/malware-scanner.js";
import { validateFileBytes } from "@shared/media/file-sniff.js";
import { mediaStorage } from "@shared/media/cloudinary.storage.js";
import type { Party } from "@modules/delivery/delivery.constants.js";

/** 10 MB of bytes becomes about 13.4 MB of base64, plus the JSON around it (X-FILE-01). */
export const file_upload_body_limit = "15mb";
/** How many files one request may carry; one at a time keeps the body limit honest. */
export const file_upload_max_bytes = 10 * 1024 * 1024;
/** Files nobody claimed are swept after seven days (N-FILE-01). */
export const orphan_file_days = 7;
/** A file that fails the malware scan is quarantined for 30 days and then deleted (N-FILE-01, DS-11). */
export const quarantine_days = 30;
/** How many files one project, message or dispute may hold. */
export const files_per_resource_max = 20;

const oid = (value: string, what = "That file"): Types.ObjectId => {
    if (!Types.ObjectId.isValid(value)) throw new NotFoundError(`${what} does not exist.`);
    return new Types.ObjectId(value);
};

export interface FileUploadInput {
    readonly filename: string;
    readonly contentType: string;
    /** The raw bytes; the route's body parser hands them over untouched. */
    readonly bytes: Buffer;
}

export type FileView = ReturnType<typeof view>;

type SignableFile = Pick<AttachmentDoc, "publicId" | "storageType" | "format" | "deliveryType">;

/** A stored (non-quarantined) row always has its Cloudinary id; quarantined rows have none by design. */
const storedPublicId = (doc: Pick<AttachmentDoc, "publicId">): string => {
    if (!doc.publicId) throw new Error("A stored file must have a public id.");
    return doc.publicId;
};

const cleanContentType = (value: string): string => {
    const trimmed = value.slice(0, 120);
    return trimmed === "" ? "application/octet-stream" : trimmed;
};

/**
 * A short-lived signed link to the stored bytes (X-FILE-02). Project files are private, so there is no open address:
 * each read mints a link that stops working after `FILE_URL_TTL_SECONDS`. A row written before private delivery has
 * no delivery type and falls back to `upload` — its stored asset is still public, which is the risk X-FILE-02
 * recorded; the link this API hands out is signed either way.
 */
const signedLink = (doc: SignableFile): { url: string; urlExpiresAt: string } => {
    const link = mediaStorage.signedDownloadUrl({
        publicId: storedPublicId(doc),
        resourceType: doc.storageType ?? "raw",
        format: doc.format ?? "",
        deliveryType: doc.deliveryType ?? "upload",
        ttlSeconds: env.FILE_URL_TTL_SECONDS,
    });
    return { url: link.url, urlExpiresAt: link.expiresAt };
};

const view = (doc: AttachmentDoc, userId: string) => {
    if (doc.scan === "quarantined") throw new Error("A quarantined file is never shown.");
    return {
        id: doc._id.toString(),
        filename: doc.filename,
        contentType: doc.contentType,
        bytes: doc.bytes,
        ...signedLink(doc),
        /** Your own upload; the other side of a project sees the same file without this flag. */
        mine: doc.ownerId.toString() === userId,
        scan: doc.scan,
        createdAt: doc.createdAt.toISOString(),
    };
};

/**
 * Files attached to a project, a message or a dispute (R5-01, R5-02).
 *
 * Access is decided by the resource, never by the file: a project's files belong to its client and its hired agency
 * and to nobody else. The bytes are stored private (X-FILE-02) and only reachable through a short-lived signed link
 * this service mints after it has authorized the caller — the address itself is never the secret.
 *
 * Every upload is scanned for malware with ClamAV before storage (X-FILE-01, decided 2026-12-19): a clean file is
 * stored private, an infected file is quarantined without its bytes ever reaching Cloudinary (kept 30 days per
 * N-FILE-01), and a scanner that cannot answer refuses the upload with 503 rather than storing it unscanned.
 */
export class FileService {
    constructor(
        private readonly audit: AuditService = auditService,
        private readonly scanner: MalwareScanner = malwareScanner,
    ) {}

    /**
     * Stores one file for a resource the caller may write to. The resource is authorized **before** anything is
     * uploaded, so a stranger cannot fill the storage account with their own request.
     */
    public async upload(
        userId: string,
        resource: { type: AttachmentResource; id: string },
        input: FileUploadInput,
    ) {
        await this.assertReach(userId, resource.type, resource.id);
        const filename = input.filename.trim();
        if (filename.length === 0 || filename.length > 255) {
            throw new BadRequestError("Give the file a name of up to 255 characters.", {
                errors: [{ field: "filename", message: "A file name is required." }],
            });
        }
        // D8: a file name is free text the other side reads, so it carries no contact details.
        const contact = findContactInfo(filename);
        if (contact.length > 0) {
            throw new BadRequestError(
                "Remove contact details from the file name: they cannot be shared here.",
                { errors: [{ field: "filename", message: "That file name has contact details." }] },
            );
        }
        const bytes = input.bytes;
        if (bytes.byteLength === 0) {
            throw new BadRequestError("The uploaded file is empty.", {
                errors: [{ field: "file", message: "Choose a file." }],
            });
        }
        if (bytes.byteLength > file_upload_max_bytes) {
            throw new UnprocessableEntityError("The file is larger than 10 MB.", {
                errors: [{ field: "file", message: "Use a file of 10 MB or less." }],
            });
        }
        const count = await AttachmentModel.countDocuments({
            resourceType: resource.type,
            resourceId: oid(resource.id),
            deletedAt: null,
        });
        if (count >= files_per_resource_max) {
            throw new BadRequestError(`Up to ${files_per_resource_max} files fit here.`, {
                errors: [{ field: "file", message: "Remove a file before adding another." }],
            });
        }
        // Reject bytes that are not a supported type before spending a scan or storage on them; MediaService
        // repeats the check as its own invariant, but the uploader gets the same message here.
        const validation = validateFileBytes(bytes, filename);
        if (!validation.ok) {
            throw new BadRequestError(validation.reason, {
                errors: [{ field: "file", message: validation.reason }],
            });
        }
        // X-FILE-01: scan before storage. An unavailable scanner is a 503 (fail closed), never a pass.
        let verdict: MalwareScanResult;
        try {
            verdict = await this.scanner.scan(bytes);
        } catch (error) {
            logger.error({ err: error, resourceType: resource.type }, "malware scan failed");
            throw new ServiceUnavailableError(
                "The file could not be checked for malware right now. Try again.",
                { errors: [{ field: "file", message: "Try again in a moment." }] },
            );
        }
        if (verdict.status === "infected") {
            await this.quarantine(userId, resource, input, filename, verdict.signature);
            logger.warn(
                { resourceType: resource.type, bytes: bytes.byteLength },
                "uploaded file failed the malware scan and was quarantined",
            );
            throw new UnprocessableEntityError("This file failed our security check.", {
                errors: [{ field: "file", message: "That file cannot be uploaded." }],
            });
        }
        // MediaService validates the bytes (size, sniffed type, extension agreement) and tracks storage. Project
        // files are confidential, so they are stored private: no open address, only signed links (X-FILE-02).
        const asset = await MediaService.upload({
            bytes,
            scope: "market-files",
            filename,
            ownerId: userId,
            deliveryType: "private",
        });
        try {
            const doc = await withTransaction(async (session) => {
                const [created] = await AttachmentModel.create(
                    [
                        {
                            mediaId: oid(asset.id, "That upload"),
                            publicId: asset.publicId,
                            url: asset.url,
                            storageType: asset.resourceType,
                            format: asset.format,
                            deliveryType: asset.deliveryType,
                            filename,
                            contentType: cleanContentType(input.contentType),
                            bytes: asset.bytes,
                            ownerId: oid(userId, "That user"),
                            resourceType: resource.type,
                            resourceId: oid(resource.id),
                            scan: "clean",
                        },
                    ],
                    { session },
                );
                await this.audit.record(
                    {
                        event: "file.uploaded",
                        actorId: userId,
                        targetType: "file",
                        targetId: created!._id,
                        metadata: {
                            resourceType: resource.type,
                            bytes: asset.bytes,
                            contentType: created!.contentType,
                        },
                    },
                    { session },
                );
                return created!;
            });
            return view(doc, userId);
        } catch (error) {
            // The bytes are already in storage: a row that cannot be written must not leave them there untracked.
            await MediaService.remove(asset.publicId).catch((rollbackError: unknown) => {
                logger.error(
                    { err: rollbackError, publicId: asset.publicId },
                    "could not roll back an untracked file",
                );
            });
            throw error;
        }
    }

    /**
     * Records a failed scan as a quarantine row (N-FILE-01) without uploading its bytes to Cloudinary. The row is
     * internal (resourceType/resourceId null, no public id), never listed or linked, and the file sweep deletes it
     * after 30 days.
     */
    private async quarantine(
        userId: string,
        resource: { type: AttachmentResource; id: string },
        input: FileUploadInput,
        filename: string,
        signature: string,
    ): Promise<void> {
        const contentType = cleanContentType(input.contentType);
        const bytes = input.bytes.byteLength;
        await withTransaction(async (session) => {
            const [created] = await AttachmentModel.create(
                [
                    {
                        mediaId: null,
                        publicId: null,
                        url: null,
                        storageType: "raw",
                        format: "",
                        deliveryType: "private",
                        filename,
                        contentType,
                        bytes,
                        ownerId: oid(userId, "That user"),
                        resourceType: null,
                        resourceId: null,
                        scan: "quarantined",
                    },
                ],
                { session },
            );
            await this.audit.record(
                {
                    event: "file.quarantined",
                    actorId: userId,
                    targetType: "file",
                    targetId: created!._id,
                    metadata: {
                        resourceType: resource.type,
                        bytes,
                        contentType,
                        signature,
                    },
                },
                { session },
            );
        });
    }

    /** The files on a resource, newest first. */
    public async list(userId: string, resource: { type: AttachmentResource; id: string }) {
        await this.assertReach(userId, resource.type, resource.id);
        const rows = await AttachmentModel.find({
            resourceType: resource.type,
            resourceId: oid(resource.id),
            deletedAt: null,
            scan: { $ne: "quarantined" },
        })
            .sort({ createdAt: -1, _id: -1 })
            .limit(files_per_resource_max)
            .lean()
            .exec();
        return { files: rows.map((row) => view(row, userId)) };
    }

    /** One file, for a caller who may reach the resource it belongs to. */
    public async one(userId: string, id: string) {
        const doc = await this.load(id);
        if (doc.resourceType === null || doc.resourceId === null) {
            throw new NotFoundError("That file does not exist.");
        }
        await this.assertReach(userId, doc.resourceType, doc.resourceId.toString());
        return view(doc, userId);
    }

    /**
     * Fresh signed links for files the caller has already been authorized for — message attachments, whose thread
     * was checked before this is called. The link minted at send time has expired by the time a thread is read, so
     * the thread never stores a usable address and always asks for a fresh one.
     */
    public async linksFor(
        ids: readonly string[],
    ): Promise<Map<string, { url: string; urlExpiresAt: string }>> {
        const links = new Map<string, { url: string; urlExpiresAt: string }>();
        const valid = ids.filter((id) => Types.ObjectId.isValid(id));
        if (valid.length === 0) return links;
        const rows = await AttachmentModel.find({
            _id: { $in: valid.map((id) => new Types.ObjectId(id)) },
            deletedAt: null,
            scan: { $ne: "quarantined" },
            publicId: { $ne: null },
        })
            .select({ publicId: 1, storageType: 1, format: 1, deliveryType: 1 })
            .lean()
            .exec();
        for (const row of rows) links.set(row._id.toString(), signedLink(row));
        return links;
    }

    /**
     * Moves a file to the resource that really owns it. Used when a message or a dispute is created with a file that
     * was uploaded against the project a moment earlier, so the file's life follows the record's.
     */
    public async attach(
        input: {
            fileId: string;
            /** The uploader: only they may move their own file onto a record. */
            ownerId: string;
            /** The project the file was uploaded against; a file cannot cross to another project. */
            projectId: Types.ObjectId;
            resource: { type: AttachmentResource; id: Types.ObjectId };
        },
        session: ClientSession,
    ) {
        const doc = await AttachmentModel.findOne({
            _id: oid(input.fileId),
            deletedAt: null,
            scan: { $ne: "quarantined" },
        })
            .session(session)
            .exec();
        if (!doc) throw new NotFoundError("That file does not exist.");
        if (doc.ownerId.toString() !== input.ownerId) {
            throw new ForbiddenError("That file was uploaded by the other side.");
        }
        if (
            doc.resourceType !== "project" ||
            doc.resourceId?.toString() !== input.projectId.toString()
        ) {
            throw new ConflictError("That file is already attached to something else.");
        }
        await AttachmentModel.updateOne(
            { _id: doc._id, deletedAt: null },
            { $set: { resourceType: input.resource.type, resourceId: input.resource.id } },
            { session },
        ).exec();
        return view(doc, input.ownerId);
    }

    /** The uploader takes a file back. Someone else's file stays where it is. */
    public async remove(userId: string, id: string, session: ClientSession): Promise<void> {
        const doc = await this.load(id);
        if (doc.ownerId.toString() !== userId) {
            throw new ForbiddenError("Only the person who uploaded a file can remove it.");
        }
        if (doc.resourceType === "dispute" && doc.resourceId) {
            const dispute = await DisputeModel.findById(doc.resourceId)
                .select({ status: 1 })
                .session(session)
                .lean()
                .exec();
            if (dispute?.status === "resolved") {
                throw new ForbiddenError("A decided dispute keeps its evidence.");
            }
        }
        await AttachmentModel.updateOne(
            { _id: doc._id, deletedAt: null },
            { $set: { deletedAt: new Date() } },
            { session },
        ).exec();
        // The media lifecycle owns the bytes: tombstone, then destroy, and a failure is retried by the sweep.
        await MediaService.remove(storedPublicId(doc));
        await this.audit.record(
            {
                event: "file.removed",
                actorId: userId,
                targetType: "file",
                targetId: doc._id,
                metadata: { bytes: doc.bytes },
            },
            { session },
        );
    }

    /**
     * Removes files nobody claimed. A row whose resource no longer exists — a deleted project, or an upload that
     * failed before it was attached — is an orphan, and after seven days it is deleted (N-FILE-01).
     */
    public async sweepOrphans(now = new Date(), limit = 100): Promise<number> {
        const staleBefore = new Date(now.getTime() - orphan_file_days * 24 * 60 * 60 * 1000);
        const rows = await AttachmentModel.find({
            deletedAt: null,
            // Quarantined rows follow the 30-day quarantine rule below, not the seven-day orphan rule.
            scan: { $ne: "quarantined" },
            createdAt: { $lt: staleBefore },
        })
            .sort({ createdAt: 1 })
            .limit(limit)
            .lean()
            .exec();
        let removed = 0;
        for (const row of rows) {
            if (await this.reachable(row)) continue;
            try {
                await MediaService.remove(storedPublicId(row));
                // An orphan was never attached to anything, so there is no record to keep: the row goes with the
                // bytes. (A user's own removal keeps a tombstone, because that is a thing the user did.)
                await AttachmentModel.deleteOne({ _id: row._id }).exec();
                // No actor: the sweep is the platform tidying after itself, and the file's record says what went.
                await this.audit.record({
                    event: "file.swept",
                    targetType: "file",
                    targetId: row._id,
                    metadata: { bytes: row.bytes },
                });
                removed += 1;
            } catch (error) {
                logger.error({ err: error, publicId: row.publicId }, "orphan file sweep failed");
            }
        }
        if (removed > 0) logger.info({ removed }, "orphan file sweep removed files");
        return removed;
    }

    /**
     * Deletes quarantine rows after the 30-day window (N-FILE-01, DS-11). They hold no stored bytes — only the record
     * that a file failed the scan — so nothing is destroyed in Cloudinary.
     */
    public async sweepQuarantine(now = new Date(), limit = 100): Promise<number> {
        const expiredBefore = new Date(now.getTime() - quarantine_days * 24 * 60 * 60 * 1000);
        const rows = await AttachmentModel.find({
            scan: "quarantined",
            createdAt: { $lt: expiredBefore },
        })
            .sort({ createdAt: 1 })
            .limit(limit)
            .select({ _id: 1 })
            .lean()
            .exec();
        if (rows.length === 0) return 0;
        const result = await AttachmentModel.deleteMany({
            _id: { $in: rows.map((row) => row._id) },
            scan: "quarantined",
        }).exec();
        const removed = result.deletedCount ?? 0;
        if (removed > 0) logger.info({ removed }, "expired quarantined files deleted");
        return removed;
    }

    /** Whether the resource a file points at still exists. An unclaimed row is never reachable. */
    private async reachable(row: AttachmentDoc): Promise<boolean> {
        if (row.resourceType === null || row.resourceId === null) return false;
        if (row.resourceType === "project") {
            return (await ProjectModel.exists({ _id: row.resourceId })) !== null;
        }
        if (row.resourceType === "message") {
            return (await MessageModel.exists({ _id: row.resourceId })) !== null;
        }
        return (await DisputeModel.exists({ _id: row.resourceId })) !== null;
    }

    /** Who may reach a resource: the project's client and its hired agency, and nobody else (J-12: 404). */
    private async assertReach(
        userId: string,
        type: AttachmentResource,
        id: string,
    ): Promise<{ projectId: Types.ObjectId; party: Party }> {
        const _id = oid(id, "That record");
        let projectId: Types.ObjectId | null;
        if (type === "project") {
            projectId = _id;
        } else if (type === "message") {
            const message = await MessageModel.findById(_id).select({ projectId: 1 }).lean().exec();
            projectId = message?.projectId ?? null;
        } else {
            const dispute = await DisputeModel.findById(_id).select({ projectId: 1 }).lean().exec();
            projectId = dispute?.projectId ?? null;
        }
        const project = projectId
            ? await ProjectModel.findById(projectId)
                  .select({ clientId: 1, agencyId: 1 })
                  .lean()
                  .exec()
            : null;
        const clientSide = project?.clientId.toString() === userId;
        const agencySide = project?.agencyId?.toString() === userId;
        if (!project || (!clientSide && !agencySide)) {
            throw new NotFoundError("That record does not exist.");
        }
        return { projectId: project._id, party: clientSide ? "client" : "agency" };
    }

    private async load(id: string): Promise<AttachmentDoc> {
        const doc = await AttachmentModel.findOne({
            _id: oid(id),
            deletedAt: null,
            scan: { $ne: "quarantined" },
        })
            .lean()
            .exec();
        if (!doc) throw new NotFoundError("That file does not exist.");
        return doc;
    }
}

export const fileService = new FileService();

/** The daily-ish pass that removes orphaned files and expired quarantine rows (N-FILE-01). */
export const fileSweepJob: JobDefinition = {
    name: "file-sweep",
    intervalMs: env.FILE_SWEEP_INTERVAL_MS,
    isEnabled: () => env.FILE_SWEEP_INTERVAL_MS > 0,
    run: async ({ signal }) => {
        if (signal.aborted) return;
        if (mediaStorage.isConfigured()) await fileService.sweepOrphans();
        await fileService.sweepQuarantine();
    },
};
