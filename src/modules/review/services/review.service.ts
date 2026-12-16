import { Types, type ClientSession } from "mongoose";
import {
    ForbiddenError,
    InvalidIdError,
    NotFoundError,
    PreconditionFailedError,
    ValidationError,
    VersionConflictError,
} from "@shared/errors/app.error.js";
import { auditService, type AuditService } from "@shared/audit/audit.service.js";
import {
    staffNotificationProducer,
    type StaffNotificationProducer,
} from "@modules/notifications/staff-notification.producer.js";
import { withTransaction } from "@shared/database/transaction.js";
import { cursorMeta, decodeCursor, encodeCursor } from "@shared/http/pagination.js";
import { hasPermission } from "@modules/staff-auth/constants/staff-auth.constants.js";
import type { AuthenticatedStaff } from "@modules/staff-auth/types/staff-auth.types.js";
import { StaffModel } from "@modules/staff-auth/models/staff.model.js";
import {
    review_item_hour_cap,
    review_total_hour_cap,
    type ApproveReviewInput,
    type CreateReviewInput,
    type ReturnReviewInput,
    type ReviewActionReceipt,
    type ReviewDetailResponse,
    type ReviewListQuery,
    type ReviewListResponse,
    type SaveReviewInput,
} from "@modules/review/review.schemas.js";
import {
    ReviewModel,
    type ReviewDoc,
    type ReviewHours,
    type ReviewScopeItem,
    type ReviewStatus,
} from "@modules/review/models/review.model.js";
import {
    reviewRepository,
    type ReviewRepository,
} from "@modules/review/repositories/review.repository.js";

/**
 * Review Queue service (M5). Every rule below is an approved decision, cited inline:
 *
 * - RQ-01/02: three statuses, both outcomes terminal, no reopen.
 * - RQ-03 + X-RBAC-02(a): assignment never grants access. Any analyst holding `review` may assign
 *   themselves or unassign; moving the owner to a **different** person needs `approve`.
 * - RQ-04: the brief is immutable; only scope, questions, note and owner are editable, and only
 *   while the review is `open`.
 * - RQ-05 + RQ-19: integer hours with `O ≤ M ≤ P`, at most 200 per item and 2000 per review;
 *   a custom item may keep `M = 0` while drafting but blocks approval.
 * - RQ-06: the estimate is server-owned and never recomputed here.
 * - RQ-07: returning always carries a note.
 * - RQ-08: every mutation presents the current `version`; a stale one is `VERSION_CONFLICT`.
 * - RQ-10: approval preconditions are checked explicitly (below) and fail with `PRECONDITION_FAILED`.
 * - RQ-20: unanswered questions are a **warning**, never a precondition.
 * - RQ-13: `slaDueAt` is nullable and no policy is applied.
 * - RQ-18: four audit events, written in the same transaction as the change (AUDIT-09).
 */

const toObjectId = (value: string, field: string): Types.ObjectId => {
    if (!Types.ObjectId.isValid(value)) throw new InvalidIdError(`${field} is not a valid id`);
    return new Types.ObjectId(value);
};

/** RQ-08: a stale version returns the current one, so the drawer can refresh without guessing. */
const versionConflict = (current?: number): VersionConflictError =>
    new VersionConflictError(
        current === undefined
            ? "Version conflict"
            : `Version conflict: current version is ${current}`,
    );

/** Input rule violation, reported against the field the editor must fix. */
const invalid = (field: string, message: string): ValidationError =>
    new ValidationError([{ field, message }], message);

const idsOf = (docs: readonly ReviewDoc[]): Types.ObjectId[] => {
    const ids = new Set<string>();
    for (const doc of docs) {
        if (doc.ownerId) ids.add(doc.ownerId.toString());
        if (doc.closedBy) ids.add(doc.closedBy.toString());
    }
    return [...ids].map((id) => new Types.ObjectId(id));
};

const iso = (date: Date | undefined | null): string | null => (date ? date.toISOString() : null);

export class ReviewService {
    constructor(
        private readonly repository: ReviewRepository = reviewRepository,
        private readonly audit: AuditService = auditService,
        private readonly notices: StaffNotificationProducer = staffNotificationProducer,
    ) {}

