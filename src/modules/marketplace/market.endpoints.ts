import { z } from "zod";
import {
    bidListSchema,
    changeListSchema,
    disputeListSchema,
    changesNoteSchema,
    createProjectSchema,
    deliveryNoteSchema,
    idResultSchema,
    placeBidSchema,
    planSchema,
    projectListSchema,
    projectViewSchema,
    updateProjectSchema,
} from "@modules/marketplace/market.schemas.js";

/**
 * The customer marketplace journey (P10, N-CJ-01). Same shape as the customer auth registry, plus the role an endpoint
 * is scoped to: `client`, `agency`, or both (membership of the project is then checked in the service and a stranger
 * gets a 404, J-12).
 */
export interface MarketEndpoint {
    readonly method: "get" | "post" | "patch";
    readonly path: string;
    readonly summary: string;
    readonly role?: "client" | "agency";
    readonly body?: z.ZodType;
    readonly success: {
        readonly status: 200;
        readonly data?: z.ZodType;
        readonly description: string;
    };
    readonly errors: readonly (400 | 401 | 403 | 404 | 409 | 412 | 429 | 503)[];
}

const reviewSchema = z
    .object({ stars: z.number().int().min(1).max(5), text: z.string().trim().min(5).max(1000) })
    .strict();
const changeSchema = z
    .object({
        request: z.string().trim().min(10).max(1000),
        costMinor: z.number().int().min(0),
        weeks: z.number().int().min(0).max(260),
        mvp: z.string().trim().max(500).optional(),
    })
    .strict();
const decideSchema = z.object({ approve: z.boolean() }).strict();
const disputeSchema = z
    .object({
        title: z.string().trim().min(5).max(200),
        statement: z.string().trim().min(20).max(2000),
    })
    .strict();
const answerSchema = z.object({ text: z.string().trim().min(10).max(2000) }).strict();

export const market_review_schema = reviewSchema;
export const market_change_schema = changeSchema;
export const market_decide_schema = decideSchema;
export const market_dispute_schema = disputeSchema;
export const market_answer_schema = answerSchema;

const done = { status: 200, description: "Done" } as const;
const err = [400, 401, 404, 409, 503] as const;

export const market_endpoints: readonly MarketEndpoint[] = [
    {
        method: "post",
        path: "/market/projects",
        role: "client",
        summary: "Create a draft project",
        body: createProjectSchema,
        success: { status: 200, description: "The new project's id", data: idResultSchema },
        errors: err,
    },
    {
        method: "get",
        path: "/market/projects",
        role: "client",
        summary: "Your projects",
        success: { status: 200, description: "Your projects", data: projectListSchema },
        errors: [401, 503],
    },
    {
        method: "patch",
        path: "/market/projects/{id}",
        role: "client",
        summary: "Edit a draft project",
        body: updateProjectSchema,
        success: done,
        errors: err,
    },
    {
        method: "post",
        path: "/market/projects/{id}/publish",
        role: "client",
        summary: "Publish a draft project",
        success: done,
        errors: err,
    },
    {
        method: "get",
        path: "/market/projects/{id}/bids",
        role: "client",
        summary: "Bids on your project",
        success: { status: 200, description: "The bids", data: bidListSchema },
        errors: [401, 404, 503],
    },
    {
        method: "post",
        path: "/market/bids/{id}/shortlist",
        role: "client",
        summary: "Shortlist a bid",
        success: done,
        errors: err,
    },
    {
        method: "post",
        path: "/market/bids/{id}/reject",
        role: "client",
        summary: "Reject a bid",
        success: done,
        errors: err,
    },
    {
        method: "post",
        path: "/market/bids/{id}/hire",
        role: "client",
        summary: "Hire the agency behind a bid",
        success: done,
        errors: err,
    },
    {
        method: "post",
        path: "/market/projects/{id}/plan/accept",
        role: "client",
        summary: "Accept the proposed milestone plan",
        success: done,
        errors: err,
    },
    {
        method: "post",
        path: "/market/milestones/{id}/approve",
        role: "client",
        summary: "Approve a submitted milestone and release its payment",
        success: done,
        errors: [400, 401, 404, 409, 412, 503],
    },
    {
        method: "post",
        path: "/market/milestones/{id}/changes",
        role: "client",
        summary: "Send a submitted milestone back for changes",
        body: changesNoteSchema,
        success: done,
        errors: err,
    },
    {
        method: "post",
        path: "/market/projects/{id}/review",
        role: "client",
        summary: "Review the hired agency",
        body: reviewSchema,
        success: { status: 200, description: "The review's id", data: idResultSchema },
        errors: err,
    },
    {
        method: "get",
        path: "/market/browse",
        role: "agency",
        summary: "Published projects open for bids",
        success: { status: 200, description: "Open projects", data: projectListSchema },
        errors: [401, 412, 503],
    },
    {
        method: "post",
        path: "/market/projects/{id}/bids",
        role: "agency",
        summary: "Bid on a project",
        body: placeBidSchema,
        success: { status: 200, description: "The bid's id", data: idResultSchema },
        errors: [400, 401, 404, 409, 412, 503],
    },
    {
        method: "post",
        path: "/market/bids/{id}/withdraw",
        role: "agency",
        summary: "Withdraw a bid that was not shortlisted",
        success: done,
        errors: err,
    },
    {
        method: "get",
        path: "/market/my-bids",
        role: "agency",
        summary: "Your bids",
        success: { status: 200, description: "Your bids", data: bidListSchema },
        errors: [401, 503],
    },
    {
        method: "post",
        path: "/market/projects/{id}/plan",
        role: "agency",
        summary: "Propose the milestone plan for a project you were hired for",
        body: planSchema,
        success: done,
        errors: err,
    },
    {
        method: "post",
        path: "/market/milestones/{id}/submit",
        role: "agency",
        summary: "Submit the current milestone (needs a held payment)",
        body: deliveryNoteSchema,
        success: done,
        errors: [400, 401, 404, 409, 412, 503],
    },
    {
        method: "get",
        path: "/market/projects/{id}",
        summary: "One project, as its client, hired agency or an eligible bidder sees it",
        success: { status: 200, description: "The project", data: projectViewSchema },
        errors: [401, 404, 412, 503],
    },
    {
        method: "get",
        path: "/market/projects/{id}/changes",
        summary: "The project's change requests, for its client or hired agency",
        success: { status: 200, description: "Change requests", data: changeListSchema },
        errors: [401, 404, 503],
    },
    {
        method: "get",
        path: "/market/projects/{id}/disputes",
        summary: "The project's disputes, with any staff question waiting for you",
        success: { status: 200, description: "Disputes", data: disputeListSchema },
        errors: [401, 404, 503],
    },
    {
        method: "post",
        path: "/market/projects/{id}/change-requests",
        summary: "Raise a change request on an active project",
        body: changeSchema,
        success: { status: 200, description: "The request's id", data: idResultSchema },
        errors: err,
    },
    {
        method: "post",
        path: "/market/change-requests/{id}/decide",
        summary: "The other party approves or rejects a change request",
        body: decideSchema,
        success: done,
        errors: err,
    },
    {
        method: "post",
        path: "/market/milestones/{id}/dispute",
        summary: "Open a dispute on a submitted, funded milestone",
        body: disputeSchema,
        success: { status: 200, description: "The dispute's id", data: idResultSchema },
        errors: err,
    },
    {
        method: "post",
        path: "/market/disputes/{id}/answer",
        summary: "Answer the question staff asked you",
        body: answerSchema,
        success: done,
        errors: err,
    },
];
