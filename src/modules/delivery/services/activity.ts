import type { ClientSession, Types } from "mongoose";
import {
    ProjectActivityModel,
    type ActivityKind,
} from "@modules/delivery/models/project-activity.model.js";

/** Adds one line to a project's history inside the caller's transaction. */
export const recordActivity = async (
    session: ClientSession,
    entry: {
        projectId: Types.ObjectId;
        actor: "client" | "agency" | "system";
        kind: ActivityKind;
        text: string;
        refId?: string | null;
    },
): Promise<void> => {
    await ProjectActivityModel.create(
        [{ ...entry, text: entry.text.slice(0, 300), refId: entry.refId ?? null, at: new Date() }],
        { session },
    );
};
