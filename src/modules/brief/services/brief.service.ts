import { Types, type ClientSession } from "mongoose";
import { auditService, type AuditService } from "@shared/audit/audit.service.js";
import { withTransaction } from "@shared/database/transaction.js";
import {
    BadRequestError,
    ConflictError,
    InvalidIdError,
    NotFoundError,
    PreconditionFailedError,
    ValidationError,
} from "@shared/errors/app.error.js";
import { cursorMeta, decodeCursor, encodeCursor, seekCondition } from "@shared/http/pagination.js";
import {
    brief_draft_retention_days,
    brief_max_open_drafts,
    brief_purge_batch_size,
    type BriefLanguage,
} from "@modules/brief/brief.constants.js";
import { BriefModel, type BriefDoc } from "@modules/brief/models/brief.model.js";
import { BriefScopeModel } from "@modules/scope/models/brief-scope.model.js";
import { ScopePackModel } from "@modules/scope/models/scope-pack.model.js";
import { EstimateSnapshotModel } from "@modules/estimate/models/estimate-snapshot.model.js";
import type {
    BriefListQuery,
    CreateBriefInput,
    UpdateBriefInput,
} from "@modules/brief/brief.schemas.js";

/**
 * Brief intake (M9-T06): the customer's own brief, from first keystroke to a submitted record.
 *
 * Two behaviours are the whole point of the module:
 *
 * - **A draft expires; a submitted brief does not.** DS-11 deletes abandoned drafts after 12 months, so a draft
 *   carries `purgeAfter` and a submitted brief clears it. The sweep itself lives in `purgeAbandoned()` and runs
 *   from the retention job (M16 owns scheduling).
 * - **Erasure anonymises, it does not delete.** DS-11 keeps the brief because it is the basis of what was agreed
 *   with an agency, and removes the person: `eraseStep()` cuts the owner link and records `anonymisedAt`.
 *
 * The customer sees only their own rows: every read and write is scoped by `userId`, so an id from another
 * account is a 404 rather than a 403 (there is nothing to confirm exists).
 */

const wordsIn = (text: string): number => text.split(/\s+/).filter(Boolean).length;

/** Bangla script anywhere in the text means the brief is Bangla; the client does not have to declare it. */
export const detectLanguage = (text: string): BriefLanguage =>
    /[\u0980-\u09FF]/.test(text) ? "bn" : "en";

const toView = (doc: BriefDoc) => ({
    id: doc._id.toString(),
    text: doc.text,
    language: doc.language,
    status: doc.status,
    wordCount: doc.wordCount,
    charCount: doc.charCount,
    version: doc.version,
    submittedAt: doc.submittedAt ? doc.submittedAt.toISOString() : null,
    purgeAfter: doc.purgeAfter ? doc.purgeAfter.toISOString() : null,
    createdAt: doc.createdAt.toISOString(),
    updatedAt: doc.updatedAt.toISOString(),
});

export class BriefService {
    constructor(private readonly audit: AuditService = auditService) {}

    public async create(userId: string, input: CreateBriefInput) {
        const openDrafts = await BriefModel.countDocuments({
            userId: new Types.ObjectId(userId),
            status: "draft",
        }).exec();
        if (openDrafts >= brief_max_open_drafts) {
            throw new ValidationError([
                {
                    field: "text",
                    message: `You already have ${brief_max_open_drafts} drafts. Submit or delete one first.`,
                },
            ]);
        }

        const now = new Date();
        const created = await BriefModel.create({
            userId: new Types.ObjectId(userId),
            text: input.text,
            language: input.language ?? detectLanguage(input.text),
            status: "draft",
            wordCount: wordsIn(input.text),
            charCount: input.text.length,
            version: 1,
            purgeAfter: new Date(now.getTime() + brief_draft_retention_days * 86_400_000),
            submittedAt: null,
            anonymisedAt: null,
            createdAt: now,
            updatedAt: now,
        });

        await this.audit.record({
            event: "brief.created",
            actorId: userId,
            targetType: "user",
            targetId: userId,
            metadata: { briefId: created._id.toString(), language: created.language },
        });
        return toView(created);
    }

