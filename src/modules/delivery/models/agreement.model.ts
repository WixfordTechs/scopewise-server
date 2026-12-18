import { Schema, model, type Types } from "mongoose";

/** One side's click-to-accept: who, when, from where and on which version (D7). */
export interface AgreementAcceptance {
    userId: Types.ObjectId;
    acceptedAt: Date;
    /** The address the click came from, kept for the record and read by staff, never published to the other party. */
    ip: string;
    version: number;
}

/**
 * One version of a project's service agreement (R4-02, D7). Version 1 is written when the client accepts the
 * plan; a change request that changes the scope writes the next version. A version is never edited: the text and
 * its checksum are fixed at creation, and the acceptances and the lock are the only things added afterwards. The
 * lock is what a funding step must wait for (R6).
 */
export interface AgreementDoc {
    readonly _id: Types.ObjectId;
    projectId: Types.ObjectId;
    version: number;
    /** The project's scope version this text was generated from; a bump is what creates the next version. */
    scopeVersion: number;
    text: string;
    checksum: string;
    /** When each side opened this version; both set is the `reviewed` stage. */
    readByClientAt: Date | null;
    readByAgencyAt: Date | null;
    acceptedByClient: AgreementAcceptance | null;
    acceptedByAgency: AgreementAcceptance | null;
    lockedAt: Date | null;
    lockedBy: "client" | "agency" | null;
    createdAt: Date;
}

const acceptance = new Schema<AgreementAcceptance>(
    {
        userId: { type: Schema.Types.ObjectId, required: true },
        acceptedAt: { type: Date, required: true },
        ip: { type: String, required: true, maxlength: 64 },
        version: { type: Number, required: true, min: 1 },
    },
    { _id: false },
);

const schema = new Schema<AgreementDoc>(
    {
        projectId: { type: Schema.Types.ObjectId, required: true },
        version: { type: Number, required: true, min: 1 },
        scopeVersion: { type: Number, required: true, min: 1 },
        text: { type: String, required: true, maxlength: 20_000 },
        checksum: { type: String, required: true, maxlength: 64 },
        readByClientAt: { type: Date, default: null },
        readByAgencyAt: { type: Date, default: null },
        acceptedByClient: { type: acceptance, default: null },
        acceptedByAgency: { type: acceptance, default: null },
        lockedAt: { type: Date, default: null },
        lockedBy: { type: String, enum: ["client", "agency", null], default: null },
    },
    {
        collection: "delivery_agreements",
        timestamps: { createdAt: true, updatedAt: false },
        versionKey: false,
    },
);
// One row per project and version; the newest version is the one in force.
schema.index({ projectId: 1, version: 1 }, { unique: true });

export const AgreementModel = model<AgreementDoc>("DeliveryAgreement", schema);
