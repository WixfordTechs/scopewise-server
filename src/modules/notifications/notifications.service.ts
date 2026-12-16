import { Types, type ClientSession } from "mongoose";
import type { AuthenticatedStaff } from "@modules/staff-auth/types/staff-auth.types.js";
import { BadRequestError, NotFoundError } from "@shared/errors/app.error.js";
import { cursorMeta, decodeCursor, encodeCursor } from "@shared/http/pagination.js";
import type {
    NotificationFeedQuery,
    NotificationFeedResponse,
} from "@modules/notifications/notifications.schemas.js";
import {
    StaffNotificationModel,
    type StaffNotificationDoc,
} from "@modules/notifications/models/staff-notification.model.js";

export interface StaffNotificationCreateInput {
    readonly recipientId: string;
    readonly title: string;
    readonly subtitle?: string;
    readonly icon: StaffNotificationDoc["icon"];
    readonly tone: StaffNotificationDoc["tone"];
    readonly href: string;
    /**
     * Stable key of the business event that produced this row. A duplicate is refused by the unique
     * index, so it must only be set where the key is genuinely deterministic.
     */
    readonly sourceEventId?: string;
}

const toObjectId = (value: string, what: string): Types.ObjectId => {
    if (!Types.ObjectId.isValid(value)) throw new NotFoundError(`${what} not found`);
    return new Types.ObjectId(value);
};

/**
 * Staff in-app notifications (M4-T04, X-NOT-01, N-NOT-02).
 *
 * Reads and read-state writes are scoped to the caller (`recipientId` = session staff id), so
 * cross-staff access is impossible by construction. `unreadCount` is a real count query. Marking a
 * row read is idempotent (the first write wins, later calls change nothing) and a row that is not
 * the caller's looks exactly like a row that does not exist.
 *
 * Creation is a separate, in-transaction concern: producers call `createMany` with the session of
 * the business write, so the notification exists if and only if the change committed.
 */
export class NotificationsService {
    public async getFeed(
        staff: AuthenticatedStaff,
        query: NotificationFeedQuery,
    ): Promise<NotificationFeedResponse> {
        const recipientId = new Types.ObjectId(staff.id);
        const after = query.cursor
            ? decodeCursor(query.cursor, ["createdAt", "id"] as const)
            : undefined;

        const filter: Record<string, unknown> = { recipientId };
        if (after) {
            const createdAt = new Date(after.createdAt);
            // A cursor is machine-made; a bad date or id is the same client bug as a bad shape.
            if (Number.isNaN(createdAt.getTime()) || !Types.ObjectId.isValid(String(after.id))) {
                throw new BadRequestError("Invalid cursor");
            }
            const id = new Types.ObjectId(String(after.id));
            filter.$or = [{ createdAt: { $lt: createdAt } }, { createdAt, _id: { $lt: id } }];
        }

        const [rows, unreadCount] = await Promise.all([
            // One extra row: its presence is `hasNext`, so no second count is needed for paging.
            StaffNotificationModel.find(filter)
                .sort({ createdAt: -1, _id: -1 })
                .limit(query.limit + 1)
                .exec(),
            this.unreadCount(recipientId),
        ]);

        const page = rows.slice(0, query.limit);
        const last = page.at(-1);

        return {
            viewer: { id: staff.id, name: staff.name ?? null, role: staff.role },
            available: true,
            milestone: null,
            reason: null,
            items: page.map((doc) => ({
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
            meta: cursorMeta(query, {
                items: page,
                hasNext: rows.length > query.limit,
                cursor: last
                    ? encodeCursor({
                          createdAt: last.createdAt.toISOString(),
                          id: last._id.toString(),
                      })
                    : null,
            }),
        };
    }

    /** Marks one of the caller's own notifications read. Repeating it is harmless. */
    public async markRead(
        staff: AuthenticatedStaff,
        notificationId: string,
    ): Promise<{ id: string; read: true; unreadCount: number }> {
        const recipientId = new Types.ObjectId(staff.id);
        const _id = toObjectId(notificationId, "Notification");

        const row = await StaffNotificationModel.findOne({ _id, recipientId })
            .select({ _id: 1, readAt: 1 })
            .exec();
        if (!row) throw new NotFoundError("Notification not found");

        if (row.readAt === undefined) {
            // Guarded on `readAt` so two tabs racing keep the earliest timestamp.
            await StaffNotificationModel.updateOne(
                { _id, recipientId, readAt: { $exists: false } },
                { $set: { readAt: new Date() } },
            ).exec();
        }

        return { id: _id.toString(), read: true, unreadCount: await this.unreadCount(recipientId) };
    }

    /** Marks everything the caller has unread as read; returns how many rows moved. */
    public async markAllRead(
        staff: AuthenticatedStaff,
    ): Promise<{ updated: number; unreadCount: 0 }> {
        const result = await StaffNotificationModel.updateMany(
            { recipientId: new Types.ObjectId(staff.id), readAt: { $exists: false } },
            { $set: { readAt: new Date() } },
        ).exec();
        return { updated: result.modifiedCount, unreadCount: 0 };
    }

    /**
     * Creates notifications inside the caller's transaction. Display fields only — never a
     * credential, secret or free text written by a customer (N-NOT-02).
     */
    public async createMany(
        inputs: readonly StaffNotificationCreateInput[],
        session: ClientSession,
    ): Promise<void> {
        if (inputs.length === 0) return;
        await StaffNotificationModel.create(
            inputs.map((input) => ({
                recipientId: new Types.ObjectId(input.recipientId),
                title: input.title,
                subtitle: input.subtitle ?? "",
                icon: input.icon,
                tone: input.tone,
                href: input.href,
                ...(input.sourceEventId ? { sourceEventId: input.sourceEventId } : {}),
            })),
            { session, ordered: true },
        );
    }

    /**
     * Outside-a-transaction creation for the outbox worker (M2-T07): at-least-once redelivery of the
     * same `sourceEventId` returns the existing row instead of a second record.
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

    private unreadCount(recipientId: Types.ObjectId): Promise<number> {
        return StaffNotificationModel.countDocuments({
            recipientId,
            readAt: { $exists: false },
        }).exec();
    }
}

export const notificationsService = new NotificationsService();
