import type { Types } from "mongoose";
import { EstimateSnapshotModel } from "@modules/estimate/models/estimate-snapshot.model.js";
import { ReviewModel } from "@modules/review/models/review.model.js";

/**
 * Whether a project's estimate review allows it to be published (M10-T03: "confirmed scope, review status").
 *
 * The scope half is enforced in the publish command itself (a locked Scope Pack). This is the review half: a
 * project made from a brief whose current estimate needed an analyst (medium or custom confidence) is published only
 * once that review is approved (R7-03, N-AI-01). A brief with no estimate, or one that showed a range on its own,
 * has nothing to wait for. A low-confidence estimate went to a consultation instead and does not block publishing.
 */
export interface PublishDecision {
    readonly allowed: boolean;
    readonly reason?: string;
}

export interface PublishGate {
    check(project: { briefId: Types.ObjectId | null }): Promise<PublishDecision>;
}

export const publishGate: PublishGate = {
    check: async (project) => {
        if (!project.briefId) return { allowed: true };
        const snapshot = await EstimateSnapshotModel.findOne({
            briefId: project.briefId,
            status: "current",
        })
            .select({ confidence: 1 })
            .lean()
            .exec();
        if (snapshot?.confidence.gate !== "analyst") return { allowed: true };
        const review = await ReviewModel.findOne({ snapshotRef: snapshot._id })
            .select({ status: 1, returnNote: 1 })
            .lean()
            .exec();
        if (review?.status === "approved") return { allowed: true };
        if (review?.status === "returned") {
            return {
                allowed: false,
                reason: `An analyst sent the estimate back: ${review.returnNote ?? "please review the scope"}. Update your scope and ask for a new estimate.`,
            };
        }
        return {
            allowed: false,
            reason: "An analyst is still checking your estimate. You can publish once it is approved.",
        };
    },
};
