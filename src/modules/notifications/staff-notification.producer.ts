import type { ClientSession } from "mongoose";
import {
    hasPermission,
    role_labels,
    staff_roles,
    type StaffRole,
} from "@modules/staff-auth/constants/staff-auth.constants.js";
import { StaffModel } from "@modules/staff-auth/models/staff.model.js";
import {
    notificationsService,
    type NotificationsService,
} from "@modules/notifications/notifications.service.js";

/**
 * The events that create an in-app staff notification (N-NOT-02, approved 2026-12-16).
 *
 * Every method takes the session of the business write, so the notification is committed together
 * with the change that caused it and is rolled back with it — there is no "notification without a
 * change" and no "change without a notification". Text is built here from ids, references and role
 * names only: never a customer's free text, name or contact detail, because a bell row is read by
 * staff who may not hold the permission to see that record.
 */
export class StaffNotificationProducer {
    constructor(private readonly notifications: NotificationsService = notificationsService) {}

    /** Active staff holding one permission, and only them: a bell row is never sent to a role that cannot open its screen. */
    private async recipientsFor(
        permission: Parameters<typeof hasPermission>[1],
        session: ClientSession,
    ) {
        const roles = staff_roles.filter((role) => hasPermission(role, permission));
        return StaffModel.find({ status: "active", role: { $in: roles } })
            .select({ _id: 1 })
            .session(session)
            .exec();
    }

    /** A review now belongs to `assigneeId`. Self-assignment is not news to the person who did it. */
    public async reviewAssigned(
        input: {
            readonly reviewId: string;
            readonly reference: string;
            readonly version: number;
            readonly assigneeId: string;
            readonly actorId: string;
        },
        session: ClientSession,
    ): Promise<void> {
        if (input.assigneeId === input.actorId) return;
        await this.notifications.createMany(
            [
                {
                    recipientId: input.assigneeId,
                    title: `Review ${input.reference} was assigned to you`,
                    subtitle: "Open it in the review queue.",
                    icon: "queue",
                    tone: "blue",
                    href: `/queue?drawer=review&id=${input.reviewId}`,
                    // Deterministic: one review version is assigned to one person at most once.
                    sourceEventId: `review.assigned:${input.reviewId}:${input.version}`,
                },
            ],
            session,
        );
    }

    /** A reconciliation mismatch (N-FIN-04): everyone who holds `revenue` hears about it, once per day. */
    public async discrepancyFound(
        input: { readonly day: string; readonly runId: string },
        session: ClientSession,
    ): Promise<void> {
        const roles = staff_roles.filter((role) => hasPermission(role, "revenue"));
        const recipients = await StaffModel.find({ status: "active", role: { $in: roles } })
            .select({ _id: 1 })
            .session(session)
            .exec();
        await this.notifications.createMany(
            recipients.map((recipient) => ({
                recipientId: recipient._id.toString(),
                title: "Reconciliation found a difference",
                subtitle: `Day ${input.day}. Open Funds to resolve it.`,
                icon: "card" as const,
                tone: "red" as const,
                href: "/funds?tab=balances",
                sourceEventId: `money.discrepancy:${input.runId}:${recipient._id.toString()}`,
            })),
            session,
        );
    }

    /** An agency application needs vetting: every active staff member who holds `vet` hears about it. */
    public async applicationReceived(
        input: {
            readonly applicationId: string;
            readonly version: number;
            readonly resubmitted: boolean;
        },
        session: ClientSession,
    ): Promise<void> {
        const roles = staff_roles.filter((role) => hasPermission(role, "vet"));
        const recipients = await StaffModel.find({ status: "active", role: { $in: roles } })
            .select({ _id: 1 })
            .session(session)
            .exec();

        await this.notifications.createMany(
            recipients.map((recipient) => ({
                recipientId: recipient._id.toString(),
                title: input.resubmitted
                    ? "An agency resubmitted its application"
                    : "New agency application to vet",
                subtitle: input.resubmitted
                    ? "The agency answered your request for more information."
                    : "It is ready for the vetting checks.",
                icon: "shield" as const,
                tone: "amber" as const,
                href: `/vetting?drawer=app&id=${input.applicationId}`,
                sourceEventId: `verification.applied:${input.applicationId}:${input.version}:${recipient._id.toString()}`,
            })),
            session,
        );
    }

    /** A customer asked for a consultation from the web (R7-04): staff with `crm` book the slot in CRM. */
    public async consultationRequested(
        input: { readonly leadId: string },
        session: ClientSession,
    ): Promise<void> {
        const recipients = await this.recipientsFor("crm", session);
        await this.notifications.createMany(
            recipients.map((recipient) => ({
                recipientId: recipient._id.toString(),
                title: "A client asked for a consultation",
                subtitle: "Open the lead in CRM to book a slot.",
                icon: "clock" as const,
                tone: "amber" as const,
                href: `/crm?kind=client&view=list&drawer=lead&id=${input.leadId}`,
                sourceEventId: `consultation.request:${input.leadId}:${recipient._id.toString()}`,
            })),
            session,
        );
    }

