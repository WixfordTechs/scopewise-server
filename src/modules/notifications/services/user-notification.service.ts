import { Types } from "mongoose";
import { InvalidIdError, NotFoundError } from "@shared/errors/app.error.js";
import {
    UserNotificationModel,
    type UserNotificationDoc,
} from "@modules/notifications/models/user-notification.model.js";
import { notificationPreferenceService } from "@modules/notifications/services/notification-preference.service.js";

const page_size = 30;

const toId = (value: string): Types.ObjectId => {
    if (!Types.ObjectId.isValid(value)) throw new InvalidIdError("That is not a valid id.");
    return new Types.ObjectId(value);
};

const toView = (row: UserNotificationDoc) => ({
    id: row._id.toString(),
    kind: row.kind,
    title: row.title,
    subtitle: row.subtitle,
    href: row.href,
    read: row.readAt !== undefined,
    createdAt: row.createdAt.toISOString(),
});

/** The customer's own bell. Everything is scoped by the session's user id, never by client input. */
export class UserNotificationService {
    public async feed(userId: string) {
        const id = toId(userId);
        const [rows, unreadCount] = await Promise.all([
            UserNotificationModel.find({ userId: id })
                .sort({ createdAt: -1, _id: -1 })
                .limit(page_size)
                .exec(),
            UserNotificationModel.countDocuments({ userId: id, readAt: { $exists: false } }),
        ]);
        return { items: rows.map(toView), unreadCount };
    }

    public async markRead(userId: string, notificationId: string) {
        const id = toId(userId);
        const _id = toId(notificationId);
        const row = await UserNotificationModel.findOne({ _id, userId: id }).exec();
        if (!row) throw new NotFoundError("Notification not found");
        if (row.readAt === undefined) {
            await UserNotificationModel.updateOne(
                { _id, userId: id, readAt: { $exists: false } },
                { $set: { readAt: new Date() } },
            ).exec();
        }
        return {
            id: _id.toString(),
            unreadCount: await UserNotificationModel.countDocuments({
                userId: id,
                readAt: { $exists: false },
            }),
        };
    }

    public async markAllRead(userId: string) {
        const result = await UserNotificationModel.updateMany(
            { userId: toId(userId), readAt: { $exists: false } },
            { $set: { readAt: new Date() } },
        ).exec();
        return { updated: result.modifiedCount, unreadCount: 0 };
    }

    /** Creates the row once per outbox event; a redelivery is a no-op. Muted optional categories are skipped. */
    public async createOnce(input: {
        userId: string;
        kind: string;
        title: string;
        subtitle: string;
        href: string;
        sourceEventId: string;
    }): Promise<void> {
        if (!(await notificationPreferenceService.allows(input.userId, input.kind))) return;
        try {
            await UserNotificationModel.create({ ...input, userId: toId(input.userId) });
        } catch (error) {
            if ((error as { code?: number }).code !== 11000) throw error;
        }
    }
}

export const userNotificationService = new UserNotificationService();

/** Display text for a vetting decision (X-AUTH-03). The reason is behind the link, not in the bell. */
export const vettingNotice = (
    decision: string,
    tier: string | undefined,
): { title: string; subtitle: string } => {
    if (decision === "approve") {
        return {
            title: "Your agency was verified",
            subtitle: tier ? `Your tier is ${tier}.` : "Your verification is complete.",
        };
    }
    if (decision === "reject") {
        return {
            title: "Your verification was not approved",
            subtitle: "Open your application to read why and when you can apply again.",
        };
    }
    if (decision === "more") {
        return {
            title: "We need more information",
            subtitle: "Open your application to see what is missing.",
        };
    }
    return {
        title: "Your verification status changed",
        subtitle: "Open your application for details.",
    };
};
