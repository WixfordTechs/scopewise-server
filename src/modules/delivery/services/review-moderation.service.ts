import { Types, type ClientSession } from "mongoose";
import { auditService, type AuditService } from "@shared/audit/audit.service.js";
import {
    ConflictError,
    ForbiddenError,
    InvalidIdError,
    NotFoundError,
} from "@shared/errors/app.error.js";
import type { AuthenticatedStaff } from "@modules/staff-auth/types/staff-auth.types.js";
import type { ReviewStatus } from "@modules/delivery/delivery.constants.js";
import { ReviewModel } from "@modules/delivery/models/review.model.js";
import { MilestoneModel } from "@modules/delivery/models/milestone.model.js";
import { ProjectModel } from "@modules/marketplace/models/project.model.js";
import { queueNotice } from "@modules/marketplace/services/marketplace-notice.js";
import { marketplaceModerationService } from "@modules/marketplace/services/marketplace-moderation.service.js";
import {
    staffNotificationProducer,
    type StaffNotificationProducer,
} from "@modules/notifications/staff-notification.producer.js";

const oid = (value: string): Types.ObjectId => {
    if (!Types.ObjectId.isValid(value)) throw new InvalidIdError("Review is not a valid id.");
    return new Types.ObjectId(value);
};

/**
 * Review moderation (X-MKT-03, D-10/D-11). Reviews start `pending`; staff publish. Hide and restore are reversible,
 * remove is final. Every action returns the moderation snapshot so the screen shows stored truth.
 */
export class ReviewModerationService {
    constructor(
        private readonly audit: AuditService = auditService,
        private readonly notices: StaffNotificationProducer = staffNotificationProducer,
    ) {}

    public async publish(staff: AuthenticatedStaff, id: string, session: ClientSession) {
        const review = await this.load(id, session);
        if (review.status !== "pending")
            throw new ConflictError("Only a pending review can be published.");
        await this.move(review._id, "pending", { status: "published" }, session);
        await this.record("marketplace.review_published", staff, review._id, {}, session);
        await this.notify(
            review.agencyId,
            "published",
            "A client review of you was published",
            "It now shows on your profile.",
            review._id,
            session,
        );
        return marketplaceModerationService.snapshot(session);
    }

    public async hide(
        staff: AuthenticatedStaff,
        id: string,
        reason: string,
        session: ClientSession,
    ) {
        const review = await this.load(id, session);
        if (review.status !== "pending" && review.status !== "published") {
            throw new ConflictError("Only a pending or published review can be hidden.");
        }
        await this.move(
            review._id,
            review.status,
            { status: "hidden", previousStatus: review.status, moderationReason: reason },
            session,
        );
        await this.record(
            "marketplace.review_hidden",
            staff,
            review._id,
            { from: review.status, reason },
            session,
        );
        return marketplaceModerationService.snapshot(session);
    }

    public async restore(staff: AuthenticatedStaff, id: string, session: ClientSession) {
        const review = await this.load(id, session);
        if (review.status !== "hidden")
            throw new ConflictError("Only a hidden review can be restored.");
        const to = review.previousStatus ?? "pending";
        await this.move(
            review._id,
            "hidden",
            { status: to, previousStatus: null, moderationReason: null },
            session,
        );
        await this.record("marketplace.review_restored", staff, review._id, { to }, session);
        return marketplaceModerationService.snapshot(session);
    }

    /** Final, and only from hidden so the reason is already on record. */
    public async remove(staff: AuthenticatedStaff, id: string, session: ClientSession) {
        const review = await this.load(id, session);
        if (review.status !== "hidden")
            throw new ConflictError("Hide the review first, with a reason, then remove it.");
        await this.move(review._id, "hidden", { status: "removed" }, session);
        await this.record(
            "marketplace.review_removed",
            staff,
            review._id,
            { reason: review.moderationReason ?? "Other" },
            session,
        );
        return marketplaceModerationService.snapshot(session);
    }

    /** Customer side (not a route yet). X-MKT-03: only the hiring client, after a completed project or approved milestone. */
    public async submit(
        input: { projectId: string; clientId: string; stars: number; text: string },
        session: ClientSession,
    ): Promise<string> {
        const project = await ProjectModel.findById(oid(input.projectId)).session(session).exec();
        if (!project?.agencyId || project.clientId.toString() !== input.clientId) {
            throw new ForbiddenError("Only the client who hired the agency can review it.");
        }
        const done =
            project.status === "closed" ||
            (await MilestoneModel.exists({ projectId: project._id, state: "approved" }).session(
                session,
            ));
        if (!done)
            throw new ConflictError("A review needs a completed project or an approved milestone.");
        try {
            const [doc] = await ReviewModel.create(
                [
                    {
                        projectId: project._id,
                        clientId: project.clientId,
                        agencyId: project.agencyId,
                        stars: input.stars,
                        text: input.text,
                    },
                ],
                { session },
            );
            await this.audit.record(
                {
                    event: "marketplace.review_submitted",
                    actorId: input.clientId,
                    targetType: "client_review",
                    targetId: doc!._id,
                    metadata: { stars: input.stars },
                },
                { session },
            );
            // M15-T07: staff holding `moderate` hear about a review waiting for moderation.
            await this.notices.reviewSubmitted(
                { reviewId: doc!._id.toString(), stars: input.stars },
                session,
            );
            return doc!._id.toString();
        } catch (error) {
            if ((error as { code?: number }).code === 11000)
                throw new ConflictError("You already reviewed this project.");
            throw error;
        }
    }

    private async load(id: string, session: ClientSession) {
        const doc = await ReviewModel.findById(oid(id)).session(session).exec();
        if (!doc) throw new NotFoundError("That review does not exist.");
        return doc;
    }

    private async move(
        _id: Types.ObjectId,
        expected: ReviewStatus,
        set: Record<string, unknown>,
        session: ClientSession,
    ) {
        const res = await ReviewModel.updateOne(
            { _id, status: expected },
            { $set: set },
            { session },
        ).exec();
        if (res.matchedCount === 0)
            throw new ConflictError("That review changed. Reload and try again.");
    }

    private async notify(
        userId: Types.ObjectId,
        what: string,
        title: string,
        subtitle: string,
        id: Types.ObjectId,
        session: ClientSession,
    ) {
        await queueNotice(
            {
                userId: userId.toString(),
                kind: `review.${what}`,
                title,
                subtitle,
                key: `review:${id.toString()}:${what}`,
            },
            session,
        );
    }

    private async record(
        event:
            | "marketplace.review_published"
            | "marketplace.review_hidden"
            | "marketplace.review_restored"
            | "marketplace.review_removed",
        staff: AuthenticatedStaff,
        targetId: Types.ObjectId,
        metadata: Record<string, string>,
        session: ClientSession,
    ) {
        await this.audit.record(
            { event, actorId: staff.id, targetType: "client_review", targetId, metadata },
            { session },
        );
    }
}

export const reviewModerationService = new ReviewModerationService();
