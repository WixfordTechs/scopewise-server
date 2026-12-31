import { Types } from "mongoose";
import { auditService, type AuditService } from "@shared/audit/audit.service.js";
import { withTransaction } from "@shared/database/transaction.js";
import { InvalidIdError } from "@shared/errors/app.error.js";
import { NotificationPreferenceModel } from "@modules/notifications/models/notification-preference.model.js";

/** The three categories a customer may switch off. Everything else is always on (N-NOT-03). */
export const notification_categories = ["messages", "bids", "delivery"] as const;
export type NotificationCategory = (typeof notification_categories)[number];

export interface NotificationPreferencesView {
    readonly preferences: Readonly<Record<NotificationCategory, boolean>>;
}

/** Kinds that belong to the optional delivery category; all other non-bid market notices stay mandatory. */
const delivery_kinds = new Set([
    "market.plan_proposed",
    "market.plan_accepted",
    "market.milestone_submitted",
    "market.changes_requested",
    "market.project_cancelled",
    "market.agreement_accepted",
    "market.agreement_locked",
    "delivery.change_nudged",
    "delivery.change_raised",
    "delivery.change_decided",
]);

/**
 * Maps a notification kind to the optional category that can suppress it. `null` means the notice is
 * mandatory (payments, disputes, reviews, moderation, verification, sponsorships, consultations, and
 * any future kind added without updating this map), so an unknown kind can never be silently muted.
 */
export const notificationCategoryForKind = (kind: string): NotificationCategory | null => {
    if (kind === "message") return "messages";
    if (kind === "market.connected" || kind === "market.hired" || kind.startsWith("market.bid_")) {
        return "bids";
    }
    if (delivery_kinds.has(kind)) return "delivery";
    return null;
};

const toId = (value: string): Types.ObjectId => {
    if (!Types.ObjectId.isValid(value)) throw new InvalidIdError("That is not a valid id.");
    return new Types.ObjectId(value);
};

const default_preferences: Readonly<Record<NotificationCategory, boolean>> = {
    messages: true,
    bids: true,
    delivery: true,
};

export class NotificationPreferenceService {
    constructor(private readonly audit: AuditService = auditService) {}

    public async get(userId: string): Promise<NotificationPreferencesView> {
        const row = await NotificationPreferenceModel.findOne({ userId: toId(userId) })
            .select({ messages: 1, bids: 1, delivery: 1 })
            .lean()
            .exec();
        return {
            preferences: {
                messages: row?.messages ?? default_preferences.messages,
                bids: row?.bids ?? default_preferences.bids,
                delivery: row?.delivery ?? default_preferences.delivery,
            },
        };
    }

    /** Changes only the categories sent and audits their names, never anything else. */
    public async update(
        userId: string,
        input: Partial<Record<NotificationCategory, boolean>>,
    ): Promise<NotificationPreferencesView> {
        const id = toId(userId);
        const set: Record<string, boolean> = {};
        const insert: Record<string, unknown> = { userId: id };
        const fields: string[] = [];
        for (const category of notification_categories) {
            if (input[category] === undefined) {
                insert[category] = default_preferences[category];
            } else {
                set[category] = input[category]!;
                fields.push(`preferences.notifications.${category}`);
            }
        }
        await withTransaction(async (session) => {
            await NotificationPreferenceModel.updateOne(
                { userId: id },
                {
                    ...(Object.keys(set).length > 0 && { $set: set }),
                    $setOnInsert: insert,
                },
                { upsert: true, session },
            ).exec();
            await this.audit.record(
                {
                    event: "user.profile_updated",
                    actorId: userId,
                    targetType: "user",
                    targetId: userId,
                    metadata: { fields },
                },
                { session },
            );
        });
        return this.get(userId);
    }

    /**
     * True when a notice of this kind may be created for this user. Mandatory kinds skip the lookup;
     * optional kinds default to allowed when the user has no row or the field is unset.
     */
    public async allows(userId: string, kind: string): Promise<boolean> {
        const category = notificationCategoryForKind(kind);
        if (!category) return true;
        const row = await NotificationPreferenceModel.findOne({ userId: toId(userId) })
            .select({ messages: 1, bids: 1, delivery: 1 })
            .lean()
            .exec();
        return row?.[category] !== false;
    }
}

export const notificationPreferenceService = new NotificationPreferenceService();
