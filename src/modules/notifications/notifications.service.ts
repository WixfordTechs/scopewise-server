import mongoose, { Types } from "mongoose";
import type { AuthenticatedStaff } from "@modules/staff-auth/types/staff-auth.types.js";
import type { NotificationFeedResponse } from "@modules/notifications/notifications.schemas.js";
import { StaffNotificationModel } from "@modules/notifications/models/staff-notification.model.js";

const store_unavailable_reason =
    "The notification store does not exist yet (X-NOT-01 is open). No notification is generated, delivered or marked read here.";

export interface StaffNotificationCreateInput {
    readonly recipientId: string;
    readonly title: string;
    readonly subtitle?: string;
    readonly icon: "clock" | "queue" | "flag" | "swap" | "mega" | "shield" | "card" | "log";
    readonly tone: "red" | "blue" | "amber" | "green" | "violet";
    readonly href: string;
    /** Outbox eventId/dedupeKey; a duplicate insert is a no-op (returns the existing row). */
    readonly sourceEventId?: string;
}

/**
 * Staff notification feed (M4-T04) + outbox-side creation (M2-T07).
 *
 * The query is scoped to the caller (`recipientId` = session staff id), so
 * cross-staff leakage is impossible by construction. `unreadCount` is a
 * true count query, never derived from the limited page. Creation is
 * idempotent per `sourceEventId` so at-least-once outbox redelivery cannot
 * duplicate a notification. Read-state mutation endpoints remain
 * unimplemented: no approved decision covers mark-read yet (see
 * notifications docs) — this service deliberately exposes none.
 */
export class NotificationsService {
    public async getFeed(
        staff: AuthenticatedStaff,
        limit: number,
    ): Promise<NotificationFeedResponse> {
        const viewer = {
            id: staff.id,
            name: staff.name ?? null,
            role: staff.role,
        };

        const collections = await mongoose.connection.db
            ?.listCollections({ name: "staff_notifications" }, { nameOnly: true })
            .toArray();
        const storeExists = (collections?.length ?? 0) > 0;

        if (!storeExists) {
            return {
                viewer,
                available: false,
                milestone: "M2-T07",
                reason: store_unavailable_reason,
                items: [],
                unreadCount: 0,
            };
        }

        const [docs, unreadCount] = await Promise.all([
            StaffNotificationModel.find({ recipientId: staff.id })
                .sort({ createdAt: -1, _id: -1 })
                .limit(limit)
                .exec(),
            StaffNotificationModel.countDocuments({
                recipientId: staff.id,
                readAt: { $exists: false },
            }).exec(),
        ]);

        return {
            viewer,
            available: true,
            milestone: null,
            reason: null,
            items: docs.map((doc) => ({
                id: doc._id.toString(),
                title: doc.title,
                subtitle: doc.subtitle,
                at: doc.createdAt.toISOString(),
                read: doc.readAt !== undefined,
                icon: doc.icon,
                tone: doc.tone,
                href: doc.href,
            })),
            unreadCount,
        };
    }

    /**
     * Creates one recipient-scoped notification. Safe to call on outbox
     * redelivery: when `sourceEventId` is set, a duplicate-key outcome
     * returns the already-created row instead of a second record.
     * Never accepts credentials/secrets — callers pass display fields only.
     */
    public async createNotification(input: StaffNotificationCreateInput) {
        try {
            const [doc] = await StaffNotificationModel.create([
                {
                    recipientId: new Types.ObjectId(input.recipientId),
                    title: input.title,
                    subtitle: input.subtitle ?? "",
                    icon: input.icon,
                    tone: input.tone,
                    href: input.href,
                    ...(input.sourceEventId ? { sourceEventId: input.sourceEventId } : {}),
                },
            ]);
            return doc;
        } catch (err) {
            if (
                input.sourceEventId &&
                typeof err === "object" &&
                err !== null &&
                (err as { code?: unknown }).code === 11000
            ) {
                const existing = await StaffNotificationModel.findOne({
                    sourceEventId: input.sourceEventId,
                }).exec();
                if (existing) return existing;
            }
            throw err;
        }
    }
}

export const notificationsService = new NotificationsService();
