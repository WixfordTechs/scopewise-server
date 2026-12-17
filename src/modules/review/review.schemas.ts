import { z } from "zod";
import {
    cursor_pagination_schema,
    paginationMetaSchema,
    sort_directions,
} from "@shared/http/pagination.js";
import {
    review_item_statuses,
    review_languages,
    review_statuses,
    review_types,
} from "@modules/review/models/review.model.js";

/**
 * Review Queue contract (M5). Shapes follow the approved conventions, not the
 * superseded 2026-12-13 proposal:
 *
 * - ids are ObjectId strings (N-DATA-01a); `reference` is a separate display field;
 * - money is integer minor units + `BDT` (X-FIN-04), never a float or USD;
 * - errors are `VERSION_CONFLICT` (409) and `PRECONDITION_FAILED` (412) (N-DATA-01d);
 * - list paging is cursor-only with the shared codec (RQ-14, N-DATA-02);
 * - the queue limit defaults to 25 for this endpoint (RQ-14 overrides the shared default).
 */

export const review_list_default_limit = 25;
export const review_list_max_limit = 100;

/** RQ-19 (approved 2026-12-14): per-item 200 h, per-review 2000 h. */
export const review_item_hour_cap = 200;
export const review_total_hour_cap = 2000;
export const review_item_limit = 50;
export const review_question_limit = 40;
export const review_question_length = 500;

const hours = z
    .object({
        o: z.number().int().min(0).max(review_item_hour_cap),
        m: z.number().int().min(0).max(review_item_hour_cap),
        p: z.number().int().min(0).max(review_item_hour_cap),
    })
    .strict();

const item = z
    .object({
        itemId: z.string().trim().min(1).max(64),
        featureKey: z.string().trim().min(1).max(64).nullable(),
        name: z.string().trim().min(1).max(200),
        status: z.enum(review_item_statuses),
        note: z.string().trim().max(1000).optional(),
        hours: hours.optional(),
    })
    .strict();

const money = z.number().int().min(0);

const estimate = z
    .object({
        buildHours: z.number().min(0),
        lowMinor: money,
        highMinor: money,
        currency: z.literal("BDT"),
    })
    .strict();

const person = z.object({ id: z.string(), name: z.string() }).strict();

export const reviewSummarySchema = z.object({
    id: z.string(),
    reference: z.string(),
    status: z.enum(review_statuses),
    type: z.enum(review_types),
    project: z.string(),
    client: z.string(),
    company: z.string(),
    confidence: z.number(),
    version: z.number().int(),
    owner: person.nullable(),
    createdAt: z.iso.datetime(),
    slaDueAt: z.iso.datetime().nullable(),
});

export const reviewDetailSchema = z.object({
    id: z.string(),
    reference: z.string(),
    status: z.enum(review_statuses),
    version: z.number().int(),
    type: z.enum(review_types),
    confidence: z.number(),
    language: z.enum(review_languages),
    brief: z.string(),
    /** The brief behind this review, so the queue can print its Scope Pack and estimate (N-PDF-01, R5-05). */
    briefId: z.string().nullable(),
    project: z.string(),
    client: z.string(),
    company: z.string(),
    owner: person.nullable(),
    createdAt: z.iso.datetime(),
    updatedAt: z.iso.datetime(),
    closedAt: z.iso.datetime().nullable(),
    closedBy: person.nullable(),
    slaDueAt: z.iso.datetime().nullable(),
    note: z.string(),
    returnNote: z.string().nullable(),
    items: z.array(
        z.object({
            itemId: z.string(),
            featureKey: z.string().nullable(),
            name: z.string(),
            status: z.enum(review_item_statuses),
            note: z.string().nullable(),
            hours: z.object({ o: z.number(), m: z.number(), p: z.number() }).strict().nullable(),
        }),
    ),
    openQuestions: z.array(z.string()),
    answeredQuestions: z.array(z.string()),
    estimate,
    /**
     * N-EST-01 (approved 2026-12-15): the stored estimate predates the current hours.
     *
     * Always present, so the client never has to guess. The queue still approves a stale review; the
     * approval audit event records the flag.
     */
    estimateStale: z.boolean(),
});

export const reviewListSchema = z.object({
    viewer: z.object({ id: z.string(), name: z.string().nullable(), role: z.string() }),
    items: z.array(reviewSummarySchema),
    meta: paginationMetaSchema,
});

export const reviewSummaryCountsSchema = z.object({
    viewer: z.object({ id: z.string(), name: z.string().nullable(), role: z.string() }),
    counts: z.object({
        open: z.number().int(),
        mine: z.number().int(),
        medium: z.number().int(),
        custom: z.number().int(),
        scope: z.number().int(),
    }),
});

