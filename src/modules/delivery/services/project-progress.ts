import type { ClientSession, Types } from "mongoose";
import { ProjectModel } from "@modules/marketplace/models/project.model.js";
import { recordActivity } from "@modules/delivery/services/activity.js";
import { MilestoneModel } from "@modules/delivery/models/milestone.model.js";
import { queueNotice } from "@modules/marketplace/services/marketplace-notice.js";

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
            // The end of the lifecycle is told once to both sides; the same route runs for the client's
            // approval and for the 14-day automatic release (X-FIN-03), so neither path can forget it.
            const project = await ProjectModel.findById(projectId)
                .select({ clientId: 1, agencyId: 1 })
                .session(session)
                .lean()
                .exec();
            if (project) {
                await queueNotice(
                    {
                        userId: project.clientId.toString(),
                        kind: "market.project_completed",
                        title: "Your project is complete",
                        subtitle: "Every milestone is approved. You can review the agency.",
                        key: `project:${projectId.toString()}:completed`,
                    },
                    session,
                );
                if (project.agencyId) {
                    await queueNotice(
                        {
                            userId: project.agencyId.toString(),
                            kind: "market.project_completed",
                            title: "The project is complete",
                            subtitle: "Every milestone is approved. Thank you for the work.",
                            key: `project:${projectId.toString()}:completed:agency`,
                        },
                        session,
                    );
                }
            }
        }
    }
};