    public async list(userId: string, query: BriefListQuery = { limit: 20 }) {
        const owner = new Types.ObjectId(userId);
        const filter: Record<string, unknown> = { userId: owner };
        if (query.cursor) {
            const after = decodeCursor(query.cursor, ["createdAt", "id"] as const);
            const createdAt = new Date(String(after.createdAt));
            if (Number.isNaN(createdAt.getTime()) || !Types.ObjectId.isValid(String(after.id))) {
                throw new BadRequestError("Invalid cursor");
            }
            Object.assign(
                filter,
                seekCondition({
                    field: "createdAt",
                    direction: "desc",
                    value: createdAt,
                    id: new Types.ObjectId(String(after.id)),
                }),
            );
        }
        const rows = await BriefModel.find(filter)
            .sort({ createdAt: -1, _id: -1 })
            .limit(query.limit + 1)
            .lean()
            .exec();
        const page = rows.slice(0, query.limit);
        const last = page.at(-1);
        return {
            briefs: page.map(toView),
            meta: cursorMeta(query, {
                items: page,
                hasNext: rows.length > query.limit,
                cursor: last
                    ? encodeCursor({
                          createdAt: last.createdAt.toISOString(),
                          id: last._id.toString(),
                      })
                    : null,
            }),
        };
    }

    public async get(userId: string, briefId: string) {
        const doc = await BriefModel.findOne({
            _id: briefIdOf(briefId),
            userId: new Types.ObjectId(userId),
        }).exec();
        if (!doc) throw new NotFoundError("That brief was not found.");
        return toView(doc);
    }

    /** Only a draft can be edited, and only at the version the editor read. */
    public async update(userId: string, briefId: string, input: UpdateBriefInput) {
        const id = briefIdOf(briefId);
        const current = await BriefModel.findOne({
            _id: id,
            userId: new Types.ObjectId(userId),
        }).exec();
        if (!current) throw new NotFoundError("That brief was not found.");
        if (current.status !== "draft") {
            throw new PreconditionFailedError(
                "A submitted brief cannot be edited. Start a new brief instead.",
            );
        }

        const updated = await BriefModel.findOneAndUpdate(
            { _id: id, userId: current.userId, version: input.version, status: "draft" },
            {
                $set: {
                    text: input.text,
                    language: detectLanguage(input.text),
                    wordCount: wordsIn(input.text),
                    charCount: input.text.length,
                    updatedAt: new Date(),
                },
                $inc: { version: 1 },
            },
            { returnDocument: "after" },
        ).exec();
        if (!updated) {
            throw new ConflictError(
                "Someone else changed this brief. Reload to get the latest version.",
            );
        }

        await this.audit.record({
            event: "brief.updated",
            actorId: userId,
            targetType: "user",
            targetId: userId,
            metadata: { briefId: id.toString(), version: updated.version },
        });
        return toView(updated);
    }

    /** Submitting clears the draft purge date: a submitted brief is kept until the account is erased. */
    public async submit(userId: string, briefId: string, version: number) {
        const id = briefIdOf(briefId);
        const current = await BriefModel.findOne({
            _id: id,
            userId: new Types.ObjectId(userId),
        }).exec();
        if (!current) throw new NotFoundError("That brief was not found.");
        if (current.status === "submitted") {
            throw new ConflictError("That brief has already been submitted.");
        }

        const now = new Date();
        const updated = await BriefModel.findOneAndUpdate(
            { _id: id, userId: current.userId, version, status: "draft" },
            {
                $set: { status: "submitted", submittedAt: now, purgeAfter: null, updatedAt: now },
                $inc: { version: 1 },
            },
            { returnDocument: "after" },
        ).exec();
        if (!updated) {
            throw new ConflictError(
                "Someone else changed this brief. Reload to get the latest version.",
            );
        }

        await this.audit.record({
            event: "brief.submitted",
            actorId: userId,
            targetType: "user",
            targetId: userId,
            metadata: { briefId: id.toString(), version: updated.version },
        });
        return toView(updated);
    }