    /** Queue page. `assignee=me` is resolved from the session, never from client input (RQ-16). */
    public async list(
        staff: AuthenticatedStaff,
        query: ReviewListQuery,
    ): Promise<ReviewListResponse> {
        const after = query.cursor
            ? decodeCursor(query.cursor, ["createdAt", "id"] as const)
            : undefined;

        const { items, hasNext } = await this.repository.listPage(
            {
                status: query.status,
                ...(query.assignee === "me" && { ownerId: toObjectId(staff.id, "viewer") }),
                ...(query.type && { type: query.type }),
                ...(query.q && { search: query.q }),
            },
            {
                limit: query.limit,
                order: query.order,
                ...(after && {
                    after: {
                        createdAt: new Date(after.createdAt),
                        id: toObjectId(String(after.id), "cursor"),
                    },
                }),
            },
        );

        const people = await this.people(idsOf(items));
        const last = items.at(-1);

        return {
            viewer: { id: staff.id, name: staff.name ?? null, role: staff.role },
            items: items.map((doc) => this.toSummary(doc, people)),
            meta: cursorMeta(query, {
                items,
                hasNext,
                cursor: last
                    ? encodeCursor({
                          createdAt: last.createdAt.toISOString(),
                          id: last._id.toString(),
                      })
                    : null,
            }),
        };
    }

    /** Tab counters. `mine` is the caller's own queue, so one staff member never sees another's count. */
    public async summary(staff: AuthenticatedStaff) {
        const counts = await this.repository.counts(toObjectId(staff.id, "viewer"));
        return {
            viewer: { id: staff.id, name: staff.name ?? null, role: staff.role },
            counts: {
                open: counts.open,
                mine: counts.mine,
                medium: counts.byType.medium ?? 0,
                custom: counts.byType.custom ?? 0,
                scope: counts.byType.scope ?? 0,
            },
        };
    }

    /**
     * Assignable staff and scope-editor options.
     *
     * Only roles that hold `review` may own a review (SA-16 matrix), and the Feature Library is
     * empty until M9 — reported as `featuresAvailable: false` instead of inventing keys.
     */
    public async options() {
        const docs = await StaffModel.find({ status: "active" }).select("name email role").exec();
        const staff = docs
            .filter((doc) => hasPermission(doc.role, "review"))
            .map((doc) => ({
                id: doc._id.toString(),
                name: doc.name?.trim() ? doc.name : doc.email,
            }))
            .sort((a, b) => a.name.localeCompare(b.name));

        return { staff, features: [], featuresAvailable: false };
    }

    /**
     * Create a draft (N-PLAN-02). Staff-only and internal: the only creator until M9 produces review
     * requests from the estimation service. The reference is server-generated and the estimate is
     * stored as given — this method never calculates a price (RQ-06).
     */
    public async createDraft(
        staff: AuthenticatedStaff,
        input: CreateReviewInput,
        session?: ClientSession,
    ): Promise<ReviewDetailResponse> {
        const items = this.validateItems(input.items);
        const ownerId =
            input.ownerId === undefined || input.ownerId === null
                ? undefined
                : toInputOwner(input.ownerId);

        // X-RBAC-02(a): assigning to someone else at creation needs the same authority as later.
        if (
            ownerId !== undefined &&
            ownerId !== staff.id &&
            !hasPermission(staff.role, "approve")
        ) {
            throw new ForbiddenError(
                "Creating a review for another analyst requires the approve permission.",
            );
        }

        const run = async (txn: ClientSession) => {
            const doc = await this.repository.createWithReference(
                {
                    status: "open",
                    version: 1,
                    type: input.type,
                    confidence: input.confidence,
                    language: input.language,
                    brief: input.brief,
                    ...(input.clientRef && {
                        clientRef: new Types.ObjectId(input.clientRef),
                    }),
                    ...(input.projectRef && {
                        projectRef: new Types.ObjectId(input.projectRef),
                    }),
                    clientSnapshot: {
                        ...(input.client.name !== undefined && { name: input.client.name }),
                        ...(input.client.company !== undefined && {
                            company: input.client.company,
                        }),
                    },
                    projectSnapshot: { title: input.project.title },
                    items,
                    openQuestions: [...input.openQuestions],
                    answeredQuestions: [...input.answeredQuestions],
                    note: input.note,
                    estimate: {
                        buildHours: input.estimate.buildHours,
                        lowMinor: input.estimate.lowMinor,
                        highMinor: input.estimate.highMinor,
                        currency: input.estimate.currency,
                    },
                    ...(input.slaDueAt && { slaDueAt: new Date(input.slaDueAt) }),
                    ...(ownerId && { ownerId: new Types.ObjectId(ownerId) }),
                    createdBy: new Types.ObjectId(staff.id),
                },
                nextReviewReference,
                txn,
            );

            await this.audit.record(
                {
                    event: "review.created",
                    actorId: staff.id,
                    targetType: "review",
                    targetId: doc._id,
                    targetSnapshot: { reference: doc.reference, title: doc.projectSnapshot.title },
                    metadata: { type: doc.type, version: doc.version, status: doc.status },
                },
                { session: txn },
            );
            if (doc.ownerId) {
                await this.notices.reviewAssigned(
                    {
                        reviewId: doc._id.toString(),
                        reference: doc.reference,
                        version: doc.version,
                        assigneeId: doc.ownerId.toString(),
                        actorId: staff.id,
                    },
                    txn,
                );
            }

            return doc;
        };

        const created = session ? await run(session) : await withTransaction(run);
        const people = await this.people(idsOf([created]));
        return this.toDetail(created, people);
    }

