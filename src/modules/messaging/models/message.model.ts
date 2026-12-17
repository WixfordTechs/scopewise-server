import { Schema, model, type Types } from "mongoose";

/** One message between a project's client and one agency (X-MSG-01). Text only; contact details are filtered. */
/** A file carried by a message (R5-03). The copy is what the thread renders; the attachment row stays the record. */
export interface MessageFile {
    attachmentId: Types.ObjectId;
    filename: string;
    url: string;
    contentType: string;
    bytes: number;
}

export interface MessageDoc {
    readonly _id: Types.ObjectId;
    projectId: Types.ObjectId;
    agencyId: Types.ObjectId;
    senderId: Types.ObjectId;
    text: string;
    files: MessageFile[];
    createdAt: Date;
}

const schema = new Schema<MessageDoc>(
    {
        projectId: { type: Schema.Types.ObjectId, required: true },
        agencyId: { type: Schema.Types.ObjectId, required: true },
        senderId: { type: Schema.Types.ObjectId, required: true },
        text: { type: String, required: true, trim: true, maxlength: 2000 },
        files: {
            type: [
                new Schema<MessageFile>(
                    {
                        attachmentId: { type: Schema.Types.ObjectId, required: true },
                        filename: { type: String, required: true, maxlength: 255 },
                        url: { type: String, required: true, maxlength: 1000 },
                        contentType: { type: String, default: "application/octet-stream" },
                        bytes: { type: Number, required: true, min: 0 },
                    },
                    { _id: false },
                ),
            ],
            default: [],
        },
    },
    {
        collection: "messages",
        timestamps: { createdAt: true, updatedAt: false },
        versionKey: false,
    },
);
schema.index({ projectId: 1, agencyId: 1, createdAt: -1, _id: -1 });

export const MessageModel = model<MessageDoc>("Message", schema);
