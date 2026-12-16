import { Schema, model, type Types } from "mongoose";

/** One conversation per project and agency, with the unread counters for each side so the badge is a cheap read. */
export interface MessageThreadDoc {
    readonly _id: Types.ObjectId;
    projectId: Types.ObjectId;
    agencyId: Types.ObjectId;
    clientId: Types.ObjectId;
    lastText: string;
    lastAt: Date;
    unreadClient: number;
    unreadAgency: number;
}

const schema = new Schema<MessageThreadDoc>(
    {
        projectId: { type: Schema.Types.ObjectId, required: true },
        agencyId: { type: Schema.Types.ObjectId, required: true },
        clientId: { type: Schema.Types.ObjectId, required: true },
        lastText: { type: String, default: "", maxlength: 2000 },
        lastAt: { type: Date, required: true },
        unreadClient: { type: Number, default: 0, min: 0 },
        unreadAgency: { type: Number, default: 0, min: 0 },
    },
    { collection: "message_threads", versionKey: false, timestamps: false },
);
schema.index({ projectId: 1, agencyId: 1 }, { unique: true });
schema.index({ clientId: 1, lastAt: -1 });
schema.index({ agencyId: 1, lastAt: -1 });

export const MessageThreadModel = model<MessageThreadDoc>("MessageThread", schema);