    public async detail(id: string): Promise<ReviewDetailResponse> {
        const doc = await this.repository.findById(toObjectId(id, "reviewId"));
        if (!doc) throw new NotFoundError("That review no longer exists.");
        const people = await this.people(idsOf([doc]));
        return this.toDetail(doc, people);
    }

    /**
     * Save draft (RQ-04). Only `open` reviews are editable; the brief is not an editable field at
     * all, so a client cannot change the commercial basis of an approved review.
     */
    public async saveDraft(
        staff: AuthenticatedStaff,
        id: string,
        input: SaveReviewInput,
    ): Promise<ReviewActionReceipt> {
        const reviewId = toObjectId(id, "reviewId");
        const current = await this.repository.findById(reviewId);
        if (!current) throw new NotFoundError("That review no longer exists.");
        if (current.status !== "open") {
            throw new PreconditionFailedError(
                `A ${current.status} review can no longer be edited.`,
            );
        }
        if (input.version !== current.version) {
            throw versionConflict(current.version);
        }

        const changes: Record<string, unknown> = {};
        const changedFields: string[] = [];

        if (input.items) {
            const items = this.validateItems(input.items);
            changes.items = items;
            changedFields.push("items");

            // N-EST-01 (option c): the estimate is never recomputed here, so any edit to the hours
            // that produced it is recorded as a stale price. Reverting the numbers does not clear
            // the flag — only a fresh estimate can, which is why this is a one-way edge.
            if (!current.estimateStale && hoursBasisChanged(current.items, items)) {
                changes.estimateStale = true;
                changedFields.push("estimateStale");
            }
        }
        if (input.openQuestions) {
            changes.openQuestions = [...input.openQuestions];
            changedFields.push("openQuestions");
        }
        if (input.answeredQuestions) {
            changes.answeredQuestions = [...input.answeredQuestions];
            changedFields.push("answeredQuestions");
        }
        if (input.note !== undefined) {
            changes.note = input.note;
            changedFields.push("note");
        }

        // RQ-03 + X-RBAC-02(a): self-assignment and unassignment need `review`; moving the review
        // to someone else needs `approve`, because it takes work away from another analyst.
        let ownerChanged = false;
        if (input.ownerId !== undefined) {
            const nextOwner = input.ownerId === null ? undefined : toInputOwner(input.ownerId);
            const sameOwner = (current.ownerId?.toString() ?? null) === (nextOwner ?? null);
            if (!sameOwner) {
                const toSelf = nextOwner !== undefined && nextOwner === staff.id;
                if (!toSelf && nextOwner !== undefined && !hasPermission(staff.role, "approve")) {
                    // An authorization boundary, not a data problem: 403, not 412.
                    throw new ForbiddenError(
                        "Assigning a review to another analyst requires the approve permission.",
                    );
                }
                changes.ownerId = nextOwner ? new Types.ObjectId(nextOwner) : undefined;
                changedFields.push("ownerId");
                ownerChanged = true;
            }
        }

        if (changedFields.length === 0) {
            // Nothing to do is a valid, cheap no-op: return the current state, claim no version bump.
            return { id, status: current.status, version: current.version };
        }

        const updated = await withTransaction(async (session: ClientSession) => {
            const doc = await this.repository.updateIfVersion(
                reviewId,
                input.version,
                changes,
                session,
            );
            if (!doc) throw versionConflict();

            await this.audit.record(
                {
                    event: "review.scope.updated",
                    actorId: staff.id,
                    targetType: "review",
                    targetId: doc._id,
                    targetSnapshot: { reference: doc.reference, title: doc.projectSnapshot.title },
                    metadata: {
                        changedFields,
                        version: doc.version,
                        status: doc.status,
                    },
                },
                { session },
            );

            if (ownerChanged) {
                await this.audit.record(
                    {
                        event: "review.assigned",
                        actorId: staff.id,
                        targetType: "review",
                        targetId: doc._id,
                        targetSnapshot: {
                            reference: doc.reference,
                            title: doc.projectSnapshot.title,
                        },
                        metadata: {
                            fromOwnerId: current.ownerId?.toString() ?? "unassigned",
                            toOwnerId: doc.ownerId?.toString() ?? "unassigned",
                            version: doc.version,
                        },
                    },
                    { session },
                );
                // N-NOT-02: the new owner hears about it in the same transaction as the change.
                if (doc.ownerId) {
                    await this.notices.reviewAssigned(
                        {
                            reviewId: doc._id.toString(),
                            reference: doc.reference,
                            version: doc.version,
                            assigneeId: doc.ownerId.toString(),
                            actorId: staff.id,
                        },
                        session,
                    );
                }
            }

            return doc;
        });

        return { id: updated._id.toString(), status: updated.status, version: updated.version };
    }

