import { Types, type ClientSession } from "mongoose";
import { z } from "zod";
import { auditService, type AuditService } from "@shared/audit/audit.service.js";
import { ConflictError, VersionConflictError } from "@shared/errors/app.error.js";
import type { AuthenticatedStaff } from "@modules/staff-auth/types/staff-auth.types.js";
import {
    minimum_payout_default_minor,
    minimum_payout_limits_minor,
} from "@modules/money/money.constants.js";
import { MoneySettingsModel } from "@modules/money/models/money-settings.model.js";

export const saveMoneySettingsSchema = z
    .object({
        /** 0 until the first save; then the version being replaced. */
        version: z.number().int().min(0),
        minimumPayoutMinor: z
            .number()
            .int()
            .min(minimum_payout_limits_minor.min)
            .max(minimum_payout_limits_minor.max),
    })
    .strict();

export const moneySettingsViewSchema = z
    .object({
        minimumPayoutMinor: z.number().int(),
        version: z.number().int(),
        isSet: z.boolean(),
        limits: z.object({ min: z.number().int(), max: z.number().int() }).strict(),
    })
    .strict();

export class MoneySettingsService {
    constructor(private readonly audit: AuditService = auditService) {}

    public async minimumPayoutMinor(session?: ClientSession): Promise<number> {
        const row = await MoneySettingsModel.findOne({ singleton: "settings" })
            .session(session ?? null)
            .lean()
            .exec();
        return row?.minimumPayoutMinor ?? minimum_payout_default_minor;
    }

    public async view(session?: ClientSession) {
        const row = await MoneySettingsModel.findOne({ singleton: "settings" })
            .session(session ?? null)
            .lean()
            .exec();
        return {
            minimumPayoutMinor: row?.minimumPayoutMinor ?? minimum_payout_default_minor,
            version: row?.version ?? 0,
            isSet: row !== null,
            limits: { ...minimum_payout_limits_minor },
        };
    }

    public async save(
        staff: AuthenticatedStaff,
        input: z.infer<typeof saveMoneySettingsSchema>,
        session: ClientSession,
    ) {
        if (input.version === 0) {
            try {
                await MoneySettingsModel.create(
                    [
                        {
                            minimumPayoutMinor: input.minimumPayoutMinor,
                            version: 1,
                            updatedBy: new Types.ObjectId(staff.id),
                            updatedAt: new Date(),
                        },
                    ],
                    { session },
                );
            } catch (error) {
                if ((error as { code?: number }).code === 11000) {
                    throw new VersionConflictError(
                        "These settings were saved elsewhere. Reload and try again.",
                    );
                }
                throw error;
            }
        } else {
            const res = await MoneySettingsModel.updateOne(
                { singleton: "settings", version: input.version },
                {
                    $set: {
                        minimumPayoutMinor: input.minimumPayoutMinor,
                        updatedBy: new Types.ObjectId(staff.id),
                        updatedAt: new Date(),
                    },
                    $inc: { version: 1 },
                },
                { session },
            ).exec();
            if (res.matchedCount === 0) {
                throw new VersionConflictError(
                    "These settings were saved elsewhere. Reload and try again.",
                );
            }
        }
        const row = await MoneySettingsModel.findOne({ singleton: "settings" })
            .session(session)
            .lean()
            .exec();
        if (!row) throw new ConflictError("The settings could not be saved.");
        await this.audit.record(
            {
                event: "money.settings_saved",
                actorId: staff.id,
                targetType: "money_settings",
                targetId: row._id,
                metadata: { minimumPayoutMinor: input.minimumPayoutMinor, version: row.version },
            },
            { session },
        );
        return this.view(session);
    }
}

export const moneySettingsService = new MoneySettingsService();
