import type { ClientSession, Types } from "mongoose";
import { ProjectModel } from "@modules/marketplace/models/project.model.js";
import { recordActivity } from "@modules/delivery/services/activity.js";
import { MilestoneModel } from "@modules/delivery/models/milestone.model.js";

/**
 * After a milestone is approved (by the client or by the daily auto-release) the next planned one starts; when none
 * is left and all are approved, the project is complete (`closed`). Shared so both paths behave the same (P10 J-06).
 */
export const startNextMilestone = async (
    projectId: Types.ObjectId,
    session: ClientSession,
): Promise<void> => {
    const next = await MilestoneModel.findOneAndUpdate(
        { projectId, state: "planned" },
        { $set: { state: "in_progress" } },
        { sort: { number: 1 }, session, returnDocument: "after" },
    ).exec();
    if (next) return;
    const open = await MilestoneModel.exists({ projectId, state: { $ne: "approved" } }).session(
        session,
    );
    if (!open) {
        const closed = await ProjectModel.updateOne(
            { _id: projectId, status: "published" },
            { $set: { status: "closed", closedReason: "completed" } },
            { session },
        ).exec();
        if (closed.modifiedCount === 1) {
            await recordActivity(session, {
                projectId,
                actor: "system",
                kind: "project_closed",
                text: "Every milestone is approved. The project is complete.",
            });
        }
    }
};