export const reviewOptionsSchema = z.object({
    staff: z.array(person),
    /**
     * Empty until the Feature Library exists (M9). The field is present so the admin
     * editor can render an honest "library not available yet" state instead of inventing keys.
     */
    features: z.array(
        z.object({ key: z.string(), name: z.string(), category: z.string() }).strict(),
    ),
    featuresAvailable: z.boolean(),
});

export const reviewActionReceiptSchema = z.object({
    id: z.string(),
    status: z.enum(review_statuses),
    version: z.number().int(),
});

/** Query for the queue list: cursor paging + the approved filters (RQ-14/15/16). */
export const reviewListQuerySchema = cursor_pagination_schema
    .extend({
        status: z.enum(review_statuses).default("open"),
        assignee: z.literal("me").optional(),
        type: z.enum(review_types).optional(),
        q: z.string().trim().min(2).max(80).optional(),
        order: z.enum(sort_directions).default("asc"),
    })
    .strict();

export type ReviewListQuery = z.infer<typeof reviewListQuerySchema>;
export type ReviewListResponse = z.infer<typeof reviewListSchema>;
export type ReviewDetailResponse = z.infer<typeof reviewDetailSchema>;
export type ReviewActionReceipt = z.infer<typeof reviewActionReceiptSchema>;

/** Save-draft body (RQ-04: brief is immutable; these are the editable fields). */
export const saveReviewSchema = z
    .object({
        version: z.number().int().min(1),
        items: z.array(item).max(review_item_limit).optional(),
        openQuestions: z
            .array(z.string().trim().min(1).max(review_question_length))
            .max(review_question_limit)
            .optional(),
        answeredQuestions: z
            .array(z.string().trim().min(1).max(review_question_length))
            .max(review_question_limit)
            .optional(),
        note: z.string().trim().max(4000).optional(),
        /** `null` unassigns; omitting the field leaves the owner untouched (RQ-03). */
        ownerId: z.string().trim().min(1).nullable().optional(),
    })
    .strict();

export const approveReviewSchema = z.object({ version: z.number().int().min(1) }).strict();

export const returnReviewSchema = z
    .object({
        version: z.number().int().min(1),
        /** RQ-07: a return always carries a note for the client. */
        note: z.string().trim().min(1).max(2000),
    })
    .strict();

export type SaveReviewInput = z.infer<typeof saveReviewSchema>;
export type ApproveReviewInput = z.infer<typeof approveReviewSchema>;
export type ReturnReviewInput = z.infer<typeof returnReviewSchema>;

/**
 * Staff-created draft (N-PLAN-02, approved 2026-12-14).
 *
 * The estimation service does not exist until M9, so until then a staff member with `review` may
 * create the draft the queue consumes. Internal only: there is no public create route and the client
 * cannot choose the human reference (`R-…` is server-generated).
 *
 * The estimate **is** supplied here and then owned by the server (RQ-06 + RQ-10 "estimate snapshot
 * present"): the caller provides the snapshot, the server stores it immutably and never recalculates
 * it. `clientRef`/`projectRef` are optional references; the display snapshots are required (RQ-17).
 */
export const createReviewSchema = z
    .object({
        type: z.enum(review_types),
        confidence: z.number().int().min(0).max(100),
        language: z.enum(review_languages),
        brief: z.string().trim().min(20).max(20_000),
        client: z
            .object({
                name: z.string().trim().max(200).optional(),
                company: z.string().trim().max(200).optional(),
            })
            .strict()
            .refine((value) => Boolean(value.name ?? value.company), {
                message: "A client name or company is required",
            }),
        project: z.object({ title: z.string().trim().min(1).max(200) }).strict(),
        items: z.array(item).min(1).max(review_item_limit),
        openQuestions: z
            .array(z.string().trim().min(1).max(review_question_length))
            .max(review_question_limit)
            .default([]),
        answeredQuestions: z
            .array(z.string().trim().min(1).max(review_question_length))
            .max(review_question_limit)
            .default([]),
        note: z.string().trim().max(4000).default(""),
        estimate,
        /** RQ-13: nullable and policy-free; no SLA is derived here. */
        slaDueAt: z.iso.datetime().nullable().optional(),
        /** Optional: assigning at creation carries the same authority as a later assignment. */
        ownerId: z.string().trim().min(1).nullable().optional(),
        clientRef: z.string().trim().min(1).optional(),
        projectRef: z.string().trim().min(1).optional(),
    })
    .strict();

export type CreateReviewInput = z.infer<typeof createReviewSchema>;
