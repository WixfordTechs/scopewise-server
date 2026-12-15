import { Schema, model, type Types } from "mongoose";

/**
 * One portfolio entry on an agency profile (M7-T05, N-PROF-01 §4 `portfolio`).
 *
 * Design notes that matter:
 * - **Files are references, not copies.** `mediaIds` point at `media` rows, which are the record of truth
 *   for what Cloudinary holds (X-FILE-02). Storing a bare URL would let a profile outlive or mislabel the
 *   asset, and the cleanup sweep could delete a file that a page still shows.
 * - **Ownership is on the row** (`agencyUserId`), so every read and write is scoped by the session and an
 *   `itemId` from another agency simply matches nothing.
 * - **`position` is explicit**, because a portfolio is ordered by the agency, not by creation time.
 * - The entries are public (M7 §4); there is no per-item visibility flag to get wrong.
 */

export const portfolio_limits = {
    /** Items per agency (M7 §4: 0..12). */
    items: 12,
    /** Files per item: a portfolio card shows a few, not an album. */
    files: 6,
} as const;

export interface PortfolioMediaRef {
    readonly mediaId: Types.ObjectId;
    /** Optional caption shown under the image; free text, so the contact filter applies. */
    readonly caption?: string;
}

export interface AgencyPortfolioItemDoc {
    readonly _id: Types.ObjectId;
    readonly agencyUserId: Types.ObjectId;
    position: number;
    title: string;
    summary?: string;
    /** What changed for the client — the part a buyer reads twice. */
    outcome?: string;
    domainKeys: string[];
    skillKeys: string[];
    media: PortfolioMediaRef[];
    createdAt: Date;
    updatedAt: Date;
}

const mediaRefSchema = new Schema<PortfolioMediaRef>(
    {
        mediaId: { type: Schema.Types.ObjectId, required: true },
        caption: { type: String, trim: true, maxlength: 160 },
    },
    { _id: false },
);

const portfolioItemSchema = new Schema<AgencyPortfolioItemDoc>(
    {
        agencyUserId: { type: Schema.Types.ObjectId, required: true, index: true },
        position: { type: Number, required: true, min: 0, max: portfolio_limits.items },
        title: { type: String, required: true, trim: true, maxlength: 120 },
        summary: { type: String, trim: true, maxlength: 600 },
        outcome: { type: String, trim: true, maxlength: 300 },
        domainKeys: { type: [String], default: [] },
        skillKeys: { type: [String], default: [] },
        media: { type: [mediaRefSchema], default: [] },
    },
    { timestamps: true, versionKey: false },
);

// The list query: this agency's entries in display order.
portfolioItemSchema.index({ agencyUserId: 1, position: 1, createdAt: 1 });

export const AgencyPortfolioItemModel = model<AgencyPortfolioItemDoc>(
    "AgencyPortfolioItem",
    portfolioItemSchema,
    "agency_portfolio_items",
);
