import { z } from "zod";
import {
    inboxQuerySchema,
    threadPrefsSchema,
    messagesQuerySchema,
    readThreadSchema,
    sendMessageSchema,
} from "@modules/messaging/services/messaging.service.js";
import { walletQuerySchema, withdrawSchema } from "@modules/money/services/wallet.service.js";
import { fileListSchema, fileViewSchema } from "@modules/media/files.schemas.js";
import { documentFileSchema, documentQuerySchema } from "@modules/documents/documents.schemas.js";
import {
    invoiceListSchema,
    refundListSchema,
    refundRequestSchema,
    refundViewSchema,
    subjectPaymentSchema,
} from "@modules/money/money.schemas.js";
import { agencyProfilePublicSchema } from "@modules/profile/profile.schemas.js";
import {
    initiatePaymentSchema,
    paymentViewSchema,
    projectPaymentsSchema,
    verifyPaymentSchema,
} from "@modules/money/payment.schemas.js";
import {
    guestQuoteSchema,
    quoteAnswerSchema,
    quoteInputSchema,
    quoteLinkSchema,
    quoteListSchema,
    quoteUpdateSchema,
    quoteViewSchema,
} from "@modules/quotes/quotes.schemas.js";
import { disputeEvidenceSchema } from "@modules/delivery/delivery.schemas.js";
import {
    consultationRequestResultSchema,
    customerConsultationsSchema,
} from "@modules/crm/crm.schemas.js";
import {
    addTaskSchema,
    backlogFileSchema,
    exportQuerySchema,
    taskListSchema,
    updateTaskSchema,
} from "@modules/delivery/delivery.schemas.js";
import {
    agreementViewSchema,
    bidListSchema,
    inboxViewSchema,
    messageListSchema,
    pageQuerySchema,
    sponsorshipApplySchema,
    sponsorshipViewSchema,
    subscriptionStatusSchema,
    threadListSchema,
    unreadSchema,
    walletEarningsSchema,
    walletViewSchema,
    activityListSchema,
    changeListSchema,
    disputeListSchema,
    changesNoteSchema,
    createProjectSchema,
    deliveryNoteSchema,
    dueWeekSchema,
    idResultSchema,
    browseQuerySchema,
    compareQuerySchema,
    compareViewSchema,
    ndaAcceptedSchema,
    placeBidSchema,
    reviseBidSchema,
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
    /** Query parameters, for reads that page. */
    readonly query?: z.ZodType;
    /**
     * `public` for a route that needs no customer session because the URL carries its own capability — today the
     * private client link to a quote (R4-07). Everything else needs a session.
     */
    readonly access?: "public";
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
        method: "get",
        path: "/market/agencies/{slug}",
        access: "public",
        summary: "Public agency profile by slug, including completed projects count",
        success: {
            status: 200,
            description: "The public agency profile",
            data: agencyProfilePublicSchema,
        },
        errors: [401, 404, 503],
    },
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
        summary: "Your projects, newest first, a page at a time",
        query: pageQuerySchema,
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
        path: "/market/projects/{id}/nda",
        role: "agency",
        summary: "Accept the project's NDA (version, time and user are recorded)",
        success: { status: 200, description: "The recorded acceptance", data: ndaAcceptedSchema },
        errors: err,
    },
    {
        method: "post",
        path: "/market/projects/{id}/cancel",
        summary:
            "Cancel a project: by the client before a hire (its open bids end), or by either party after one (a running funded milestone goes to a dispute)",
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
        method: "get",
        path: "/market/projects/{id}/compare",
        role: "client",
        summary:
            "Compare the bids on your project: price, weeks, milestones, team, reviews, response time and fit, with labels",
        query: compareQuerySchema,
        success: { status: 200, description: "The comparison", data: compareViewSchema },
        errors: [400, 401, 404, 503],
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
        path: "/market/bids/{id}/connect",
        role: "client",
        summary:
            "Approve a connection with a shortlisted agency; contact details may then be shared",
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
        summary:
            "Published projects open for bids: search, filter by stack, domain and budget, sort by newest, fit or budget",
        query: browseQuerySchema,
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
        method: "patch",
        path: "/market/bids/{id}",
        role: "agency",
        summary:
            "Revise a live bid (price, weeks, milestones, validity); a shortlisted bid tells the client",
        body: reviseBidSchema,
        success: done,
        errors: err,
    },
    {
        method: "post",
        path: "/market/bids/{id}/withdraw",
        role: "agency",
        summary: "Withdraw a bid at any point before the client hires",
        success: done,
        errors: err,
    },
    {
        method: "get",
        path: "/market/my-bids",
        role: "agency",
        summary: "Your bids, newest first, a page at a time",
        query: pageQuerySchema,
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
        summary: "Submit the current milestone (needs a held payment); every submission is kept",
        body: deliveryNoteSchema,
        success: done,
        errors: [400, 401, 404, 409, 412, 503],
    },
    {
        method: "patch",
        path: "/market/milestones/{id}/due",
        role: "agency",
        summary:
            "Move the due week of a milestone that has not started (a due week never blocks anything)",
        body: dueWeekSchema,
        success: done,
        errors: err,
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
        path: "/market/projects/{id}/activity",
        summary: "The project's history, newest first, for its client or hired agency",
        success: { status: 200, description: "Activity", data: activityListSchema },
        errors: [401, 404, 503],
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
        path: "/market/projects/{id}/invoices",
        summary: "Invoices and credit notes for a project, for its client or hired agency",
        success: { status: 200, description: "The invoices", data: invoiceListSchema },
        errors: [401, 404, 503],
    },
    {
        method: "get",
        path: "/market/invoices/{id}/document",
        summary: "Render an invoice or credit note as a PDF for a project party",
        success: { status: 200, description: "The PDF as base64", data: documentFileSchema },
        errors: [400, 401, 404, 503],
    },
    {
        method: "get",
        path: "/market/projects/{id}/documents",
        summary:
            "Render a project document (scope pack, requirements or the issued estimate) as a PDF, for either party",
        query: documentQuerySchema,
        success: { status: 200, description: "The PDF as base64", data: documentFileSchema },
        errors: [400, 401, 404, 409, 503],
    },
    {
        method: "post",
        path: "/market/projects/{id}/files",
        summary:
            "Upload one file on a project (the body is the file's own bytes; the name travels in x-file-name). Either side of the project, up to 10 MB",
        success: { status: 200, description: "The stored file", data: fileViewSchema },
        errors: [400, 401, 404, 503],
    },
    {
        method: "get",
        path: "/market/projects/{id}/files",
        summary: "The files on a project, newest first, for its client or hired agency",
        success: { status: 200, description: "The files", data: fileListSchema },
        errors: [401, 404, 503],
    },
    {
        method: "get",
        path: "/market/files/{id}",
        summary: "One file, for a caller who may reach the record it belongs to",
        success: { status: 200, description: "The file", data: fileViewSchema },
        errors: [401, 404, 503],
    },
    {
        method: "post",
        path: "/market/files/{id}/remove",
        summary: "Remove a file you uploaded (a decided dispute keeps its evidence)",
        success: done,
        errors: [400, 401, 403, 404, 503],
    },
    {
        method: "get",
        path: "/market/projects/{id}/tasks",
        summary:
            "The project's backlog, its kickoff checklist and the schedule, for its client or hired agency",
        success: { status: 200, description: "Tasks and schedule", data: taskListSchema },
        errors: [401, 404, 503],
    },
    {
        method: "get",
        path: "/market/projects/{id}/tasks/export",
        summary:
            "The project's backlog as CSV in a tool's column layout, or as JSON, for its client or hired agency",
        query: exportQuerySchema,
        success: { status: 200, description: "The file", data: backlogFileSchema },
        errors: [400, 401, 404, 503],
    },
    {
        method: "post",
        path: "/market/projects/{id}/tasks",
        role: "agency",
        summary: "Add a backlog task to a project you were hired for",
        body: addTaskSchema,
        success: { status: 200, description: "The task's id", data: idResultSchema },
        errors: err,
    },
    {
        method: "patch",
        path: "/market/tasks/{id}",
        summary:
            "Change a task: the agency keeps the backlog, and a client may tick only a task assigned to it",
        body: updateTaskSchema,
        success: done,
        errors: [400, 401, 403, 404, 409, 503],
    },
    {
        method: "post",
        path: "/market/tasks/{id}/remove",
        role: "agency",
        summary: "Remove a backlog task (a kickoff line stays with the project)",
        success: done,
        errors: [400, 401, 403, 404, 409, 503],
    },
    {
        method: "get",
        path: "/market/quotes",
        role: "agency",
        summary: "Your quotes to your own clients, newest first, a page at a time",
        query: pageQuerySchema,
        success: { status: 200, description: "Your quotes", data: quoteListSchema },
        errors: [400, 401, 503],
    },
    {
        method: "post",
        path: "/market/quotes",
        role: "agency",
        summary: "Start a quote for your own client as a draft",
        body: quoteInputSchema,
        success: { status: 200, description: "The quote's id", data: idResultSchema },
        errors: err,
    },
    {
        method: "get",
        path: "/market/quotes/{id}",
        role: "agency",
        summary: "One of your quotes, with its versions and the state of its private link",
        success: { status: 200, description: "The quote", data: quoteViewSchema },
        errors: [401, 403, 404, 503],
    },
    {
        method: "patch",
        path: "/market/quotes/{id}",
        role: "agency",
        summary: "Change a quote: a draft in place, or a new version once it has been sent",
        body: quoteUpdateSchema,
        success: done,
        errors: err,
    },
    {
        method: "post",
        path: "/market/quotes/{id}/send",
        role: "agency",
        summary: "Send the quote and get the private client link (shown once)",
        success: { status: 200, description: "The private link", data: quoteLinkSchema },
        errors: err,
    },
    {
        method: "post",
        path: "/market/quotes/{id}/accept",
        role: "agency",
        summary: "Take a quote the client answered as the agreement",
        success: done,
        errors: err,
    },
    {
        method: "post",
        path: "/market/quotes/{id}/start",
        role: "agency",
        summary: "Start the work on an agreed quote",
        success: done,
        errors: err,
    },
    {
        method: "post",
        path: "/market/quotes/{id}/link/revoke",
        role: "agency",
        summary: "Revoke the private client link",
        success: done,
        errors: err,
    },
    {
        method: "get",
        path: "/market/quotes/link/{token}",
        access: "public",
        summary:
            "Read a quote through its private client link (no account, the token is the capability)",
        success: { status: 200, description: "The quote", data: guestQuoteSchema },
        errors: [401, 404, 429, 503],
    },
    {
        method: "post",
        path: "/market/quotes/link/{token}/answer",
        access: "public",
        summary: "Confirm the quote's scope or ask for a change, through the private link",
        body: quoteAnswerSchema,
        success: done,
        errors: [400, 401, 404, 409, 429, 503],
    },
    {
        method: "get",
        path: "/market/projects/{id}/agreement",
        summary:
            "The project's current agreement: its stage, its text and both parties' records, as one party sees it",
        success: { status: 200, description: "The agreement", data: agreementViewSchema },
        errors: [401, 404, 503],
    },
    {
        method: "post",
        path: "/market/projects/{id}/agreement/read",
        summary:
            "Record that you opened the current agreement version (both sides opening it is `reviewed`)",
        success: done,
        errors: err,
    },
    {
        method: "post",
        path: "/market/projects/{id}/agreement/accept",
        summary:
            "Accept the current agreement version; the party, the time, the address and the version are recorded",
        success: done,
        errors: err,
    },
    {
        method: "post",
        path: "/market/projects/{id}/agreement/lock",
        summary: "Lock an agreement both parties accepted; a funding step waits for this lock",
        success: done,
        errors: [400, 401, 404, 409, 412, 503],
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
        path: "/market/disputes/{id}/evidence",
        summary:
            "Add a file already uploaded against the project as evidence on a dispute (a decided dispute keeps what it has)",
        body: disputeEvidenceSchema,
        success: done,
        errors: [400, 401, 404, 409, 503],
    },
    {
        method: "post",
        path: "/market/disputes/{id}/answer",
        summary: "Answer the question staff asked you",
        body: answerSchema,
        success: done,
        errors: err,
    },
    {
        method: "get",
        path: "/market/subscription",
        role: "agency",
        summary:
            "Your agency subscription state while billing is pending: no paid entitlement is active and the D4 gate is off",
        success: {
            status: 200,
            description: "The subscription and entitlement state",
            data: subscriptionStatusSchema,
        },
        errors: [401, 403, 503],
    },
    {
        method: "get",
        path: "/market/projects/{id}/payments",
        summary:
            "Payment attempts and enabled providers on a project (sandbox test flows move no real money)",
        success: {
            status: 200,
            description: "Enabled providers, default provider and payment attempts",
            data: projectPaymentsSchema,
        },
        errors: [401, 404, 503],
    },
    {
        method: "post",
        path: "/market/milestones/{id}/payments",
        role: "client",
        summary:
            "Start a payment for an eligible milestone through an enabled provider and return its checkout URL",
        body: initiatePaymentSchema,
        success: {
            status: 200,
            description: "The payment attempt with its checkout URL while pending",
            data: paymentViewSchema,
        },
        errors: [400, 401, 404, 409, 412, 503],
    },
    {
        method: "post",
        path: "/market/payments/verify",
        summary:
            "Verify a payment server-side from its saved provider reference (never from browser success parameters); the payer is resolved from the stored intent",
        body: verifyPaymentSchema,
        success: {
            status: 200,
            description: "The verified, failed, cancelled or pending payment",
            data: paymentViewSchema,
        },
        errors: [400, 401, 404, 409, 503],
    },
    {
        method: "post",
        path: "/market/milestones/{id}/refund-requests",
        role: "client",
        summary:
            "Ask for a full or partial refund of a funded milestone; staff must approve before any money moves",
        body: refundRequestSchema,
        success: {
            status: 200,
            description: "The refund request, now waiting for staff review",
            data: refundViewSchema,
        },
        errors: [400, 401, 404, 409, 412, 503],
    },
    {
        method: "get",
        path: "/market/refunds",
        summary: "Your own refund requests and their state",
        success: {
            status: 200,
            description: "Your refunds, newest first",
            data: refundListSchema,
        },
        errors: [401, 503],
    },
    {
        method: "get",
        path: "/market/projects/{id}/refunds",
        summary: "Refunds on one project: only the client and the hired agency may read them",
        success: {
            status: 200,
            description: "The project's refunds, newest first",
            data: refundListSchema,
        },
        errors: [401, 404, 503],
    },
    {
        method: "post",
        path: "/market/subscription/payments",
        role: "agency",
        summary:
            "Start the sandbox checkout for the current subscription period (no recurring charge exists)",
        body: subjectPaymentSchema,
        success: {
            status: 200,
            description: "The payment attempt with its checkout URL while pending",
            data: paymentViewSchema,
        },
        errors: [400, 401, 404, 409, 412, 503],
    },
    {
        method: "post",
        path: "/market/sponsorship/payments",
        role: "agency",
        summary: "Start the sandbox checkout for the placement fee of your open campaign",
        body: subjectPaymentSchema,
        success: {
            status: 200,
            description: "The payment attempt with its checkout URL while pending",
            data: paymentViewSchema,
        },
        errors: [400, 401, 404, 409, 412, 503],
    },
    {
        method: "post",
        path: "/market/payments/{provider}/verify",
        summary:
            "Verify a payment through a named provider; the provider must match the saved payment intent",
        body: verifyPaymentSchema,
        success: {
            status: 200,
            description: "The verified, failed, cancelled or pending payment",
            data: paymentViewSchema,
        },
        errors: [400, 401, 404, 409, 503],
    },
    {
        method: "get",
        path: "/market/wallet",
        role: "agency",
        summary: "Your balance, the withdrawal rules and your withdrawal requests",
        query: walletQuerySchema,
        success: { status: 200, description: "The wallet", data: walletViewSchema },
        errors: [400, 401, 403, 404, 503],
    },
    {
        method: "get",
        path: "/market/wallet/earnings",
        role: "agency",
        summary:
            "What you have earned: one line per released milestone with the platform fee taken, and the total",
        query: walletQuerySchema,
        success: { status: 200, description: "The earnings statement", data: walletEarningsSchema },
        errors: [400, 401, 403, 404, 503],
    },
    {
        method: "post",
        path: "/market/withdrawals",
        role: "agency",
        summary: "Ask to withdraw money you are owed (staff review it before it is sent)",
        body: withdrawSchema,
        success: { status: 200, description: "The request's id", data: idResultSchema },
        errors: [400, 401, 403, 409, 503],
    },
    {
        method: "get",
        path: "/market/sponsorship",
        role: "agency",
        summary: "Your sponsorship status and whether you can apply",
        success: { status: 200, description: "Sponsorship", data: sponsorshipViewSchema },
        errors: [401, 403, 503],
    },
    {
        method: "post",
        path: "/market/sponsorship",
        role: "agency",
        summary: "Apply to be sponsored in the categories you pick",
        body: sponsorshipApplySchema,
        success: { status: 200, description: "The application's id", data: idResultSchema },
        errors: [400, 401, 403, 409, 412, 503],
    },
    {
        method: "get",
        path: "/market/projects/{id}/threads",
        summary: "The conversations on a project, with unread counts",
        success: { status: 200, description: "Conversations", data: threadListSchema },
        errors: [401, 404, 503],
    },
    {
        method: "get",
        path: "/market/projects/{id}/messages",
        summary: "One conversation, newest first, a page at a time",
        query: messagesQuerySchema,
        success: { status: 200, description: "Messages", data: messageListSchema },
        errors: [400, 401, 404, 503],
    },
    {
        method: "post",
        path: "/market/projects/{id}/messages",
        summary:
            "Send a message, with an optional file uploaded against the project a moment earlier (contact details are refused until a bid is approved)",
        body: sendMessageSchema,
        success: { status: 200, description: "The message's id", data: idResultSchema },
        errors: [400, 401, 404, 409, 503],
    },
    {
        method: "post",
        path: "/market/projects/{id}/messages/read",
        summary: "Mark a conversation read",
        body: readThreadSchema,
        success: done,
        errors: [400, 401, 404, 503],
    },
    {
        method: "patch",
        path: "/market/projects/{id}/threads/prefs",
        summary: "Star, archive or add a private note to a conversation (only you can see them)",
        body: threadPrefsSchema,
        success: done,
        errors: [400, 401, 404, 503],
    },
    {
        method: "get",
        path: "/market/inbox",
        summary: "Your conversations across projects, most recent first",
        query: inboxQuerySchema,
        success: { status: 200, description: "Conversations", data: inboxViewSchema },
        errors: [400, 401, 503],
    },
    {
        method: "get",
        path: "/market/messages/unread",
        summary: "How many messages are waiting for you across all projects",
        success: { status: 200, description: "Unread count", data: unreadSchema },
        errors: [401, 503],
    },
    {
        method: "get",
        path: "/market/consultations",
        role: "client",
        summary:
            "The client's own consultations and whether a consultation request is already recorded",
        success: {
            status: 200,
            description: "Consultations",
            data: customerConsultationsSchema,
        },
        errors: [401, 503],
    },
    {
        method: "post",
        path: "/market/consultations/request",
        role: "client",
        summary:
            "Ask for a consultation on your estimate (recorded once on your CRM lead; staff book the slot)",
        success: {
            status: 200,
            description: "Request recorded",
            data: consultationRequestResultSchema,
        },
        errors: [401, 404, 409, 503],
    },
];
