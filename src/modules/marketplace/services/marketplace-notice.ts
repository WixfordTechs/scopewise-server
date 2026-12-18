import type { ClientSession } from "mongoose";
import { outboxService } from "@shared/outbox/outbox.service.js";

/**
 * Queues an in-app notice for a customer (P6 M-07). The text is fixed display copy, never the staff reason: the
 * reason stays in the audit log. Delivery is the `marketplace.notice` outbox handler, once per `key`.
 */
export const queueNotice = async (
    notice: {
        userId: string;
        kind: string;
        title: string;
        subtitle: string;
        key: string;
        href?: string;
    },
    session: ClientSession,
): Promise<void> => {
    await outboxService.enqueue(
        {
            aggregateType: "marketplace_notice",
            aggregateId: notice.userId,
            type: "marketplace.notice",
            payload: {
                userId: notice.userId,
                kind: notice.kind,
                title: notice.title,
                subtitle: notice.subtitle,
                href: notice.href ?? "/workspace",
            },
            dedupeKey: `marketplace:notice:${notice.key}`,
        },
        { session },
    );
};