    /** A client review was submitted and awaits moderation (`moderate`, N-MKT-05 D-10). Text carries ids only. */
    public async reviewSubmitted(
        input: { readonly reviewId: string; readonly stars: number },
        session: ClientSession,
    ): Promise<void> {
        const recipients = await this.recipientsFor("moderate", session);
        await this.notifications.createMany(
            recipients.map((recipient) => ({
                recipientId: recipient._id.toString(),
                title: "A client review is waiting for moderation",
                subtitle: `${input.stars}-star review. Publish, hide or remove it.`,
                icon: "queue" as const,
                tone: "amber" as const,
                href: "/moderation?tab=reviews",
                sourceEventId: `review:${input.reviewId}:submitted:${recipient._id.toString()}`,
            })),
            session,
        );
    }

    /** A server filter raised a moderation flag (D8 contact attempts, price, duplicate). */
    public async flagRaised(
        input: {
            readonly flagId: string;
            readonly severity: "amber" | "red";
            readonly location: string;
        },
        session: ClientSession,
    ): Promise<void> {
        const recipients = await this.recipientsFor("moderate", session);
        await this.notifications.createMany(
            recipients.map((recipient) => ({
                recipientId: recipient._id.toString(),
                title: "A moderation flag needs review",
                subtitle: `${input.location} · ${input.severity} severity`,
                icon: "flag" as const,
                tone: input.severity,
                href: "/moderation?tab=flags",
                sourceEventId: `marketplace.flag:${input.flagId}:${recipient._id.toString()}`,
            })),
            session,
        );
    }

    /** A dispute was opened by either party or by cancelling a running milestone; staff with `moderate` decide it. */
    public async disputeOpened(
        input: { readonly disputeId: string },
        session: ClientSession,
    ): Promise<void> {
        const recipients = await this.recipientsFor("moderate", session);
        await this.notifications.createMany(
            recipients.map((recipient) => ({
                recipientId: recipient._id.toString(),
                title: "A dispute is waiting for a decision",
                subtitle: "Open Disputes to review the statements or ask a question.",
                icon: "flag" as const,
                tone: "red" as const,
                href: `/disputes?drawer=dispute&id=${input.disputeId}`,
                sourceEventId: `dispute:${input.disputeId}:opened:${recipient._id.toString()}`,
            })),
            session,
        );
    }

    /** An agency requested a withdrawal; the `payouts` holder approves or rejects it after the four checks. */
    public async payoutRequested(
        input: { readonly payoutId: string },
        session: ClientSession,
    ): Promise<void> {
        const recipients = await this.recipientsFor("payouts", session);
        await this.notifications.createMany(
            recipients.map((recipient) => ({
                recipientId: recipient._id.toString(),
                title: "A withdrawal is waiting for approval",
                subtitle: "Open Funds to run the payout checks.",
                icon: "card" as const,
                tone: "amber" as const,
                href: "/funds?tab=payouts",
                sourceEventId: `payout:${input.payoutId}:requested:${recipient._id.toString()}`,
            })),
            session,
        );
    }

    /** A client asked for a refund; the `payouts` holder approves or rejects it. */
    public async refundRequested(
        input: { readonly refundId: string },
        session: ClientSession,
    ): Promise<void> {
        const recipients = await this.recipientsFor("payouts", session);
        await this.notifications.createMany(
            recipients.map((recipient) => ({
                recipientId: recipient._id.toString(),
                title: "A refund request is waiting for review",
                subtitle: "Open Funds to approve or reject it.",
                icon: "card" as const,
                tone: "amber" as const,
                href: "/funds?tab=refunds",
                sourceEventId: `refund:${input.refundId}:requested:${recipient._id.toString()}`,
            })),
            session,
        );
    }

    /** The staff member's own role changed. */
    public async roleChanged(
        input: { readonly staffId: string; readonly toRole: StaffRole },
        session: ClientSession,
    ): Promise<void> {
        await this.notifications.createMany(
            [
                {
                    recipientId: input.staffId,
                    title: `Your role is now ${role_labels[input.toRole]}`,
                    subtitle: "Your access changed and you were signed out of other sessions.",
                    icon: "shield",
                    tone: "violet",
                    href: "/overview",
                },
            ],
            session,
        );
    }

    /** The staff member's own account was suspended. They see it when access is restored. */
    public async accountSuspended(
        input: { readonly staffId: string },
        session: ClientSession,
    ): Promise<void> {
        await this.notifications.createMany(
            [
                {
                    recipientId: input.staffId,
                    title: "Your account was suspended",
                    subtitle: "An administrator suspended access to the admin console.",
                    icon: "flag",
                    tone: "red",
                    href: "/overview",
                },
            ],
            session,
        );
    }

    public async accountReactivated(
        input: { readonly staffId: string },
        session: ClientSession,
    ): Promise<void> {
        await this.notifications.createMany(
            [
                {
                    recipientId: input.staffId,
                    title: "Your account was reactivated",
                    subtitle: "An administrator restored your access.",
                    icon: "shield",
                    tone: "green",
                    href: "/overview",
                },
            ],
            session,
        );
    }
}

export const staffNotificationProducer = new StaffNotificationProducer();
