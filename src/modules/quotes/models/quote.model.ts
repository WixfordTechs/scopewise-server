import { Schema, model, type Types } from "mongoose";
import { quote_statuses, type QuoteStatus } from "@modules/quotes/quotes.constants.js";

/** One line of a quote: what is delivered and what it costs. Money is integer BDT minor units (X-FIN-04). */
export interface QuoteFeature {
    name: string;
    amountMinor: number;
}

/**
 * One version of a quote. A new version is written when the agency changes a quote it has already sent, so the client
 * can always see the version they were sent and the one they answered.
 */
export interface QuoteVersion {
    number: number;
    title: string;
    clientName: string;
    clientCompany: string;
    summary: string;
    features: QuoteFeature[];
    /** The sum of the features, computed by the server; a client's number is never trusted. */
    totalMinor: number;
    note: string;
    createdAt: Date;
}

/** What the guest said through the private link. */
export interface QuoteReply {
    choice: "confirm" | "change";
    text: string;
    at: Date;
}

/**
 * An agency's quote to its own client (R4-06): versioned, with the private client link that lets the client read and
 * answer it without an account (R4-07). The link is stored hashed, expiring and revocable.
 */
export interface QuoteDoc {
    readonly _id: Types.ObjectId;
    agencyId: Types.ObjectId;
    status: QuoteStatus;
    versions: QuoteVersion[];
    guestTokenHash: string | null;
    guestTokenExpiresAt: Date | null;
    guestTokenRevokedAt: Date | null;
    sentAt: Date | null;
    reply: QuoteReply | null;
    createdAt: Date;
}

const feature = new Schema<QuoteFeature>(
    {
        name: { type: String, required: true, trim: true, maxlength: 200 },
        amountMinor: { type: Number, required: true, min: 1, validate: Number.isInteger },
    },
    { _id: false },
);

const version = new Schema<QuoteVersion>(
    {
        number: { type: Number, required: true, min: 1 },
        title: { type: String, required: true, trim: true, maxlength: 200 },
        clientName: { type: String, required: true, trim: true, maxlength: 120 },
        clientCompany: { type: String, default: "", trim: true, maxlength: 120 },
        summary: { type: String, required: true, maxlength: 2000 },
        features: { type: [feature], default: [] },
        totalMinor: { type: Number, required: true, min: 0, validate: Number.isInteger },
        note: { type: String, default: "", maxlength: 1000 },
        createdAt: { type: Date, required: true },
    },
    { _id: false },
);

const schema = new Schema<QuoteDoc>(
    {
        agencyId: { type: Schema.Types.ObjectId, required: true },
        status: { type: String, enum: quote_statuses, default: "draft" },
        versions: { type: [version], default: [] },
        guestTokenHash: { type: String, default: null },
        guestTokenExpiresAt: { type: Date, default: null },
        guestTokenRevokedAt: { type: Date, default: null },
        sentAt: { type: Date, default: null },
        reply: {
            type: new Schema<QuoteReply>(
                {
                    choice: { type: String, enum: ["confirm", "change"], required: true },
                    text: { type: String, default: "", maxlength: 1000 },
                    at: { type: Date, required: true },
                },
                { _id: false },
            ),
            default: null,
        },
    },
    {
        collection: "agency_quotes",
        timestamps: { createdAt: true, updatedAt: false },
        versionKey: false,
    },
);
schema.index({ agencyId: 1, createdAt: -1, _id: -1 });
// One live link per quote at a time; a lookup by token must find at most one quote.
schema.index({ guestTokenHash: 1 }, { sparse: true });

export const QuoteModel = model<QuoteDoc>("AgencyQuote", schema);
