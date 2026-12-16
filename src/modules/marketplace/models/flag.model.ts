import { Schema, model, type Types } from "mongoose";
import {
    flag_actions,
    flag_kinds,
    flag_severities,
    type FlagAction,
    type FlagKind,
    type FlagSeverity,
} from "@modules/marketplace/marketplace.constants.js";

/**
 * A moderation flag (M-03). `text` is a display line written by the code that raised it and never a copy of a
 * message or bid body, so staff see what tripped without the flag becoming a second copy of private content.
 */
export interface FlagDoc {
    readonly _id: Types.ObjectId;
    kind: FlagKind;
    severity: FlagSeverity;
    agencyId: Types.ObjectId;
    projectId: Types.ObjectId | null;
    bidId: Types.ObjectId | null;
    location: string;
    text: string;
    status: "open" | "resolved";
    action: FlagAction | null;
    resolvedBy: Types.ObjectId | null;
    resolvedAt: Date | null;
    createdAt: Date;
}

const schema = new Schema<FlagDoc>(
    {
        kind: { type: String, enum: flag_kinds, required: true },
        severity: { type: String, enum: flag_severities, required: true },
        agencyId: { type: Schema.Types.ObjectId, required: true, index: true },
        projectId: { type: Schema.Types.ObjectId, default: null },
        bidId: { type: Schema.Types.ObjectId, default: null },
        location: { type: String, required: true, trim: true, maxlength: 200 },
        text: { type: String, required: true, trim: true, maxlength: 300 },
        status: { type: String, enum: ["open", "resolved"], default: "open" },
        action: { type: String, enum: [...flag_actions, null], default: null },
        resolvedBy: { type: Schema.Types.ObjectId, default: null },
        resolvedAt: { type: Date, default: null },
    },
    {
        collection: "marketplace_flags",
        timestamps: { createdAt: true, updatedAt: false },
        versionKey: false,
    },
);
schema.index({ status: 1, createdAt: -1 });

export const FlagModel = model<FlagDoc>("MarketplaceFlag", schema);
