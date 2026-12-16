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