    /**
     * Approve (RQ-02, RQ-10). Preconditions are checked explicitly and in a fixed order, so the
     * client gets one deterministic error instead of a guess:
     * open → version → estimate present → hour rules → custom items have a most-likely value.
     */
    public async approve(
        staff: AuthenticatedStaff,
        id: string,
        input: ApproveReviewInput,
        session?: ClientSession,
    ): Promise<ReviewActionReceipt> {
        return this.close(staff, id, input.version, "approved", undefined, session);
    }

    /** Return to client (RQ-07): same preconditions plus a required note. */
    public async returnToClient(
        staff: AuthenticatedStaff,
        id: string,
        input: ReturnReviewInput,
        session?: ClientSession,
    ): Promise<ReviewActionReceipt> {
        if (!input.note.trim()) throw invalid("note", "A return note is required.");
        return this.close(staff, id, input.version, "returned", input.note.trim(), session);
    }

    private async close(
        staff: AuthenticatedStaff,
        id: string,
        version: number,
        status: Extract<ReviewStatus, "approved" | "returned">,
        returnNote?: string,
        outerSession?: ClientSession,
    ): Promise<ReviewActionReceipt> {
        const reviewId = toObjectId(id, "reviewId");
        const current = await this.repository.findById(reviewId);
        if (!current) throw new NotFoundError("That review no longer exists.");

        // RQ-10 preconditions apply to *approval*. Returning exists precisely so an incomplete
        // review can go back to the client, so it only requires an open review at the current version.
        if (current.status !== "open") {
            throw new PreconditionFailedError(
                `A ${current.status} review cannot be decided again.`,
            );
        }
        if (current.version !== version) throw versionConflict(current.version);
        if (status === "approved") this.assertApprovable(current, version);

        // A command wrapped in `idempotentCommand` already owns the transaction; nesting one is not
        // allowed, so reuse the caller's session instead of opening a second.
        const run = async (session: ClientSession) => {
            const doc = await this.repository.closeIfOpen(
                reviewId,
                version,
                {
                    status,
                    closedAt: new Date(),
                    closedBy: new Types.ObjectId(staff.id),
                    ...(returnNote !== undefined && { returnNote }),
                },
                session,
            );
            if (!doc) throw versionConflict();

            await this.audit.record(
                {
                    event: status === "approved" ? "review.approved" : "review.returned",
                    actorId: staff.id,
                    targetType: "review",
                    targetId: doc._id,
                    targetSnapshot: { reference: doc.reference, title: doc.projectSnapshot.title },
                    metadata: {
                        fromStatus: current.status,
                        toStatus: doc.status,
                        version: doc.version,
                        // Only on approval: this is the record that a price older than its hours was
                        // deliberately released (N-EST-01), and it must survive without the document.
                        ...(status === "approved" && {
                            estimateStale: doc.estimateStale === true,
                        }),
                    },
                },
                { session },
            );
            return doc;
        };

        const updated = outerSession ? await run(outerSession) : await withTransaction(run);
        return { id: updated._id.toString(), status: updated.status, version: updated.version };
    }

