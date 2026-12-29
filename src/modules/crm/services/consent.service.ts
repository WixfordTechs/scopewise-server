import type { ClientSession } from "mongoose";
import { Types } from "mongoose";
import { auditService, type AuditService } from "@shared/audit/audit.service.js";
import { VersionConflictError } from "@shared/errors/app.error.js";
import { ConsentTextModel } from "@modules/crm/models/consent-text.model.js";
import { z } from "zod";

export const saveConsentSchema = z
    .object({
        /** 0 when nothing is saved yet; otherwise the version this save was made from. */
        version: z.number().int().min(0),
        en: z.string().trim().min(10).max(1000),
        bn: z.string().trim().min(10).max(1000),
    })
    .strict();
export type SaveConsentInput = z.infer<typeof saveConsentSchema>;

export const consentSchema = z
    .object({
        version: z.number().int().min(0),
        en: z.string(),
        bn: z.string(),
        /** False until legal has set both wordings; capture stays off until then. */
        configured: z.boolean(),
    })
    .strict();

export class ConsentService {
    constructor(private readonly audit: AuditService = auditService) {}

    public async get(session?: ClientSession) {
        const row = await ConsentTextModel.findOne({ singleton: "consent" })
            .session(session ?? null)
            .exec();
        return row
            ? { version: row.version, en: row.en, bn: row.bn, configured: true }
            : { version: 0, en: "", bn: "", configured: false };
    }

    public async save(actorId: string, input: SaveConsentInput, session: ClientSession) {
        const current = await this.get(session);
        if (current.version !== input.version) {
            throw new VersionConflictError(
                `Version conflict: current version is ${current.version}`,
            );
        }
        const version = current.version + 1;
        const row = await ConsentTextModel.findOneAndUpdate(
            { singleton: "consent" },
            {
                $set: {
                    en: input.en,
                    bn: input.bn,
                    version,
                    updatedBy: new Types.ObjectId(actorId),
                    updatedAt: new Date(),
                },
            },
            { upsert: true, returnDocument: "after", session },
        ).exec();
        if (!row) throw new Error("Consent text was not saved");
        await this.audit.record(
            {
                event: "settings.consent_updated",
                actorId,
                targetType: "settings",
                targetId: row._id.toString(),
                metadata: { version, fromVersion: current.version },
            },
            { session },
        );
        return this.get(session);
    }
}

export const consentService = new ConsentService();
