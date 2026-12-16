import { Schema, model, type Types } from "mongoose";

/** One message between a project's client and one agency (X-MSG-01). Text only; contact details are filtered. */
export interface MessageDoc {
    readonly _id: Types.ObjectId;
    projectId: Types.ObjectId;
    agencyId: Types.ObjectId;
    senderId: Types.ObjectId;
    text: string;
    createdAt: Date;
}

const schema = new Schema<MessageDoc>(
    {
        projectId: { type: Schema.Types.ObjectId, required: true },
        agencyId: { type: Schema.Types.ObjectId, required: true },
        senderId: { type: Schema.Types.ObjectId, required: true },
        text: { type: String, required: true, trim: true, maxlength: 2000 },
    },
    {
        collection: "messages",
        timestamps: { createdAt: true, updatedAt: false },
        versionKey: false,
    },
);
schema.index({ projectId: 1, agencyId: 1, createdAt: -1, _id: -1 });

export const MessageModel = model<MessageDoc>("Message", schema);
