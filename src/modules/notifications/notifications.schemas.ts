import { z } from "zod";
import { cursor_pagination_schema } from "@shared/http/pagination.js";

/**
 * Staff notification feed contract (M4-T04).
 *
 * The recipient is always the signed-in staff member: there is no recipient
 * parameter, so one staff member can never read another's feed. The store
 * arrives with M2-T07 (X-NOT-01 is open); until then the feed is empty and
 * says so, instead of inventing delivery, retention or read-state policy.
 */

export const notificationFeedQuerySchema = cursor_pagination_schema;

export const notificationItemSchema = z.object({
    id: z.string(),
    title: z.string(),
    subtitle: z.string(),
    at: z.iso.datetime(),
    read: z.boolean(),
    icon: z.enum(["clock", "queue", "flag", "swap", "mega", "shield", "card", "log"]),
    tone: z.enum(["red", "blue", "amber", "green", "violet"]),
    href: z.string(),
});

export const notificationFeedSchema = z.object({
    viewer: z.object({
        id: z.string(),
        name: z.string().nullable(),
        role: z.string(),
    }),
    /** True only once the M2-T07 store exists and is being read. */
    available: z.boolean(),
    milestone: z.string().nullable(),
    reason: z.string().nullable(),
    items: z.array(notificationItemSchema),
    unreadCount: z.number(),
});

export type NotificationFeedResponse = z.infer<typeof notificationFeedSchema>;
export type NotificationItemResponse = z.infer<typeof notificationItemSchema>;