    private assertApprovable(doc: ReviewDoc, version: number): void {
        if (doc.status !== "open") {
            throw new PreconditionFailedError(`A ${doc.status} review cannot be decided again.`);
        }
        if (doc.version !== version) throw versionConflict(doc.version);

        // RQ-06 / RQ-10: the estimate is server-owned, so its absence means the record is invalid.
        if (!doc.estimate || doc.estimate.lowMinor > doc.estimate.highMinor) {
            throw new PreconditionFailedError("The estimate snapshot is missing or invalid.");
        }

        const total = this.validateItems(doc.items).reduce(
            (sum, item) => sum + (item.hours?.m ?? 0),
            0,
        );
        if (total > review_total_hour_cap) {
            throw new PreconditionFailedError(
                `The review exceeds the approved ${review_total_hour_cap} hour maximum.`,
            );
        }
        // RQ-05: a custom feature cannot be released with no most-likely value.
        const unresolved = doc.items.filter(
            (item) =>
                item.featureKey === null && item.status !== "excluded" && (item.hours?.m ?? 0) <= 0,
        );
        if (unresolved.length > 0) {
            throw new PreconditionFailedError(
                "A custom feature needs most-likely hours before the review can be approved.",
            );
        }
        // RQ-20 (approved): unanswered questions are a warning, not a precondition. No check here.
    }

    /**
     * Hour rules (RQ-05 + RQ-19): integers, `O ≤ M ≤ P`, per-item and per-review caps, unique item
     * ids. Rejecting here keeps an invalid scope out of the database entirely.
     */
    public validateItems(
        items: readonly ReviewScopeItem[] | readonly SaveItemInput[],
    ): ReviewScopeItem[] {
        const seen = new Set<string>();
        const clean: ReviewScopeItem[] = [];
        let total = 0;

        for (const raw of items) {
            const item: ReviewScopeItem = {
                itemId: raw.itemId,
                featureKey: raw.featureKey,
                name: raw.name,
                status: raw.status,
                ...(raw.note !== undefined && { note: raw.note }),
                ...(raw.hours !== undefined && { hours: raw.hours }),
            };

            if (seen.has(item.itemId)) {
                throw invalid("items", `Duplicate scope item id: ${item.itemId}`);
            }
            seen.add(item.itemId);

            if (item.hours) {
                const { o, m, p } = item.hours;
                for (const value of [o, m, p]) {
                    if (!Number.isInteger(value) || value < 0) {
                        throw invalid("items", "Hours must be whole, non-negative numbers.");
                    }
                    if (value > review_item_hour_cap) {
                        throw invalid(
                            "items",
                            `A scope item cannot exceed the approved ${review_item_hour_cap} hour maximum.`,
                        );
                    }
                }
                if (!(o <= m && m <= p)) {
                    throw invalid("items", "Hours must satisfy optimistic ≤ likely ≤ pessimistic.");
                }
                total += m;
            }

            clean.push(item);
        }

        if (total > review_total_hour_cap) {
            throw invalid(
                "items",
                `The review cannot exceed the approved ${review_total_hour_cap} hour maximum.`,
            );
        }
        return clean;
    }

    private async people(ids: readonly Types.ObjectId[]): Promise<Map<string, string>> {
        if (ids.length === 0) return new Map();
        const docs = await StaffModel.find({ _id: { $in: ids } })
            .select("name email")
            .exec();
        return new Map(
            docs.map((doc) => [doc._id.toString(), doc.name?.trim() ? doc.name : doc.email]),
        );
    }

