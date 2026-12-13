import mongoose from "mongoose";
import type { AuthenticatedStaff } from "@modules/staff-auth/types/staff-auth.types.js";
import type { NotificationFeedResponse } from "@modules/notifications/notifications.schemas.js";
import { StaffNotificationModel } from "@modules/notifications/models/staff-notification.model.js";

const store_unavailable_reason =
    "The notification store does not exist yet (X-NOT-01 is open). No notification is generated, delivered or marked read here.";

/**
 * M4-T04 feed skeleton.
 *
 * The query is scoped to the caller (`recipientId` = session staff id), so
 * cross-staff leakage is impossible by construction. The collection arrives
 * with M2-T07; while it does not exist the feed is empty and `available` is
 * false — never fabricated notifications, never another member's records.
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

        const docs = await StaffNotificationModel.find({ recipientId: staff.id })
            .sort({ createdAt: -1, _id: -1 })
            .limit(limit)
            .exec();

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
            unreadCount: docs.filter((doc) => doc.readAt === undefined).length,
        };
    }
}

export const notificationsService = new NotificationsService();
