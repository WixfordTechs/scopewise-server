import type { Types } from "mongoose";
import { ProjectModel } from "@modules/marketplace/models/project.model.js";

/**
 * Completed-project count for an agency (M7 stats, used by vetting Proven and profile views).
 *
 * The authoritative completion signal is the project lifecycle: `startNextMilestone` closes a
 * project only after every milestone is approved (`status: "closed"`, `closedReason: "completed"`).
 * Cancelled projects (`closedReason: "cancelled"`), active/held projects and disputed/incomplete
 * projects are excluded. Uses the existing `{ status, agencyId }` index prefix; no duplicate
 * counter is stored.
 */
export const completedProjectsFilter = (agencyUserId: Types.ObjectId) => ({
    agencyId: agencyUserId,
    status: "closed" as const,
    closedReason: "completed" as const,
});

export const countCompletedProjects = (agencyUserId: Types.ObjectId): Promise<number> =>
    ProjectModel.countDocuments(completedProjectsFilter(agencyUserId)).exec();
