import type { ClientSession, Types } from "mongoose";
import {
    ReviewModel,
    type ReviewDoc,
    type ReviewStatus,
    type ReviewType,
} from "@modules/review/models/review.model.js";

/**
 * Persistence for the Review Queue.
 *
 * Three rules live here rather than in the service:
 * 1. **Cursor paging** always orders by `createdAt` with the `_id` tie-breaker, so a page can never
 *    repeat or skip a row (RQ-14 + N-DATA-02, approved 2026-12-14). Offset paging is not offered.
 * 2. **Every mutation is a compare-and-set on `version`**, so two analysts cannot both win a stale
 *    write, and the duplicate work happens in the database, not in application code.
 * 3. **Writes take the caller's transaction session** so the audit event commits with the change
 *    (AUDIT-09) or aborts with it.
 */

export interface ReviewFilters {
    readonly status: ReviewStatus;
    readonly ownerId?: Types.ObjectId;
    readonly type?: ReviewType;
    /** Bounded search over reference / project / client / company only (RQ-15). */
    readonly search?: string;
}

export interface ReviewCursor {
    readonly createdAt: Date;
    readonly id: Types.ObjectId;
}

const escapeForRegex = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** True only for a duplicate-key error on the named index, so nothing else is retried away. */
const isDuplicateKeyOn = (error: unknown, field: string): boolean => {
    if (typeof error !== "object" || error === null) return false;
    const candidate = error as { code?: unknown; keyPattern?: Record<string, unknown> };
    return candidate.code === 11000 && Boolean(candidate.keyPattern?.[field]);
};

/** Search condition over the approved fields. The brief and the note are never searched. */
export const reviewSearchCondition = (query: string): Record<string, unknown> =>
    reviewPatternCondition(new RegExp(escapeForRegex(query), "i"));

/** The same condition for a pattern that was already escaped (global search builds its own). */
export const reviewPatternCondition = (pattern: RegExp): Record<string, unknown> => {
    return {
        $or: [
            { reference: pattern },
            { "projectSnapshot.title": pattern },
            { "clientSnapshot.name": pattern },
            { "clientSnapshot.company": pattern },
        ],
    };
};

export class ReviewRepository {
    public findById(id: Types.ObjectId, session?: ClientSession): Promise<ReviewDoc | null> {
        return ReviewModel.findById(id)
            .session(session ?? null)
            .exec();
    }

    /**
     * One cursor page of the queue. `asc` is the approved default (oldest waiting first). The seek
     * condition reuses the sort field and direction, so the tie-breaker cannot drift from the order.
     */
    public async listPage(
        filters: ReviewFilters,
        options: {
            readonly limit: number;
            readonly order: "asc" | "desc";
            readonly after?: ReviewCursor;
        },
    ): Promise<{ readonly items: readonly ReviewDoc[]; readonly hasNext: boolean }> {
        const order = options.order === "asc" ? 1 : -1;
        const conditions: Record<string, unknown>[] = [{ status: filters.status }];

        if (filters.ownerId) conditions.push({ ownerId: filters.ownerId });
        if (filters.type) conditions.push({ type: filters.type });
        if (filters.search) conditions.push(reviewSearchCondition(filters.search));

        if (options.after) {
            const operator = options.order === "asc" ? "$gt" : "$lt";
            const { createdAt, id } = options.after;
            conditions.push({
                $or: [
                    { createdAt: { [operator]: createdAt } },
                    { createdAt, _id: { [operator]: id } },
                ],
            });
        }

        // One extra row: its presence is `hasNext`, so no second count query is needed.
        const rows = await ReviewModel.find({ $and: conditions })
            .sort({ createdAt: order, _id: order })
            .limit(options.limit + 1)
            .exec();

        return { items: rows.slice(0, options.limit), hasNext: rows.length > options.limit };
    }

    /** Tab counters: one grouped aggregation for the open queue plus a real "mine" count (RQ-16). */
    public async counts(staffId: Types.ObjectId): Promise<{
        readonly open: number;
        readonly mine: number;
        readonly byType: Readonly<Record<string, number>>;
    }> {
        const [grouped, mine] = await Promise.all([
            ReviewModel.aggregate<{ _id: { status: string; type: string }; count: number }>([
                { $group: { _id: { status: "$status", type: "$type" }, count: { $sum: 1 } } },
            ]).exec(),
            ReviewModel.countDocuments({ status: "open", ownerId: staffId }).exec(),
        ]);

        let open = 0;
        const byType: Record<string, number> = {};
        for (const row of grouped) {
            if (row._id.status !== "open") continue;
            open += row.count;
            byType[row._id.type] = (byType[row._id.type] ?? 0) + row.count;
        }
        return { open, mine, byType };
    }

    /**
     * Compare-and-set save. `null` means the version moved or the record is gone; the caller
     * re-reads to tell those apart.
     */
    public updateIfVersion(
        id: Types.ObjectId,
        version: number,
        update: Record<string, unknown>,
        session: ClientSession,
    ): Promise<ReviewDoc | null> {
        return ReviewModel.findOneAndUpdate(
            { _id: id, version },
            { $set: { ...update, updatedAt: new Date() }, $inc: { version: 1 } },
            { returnDocument: "after", session },
        ).exec();
    }

    /** Approve/return: additionally require `status: "open"`, because both outcomes are terminal. */
    public closeIfOpen(
        id: Types.ObjectId,
        version: number,
        update: Record<string, unknown>,
        session: ClientSession,
    ): Promise<ReviewDoc | null> {
        return ReviewModel.findOneAndUpdate(
            { _id: id, version, status: "open" },
            { $set: { ...update, updatedAt: new Date() }, $inc: { version: 1 } },
            { returnDocument: "after", session },
        ).exec();
    }

    /** Insert helper used by the staff draft command and by tests/seeds. */
    public create(doc: Partial<ReviewDoc>, session?: ClientSession): Promise<ReviewDoc> {
        return ReviewModel.create([doc], { session }).then(([created]) => {
            if (!created) throw new Error("review create() returned no document");
            return created;
        });
    }

    /**
     * Inserts a draft, retrying on a reference collision only.
     *
     * The human reference is `R-<n>`; the unique index is the real guarantee, and a bounded retry
     * turns the (rare) collision into a new number instead of a 500. Any other duplicate-key error is
     * rethrown untouched, so a real bug is never retried away.
     */
    public async createWithReference(
        doc: Omit<Partial<ReviewDoc>, "reference">,
        nextReference: () => string,
        session: ClientSession,
    ): Promise<ReviewDoc> {
        for (let attempt = 0; attempt < 5; attempt += 1) {
            try {
                return await this.create({ ...doc, reference: nextReference() }, session);
            } catch (error) {
                const duplicate = isDuplicateKeyOn(error, "reference");
                if (!duplicate) throw error;
            }
        }
        throw new Error("Could not allocate a unique review reference.");
    }
}

export const reviewRepository = new ReviewRepository();