    private toSummary(doc: ReviewDoc, people: ReadonlyMap<string, string>) {
        return {
            id: doc._id.toString(),
            reference: doc.reference,
            status: doc.status,
            type: doc.type,
            project: doc.projectSnapshot.title,
            client: doc.clientSnapshot.name ?? "",
            company: doc.clientSnapshot.company ?? "",
            confidence: doc.confidence,
            version: doc.version,
            owner: doc.ownerId
                ? { id: doc.ownerId.toString(), name: people.get(doc.ownerId.toString()) ?? "" }
                : null,
            createdAt: doc.createdAt.toISOString(),
            slaDueAt: iso(doc.slaDueAt),
        };
    }

    private toDetail(doc: ReviewDoc, people: ReadonlyMap<string, string>): ReviewDetailResponse {
        return {
            id: doc._id.toString(),
            reference: doc.reference,
            status: doc.status,
            version: doc.version,
            type: doc.type,
            confidence: doc.confidence,
            language: doc.language,
            brief: doc.brief,
            project: doc.projectSnapshot.title,
            client: doc.clientSnapshot.name ?? "",
            company: doc.clientSnapshot.company ?? "",
            owner: doc.ownerId
                ? { id: doc.ownerId.toString(), name: people.get(doc.ownerId.toString()) ?? "" }
                : null,
            createdAt: doc.createdAt.toISOString(),
            updatedAt: doc.updatedAt.toISOString(),
            closedAt: iso(doc.closedAt),
            closedBy: doc.closedBy
                ? { id: doc.closedBy.toString(), name: people.get(doc.closedBy.toString()) ?? "" }
                : null,
            slaDueAt: iso(doc.slaDueAt),
            note: doc.note,
            returnNote: doc.returnNote ?? null,
            items: doc.items.map((item) => ({
                itemId: item.itemId,
                featureKey: item.featureKey,
                name: item.name,
                status: item.status,
                note: item.note ?? null,
                hours: item.hours ? { o: item.hours.o, m: item.hours.m, p: item.hours.p } : null,
            })),
            openQuestions: [...doc.openQuestions],
            answeredQuestions: [...doc.answeredQuestions],
            estimate: {
                buildHours: doc.estimate.buildHours,
                lowMinor: doc.estimate.lowMinor,
                highMinor: doc.estimate.highMinor,
                currency: doc.estimate.currency,
            },
            // N-EST-01: the client shows the stored estimate and the edited hours, with a warning.
            estimateStale: doc.estimateStale === true,
        };
    }
}

type SaveItemInput = SaveReviewInput["items"] extends readonly (infer T)[] | undefined ? T : never;

/**
 * Human-readable review reference (`R-2041`).
 *
 * Server-generated only: the client never supplies it. Uniqueness is enforced by the index and a
 * bounded retry in the repository, so a collision costs a new number, not a failed request.
 */
const nextReviewReference = (): string => {
    const digits = Math.floor(Math.random() * 9000) + 1000; // R-1000 … R-9999
    return `R-${digits}`;
};

/**
 * True when the fields that feed an estimate differ between two scope snapshots.
 *
 * Only what a price depends on counts: which feature, how it is costed and whether it is in scope.
 * Renaming an item or editing its note does not make a price stale.
 */
const hoursBasisChanged = (
    previous: readonly ReviewDoc["items"][number][],
    next: readonly ReviewDoc["items"][number][],
): boolean => {
    const basis = (items: readonly ReviewDoc["items"][number][]): string =>
        JSON.stringify(
            [...items]
                .map((item) => ({
                    key: item.featureKey ?? null,
                    status: item.status,
                    hours: item.hours
                        ? { o: item.hours.o, m: item.hours.m, p: item.hours.p }
                        : null,
                }))
                .sort((left, right) => String(left.key).localeCompare(String(right.key))),
        );
    return basis(previous) !== basis(next);
};

const toInputOwner = (value: string): string => {
    if (!Types.ObjectId.isValid(value)) throw new InvalidIdError("ownerId is not a valid id");
    return new Types.ObjectId(value).toString();
};

export const reviewService = new ReviewService();

/** Exported for the DB tests: the same rules, without a request. */
export { ReviewModel };