    /** A customer may delete their own draft. A submitted brief is a record, not a draft. */
    public async remove(userId: string, briefId: string): Promise<{ id: string }> {
        const id = briefIdOf(briefId);
        const deleted = await BriefModel.findOneAndDelete({
            _id: id,
            userId: new Types.ObjectId(userId),
            status: "draft",
        }).exec();
        if (!deleted) {
            const exists = await BriefModel.exists({
                _id: id,
                userId: new Types.ObjectId(userId),
            });
            if (!exists) throw new NotFoundError("That brief was not found.");
            throw new PreconditionFailedError(
                "A submitted brief cannot be deleted. Erase your account to anonymise it.",
            );
        }

        // DS-11: the scope and its confirmed pack versions belong to the brief, so deleting the draft deletes
        // them too. (A submitted brief is never deleted — erasure anonymises it and keeps the record.)
        await BriefScopeModel.deleteOne({ briefId: deleted._id }).exec();
        await ScopePackModel.deleteMany({ briefId: deleted._id }).exec();
        await EstimateSnapshotModel.deleteMany({ briefId: deleted._id }).exec();

        await this.audit.record({
            event: "brief.deleted",
            actorId: userId,
            targetType: "user",
            targetId: userId,
            metadata: { briefId: id.toString() },
        });
        return { id: id.toString() };
    }

    /**
     * The module's erasure step (DS-11). It keeps the brief text and removes the person: the owner link is cut and
     * `anonymisedAt` records when. It runs inside the account-erasure transaction, so a failure rolls the whole
     * erase back instead of leaving a half-anonymised account.
     */
    public async eraseStep(
        userId: string,
        now: Date,
        options: { session?: ClientSession } = {},
    ): Promise<number> {
        const result = await BriefModel.updateMany(
            { userId: new Types.ObjectId(userId) },
            {
                $set: { userId: null, anonymisedAt: now, updatedAt: now },
                // A draft has no value to anyone once its author is gone, so its purge date comes forward.
                $min: { purgeAfter: now },
            },
            options.session ? { session: options.session } : {},
        ).exec();
        return result.modifiedCount;
    }

    /**
     * DS-11's 12-month rule: delete abandoned drafts whose purge date has passed. Submitted briefs never match —
     * their `purgeAfter` is null — so this sweep cannot remove the record of agreed work.
     *
     * Runs in bounded batches, each inside one transaction with its scope row, Scope Packs and estimate
     * snapshots, so a large backlog cannot load every id at once or leave orphaned dependants behind. Stops
     * cleanly between batches when the job's abort signal fires; the next tick resumes from the remaining rows.
     */
    public async purgeAbandoned(
        now = new Date(),
        options: { readonly signal?: AbortSignal; readonly batchSize?: number } = {},
    ): Promise<number> {
        const batchSize = Math.max(1, Math.floor(options.batchSize ?? brief_purge_batch_size));
        let purged = 0;
        while (!options.signal?.aborted) {
            const result = await withTransaction(async (session) => {
                const doomed = await BriefModel.find({
                    status: "draft",
                    purgeAfter: { $lte: now },
                })
                    .sort({ _id: 1 })
                    .limit(batchSize)
                    .select({ _id: 1 })
                    .session(session)
                    .lean()
                    .exec();
                if (doomed.length === 0) return { purged: 0, done: true };

                const ids = doomed.map((row) => row._id);
                // The scope row and its pack versions are part of the draft; an orphan scope would be a scope
                // nobody can open. Dependants are removed with the brief in the same transaction.
                await BriefScopeModel.deleteMany({ briefId: { $in: ids } })
                    .session(session)
                    .exec();
                await ScopePackModel.deleteMany({ briefId: { $in: ids } })
                    .session(session)
                    .exec();
                await EstimateSnapshotModel.deleteMany({ briefId: { $in: ids } })
                    .session(session)
                    .exec();
                const deleted = await BriefModel.deleteMany({
                    _id: { $in: ids },
                    status: "draft",
                })
                    .session(session)
                    .exec();
                return {
                    purged: deleted.deletedCount ?? 0,
                    done: doomed.length < batchSize,
                };
            });
            purged += result.purged;
            if (result.done || result.purged === 0) break;
        }
        return purged;
    }
}

const briefIdOf = (briefId: string): Types.ObjectId => {
    if (!Types.ObjectId.isValid(briefId)) throw new InvalidIdError("That brief id is not valid.");
    return new Types.ObjectId(briefId);
};

export const briefService = new BriefService();
