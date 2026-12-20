import type { Types } from "mongoose";
import { auditService, type AuditService } from "@shared/audit/audit.service.js";
import {
    BadRequestError,
    ServiceUnavailableError,
    UnprocessableEntityError,
} from "@shared/errors/app.error.js";
import { withTransaction } from "@shared/database/transaction.js";
import { logger } from "@utils/logger.js";
import { AttachmentModel } from "@modules/media/models/attachment.model.js";
import { MediaService } from "@modules/media/services/media.service.js";
import { file_upload_max_bytes } from "@modules/media/services/file.service.js";
import {
    malwareScanner,
    type MalwareScanResult,
    type MalwareScanner,
} from "@modules/media/services/malware-scanner.js";
import { validateFileBytes } from "@shared/media/file-sniff.js";
import { findContactInfo } from "@modules/profile/services/contact-info.js";
import { resolveAgencyWriter } from "@modules/profile/services/agency-scope.js";
import type { ProfileMediaPurpose, ProfileMediaView } from "@modules/profile/profile.schemas.js";

const cleanContentType = (value: string): string => {
    const trimmed = value.slice(0, 120).trim();
    return trimmed === "" ? "application/octet-stream" : trimmed;
};

/**
 * Profile media uploads for agency onboarding/portfolio (M7-T05, M8-T03/M8-T04).
 *
 * The existing portfolio and verification endpoints reference `media` rows by id; this is the
 * authenticated upload path that creates those rows. Portfolio files are public by design (M7 §4);
 * verification evidence is stored private. Every upload passes the same size/type/malware checks as
 * project files (X-FILE-01): an infected file is quarantined without reaching storage, and an
 * unavailable scanner refuses the upload rather than storing unchecked bytes.
 */
export class ProfileMediaService {
    constructor(
        private readonly audit: AuditService = auditService,
        private readonly scanner: MalwareScanner = malwareScanner,
    ) {}

    public async upload(
        userId: string,
        roles: readonly string[],
        input: {
            readonly purpose: ProfileMediaPurpose;
            readonly filename: string;
            readonly contentType: string;
            readonly bytes: Buffer;
        },
    ): Promise<ProfileMediaView> {
        const actor = await resolveAgencyWriter(userId, roles);
        const filename = input.filename.trim().slice(0, 255);
        if (filename.length === 0) {
            throw new BadRequestError("Give the file a name of up to 255 characters.", {
                errors: [{ field: "file", message: "Choose a file." }],
            });
        }
        const contact = findContactInfo(filename);
        if (contact.length > 0) {
            throw new BadRequestError(
                "Remove contact details from the file name: they cannot be shared here.",
                { errors: [{ field: "file", message: "That file name has contact details." }] },
            );
        }
        if (input.bytes.byteLength === 0) {
            throw new BadRequestError("The uploaded file is empty.", {
                errors: [{ field: "file", message: "Choose a file." }],
            });
        }
        if (input.bytes.byteLength > file_upload_max_bytes) {
            throw new UnprocessableEntityError("The file is larger than 10 MB.", {
                errors: [{ field: "file", message: "Use a file of 10 MB or less." }],
            });
        }
        const validation = validateFileBytes(input.bytes, filename);
        if (!validation.ok) {
            throw new BadRequestError(validation.reason, {
                errors: [{ field: "file", message: validation.reason }],
            });
        }
        const contentType = cleanContentType(input.contentType);

        let verdict: MalwareScanResult;
        try {
            verdict = await this.scanner.scan(input.bytes);
        } catch (error) {
            logger.error({ err: error, resourceType: input.purpose }, "profile media scan failed");
            throw new ServiceUnavailableError(
                "The file could not be checked for malware right now. Try again.",
                { errors: [{ field: "file", message: "Try again in a moment." }] },
            );
        }
        if (verdict.status === "infected") {
            await this.quarantine(
                userId,
                actor.agencyUserId,
                input.purpose,
                filename,
                contentType,
                input.bytes.byteLength,
                verdict.signature,
            );
            logger.warn(
                { resourceType: input.purpose, bytes: input.bytes.byteLength },
                "profile media upload failed the malware scan and was quarantined",
            );
            throw new UnprocessableEntityError("This file failed our security check.", {
                errors: [{ field: "file", message: "That file cannot be uploaded." }],
            });
        }

        const scope = input.purpose === "portfolio" ? "portfolio" : "verification";
        const deliveryType = input.purpose === "verification" ? "private" : "upload";
        const asset = await MediaService.upload({
            bytes: input.bytes,
            scope,
            filename,
            ownerId: actor.agencyUserId.toString(),
            deliveryType,
        });
        try {
            await this.audit.record({
                event: "file.uploaded",
                actorId: userId,
                targetType: "file",
                targetId: asset.id,
                metadata: {
                    resourceType: input.purpose,
                    bytes: asset.bytes,
                    contentType,
                },
            });
        } catch (error) {
            await MediaService.remove(asset.publicId).catch((rollbackError: unknown) => {
                logger.error(
                    { err: rollbackError, publicId: asset.publicId },
                    "could not roll back an untracked profile upload",
                );
            });
            throw error;
        }

        return {
            mediaId: asset.id,
            filename,
            contentType,
            bytes: asset.bytes,
            purpose: input.purpose,
            url: input.purpose === "portfolio" ? asset.url : null,
        };
    }

    private async quarantine(
        userId: string,
        ownerId: Types.ObjectId,
        purpose: ProfileMediaPurpose,
        filename: string,
        contentType: string,
        bytes: number,
        signature: string,
    ): Promise<void> {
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
                        ownerId,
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
                    metadata: { resourceType: purpose, bytes, contentType, signature },
                },
                { session },
            );
        });
    }
}

export const profileMediaService = new ProfileMediaService();
