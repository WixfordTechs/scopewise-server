import { z } from "zod";
import { cursor_pagination_schema, paginationMetaSchema } from "@shared/http/pagination.js";

/**
 * Staff notification contract (M4-T04, X-NOT-01, N-NOT-02).
 *
 * The recipient is always the signed-in staff member: there is no recipient parameter, so one
 * staff member can never read or change another's bell. Channel is in-app only; read state is
 * per user (`read`, `read-all`).
 */

export const notificationFeedQuerySchema = cursor_pagination_schema;

export const notification_icons = [
    "clock",
    "queue",
    "flag",
    "swap",
    "mega",
    "shield",
    "card",
    "log",
] as const;
export const notification_tones = ["red", "blue", "amber", "green", "violet"] as const;

export const notificationItemSchema = z.object({
    id: z.string(),
    title: z.string(),
    subtitle: z.string(),
    at: z.iso.datetime(),
    read: z.boolean(),
    icon: z.enum(notification_icons),
    tone: z.enum(notification_tones),
    href: z.string(),
});

export const notificationFeedSchema = z.object({
    viewer: z.object({
        id: z.string(),
        name: z.string().nullable(),
        role: z.string(),
    }),
    /**
     * Kept for contract stability (additive-only rules, N-DATA-01d). The store has existed since
     * M2-T07, so this is always `true` and `milestone`/`reason` are always `null`.
     */
    available: z.boolean(),
    milestone: z.string().nullable(),
    reason: z.string().nullable(),
    items: z.array(notificationItemSchema),
    /** A true count over the caller's unread rows, never derived from the page. */
    unreadCount: z.number().int().min(0),
    meta: paginationMetaSchema,
});

export const notificationReadReceiptSchema = z.object({
    id: z.string(),
    read: z.literal(true),
    unreadCount: z.number().int().min(0),
});

export const notificationReadAllReceiptSchema = z.object({
    /** Rows this call moved from unread to read; 0 on a repeat. */
    updated: z.number().int().min(0),
    unreadCount: z.literal(0),
});

export const notificationPreferencesSchema = z
    .object({
        preferences: z
            .object({
                messages: z.boolean(),
                bids: z.boolean(),
                delivery: z.boolean(),
            })
            .strict(),
    })
    .strict();

export const updateNotificationPreferencesSchema = z
    .object({
        messages: z.boolean().optional(),
        bids: z.boolean().optional(),
        delivery: z.boolean().optional(),
    })
    .strict()
    .refine(
        (value) => Object.keys(value).length > 0,
        "Send at least one notification preference to change.",
    );

export type NotificationFeedResponse = z.infer<typeof notificationFeedSchema>;
export type NotificationItemResponse = z.infer<typeof notificationItemSchema>;
export type NotificationFeedQuery = z.infer<typeof notificationFeedQuerySchema>;
