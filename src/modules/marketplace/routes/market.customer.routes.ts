import type { Request, Router } from "express";
import type { ClientSession } from "mongoose";
import { asyncHandler } from "@utils/async.handler.js";
import { validateBody } from "@middleware/validate.middleware.js";
import { UnauthorizedError, ValidationError } from "@shared/errors/app.error.js";
import { ApiResponse } from "@shared/http/api-response.js";
import { idempotentCommand } from "@shared/idempotency/idempotent-command.js";
import { authenticateUser } from "@modules/user-auth/middleware/user-authenticate.middleware.js";
import { requireUserBff } from "@modules/user-auth/middleware/user-bff.middleware.js";
import { requireUserRole } from "@modules/user-auth/policy/customer-policy.js";
import { deliveryFlowService } from "@modules/delivery/services/delivery-flow.service.js";
import {
    market_answer_schema,
    market_change_schema,
    market_decide_schema,
    market_dispute_schema,
    market_review_schema,
} from "@modules/marketplace/market.endpoints.js";
import { disputeEvidenceSchema } from "@modules/delivery/delivery.schemas.js";
import {
    addTaskSchema,
    exportQuerySchema,
    updateTaskSchema,
} from "@modules/delivery/delivery.schemas.js";
import { taskService } from "@modules/delivery/services/task.service.js";
import { fileService, file_upload_body_limit } from "@modules/media/services/file.service.js";
import { requireUploadSlot } from "@shared/media/upload-concurrency.middleware.js";
import { documentsService } from "@modules/documents/documents.service.js";
import { invoiceService } from "@modules/money/services/invoice.service.js";
import { paymentService } from "@modules/money/services/payment.service.js";
import { verifyPaymentAndApply } from "@modules/money/services/payment-verify.service.js";
import { refundService } from "@modules/money/services/refund.service.js";
import { sponsorshipBillingService } from "@modules/money/services/sponsorship-billing.service.js";
import { subscriptionBillingService } from "@modules/money/services/subscription-billing.service.js";
import { refundRequestSchema, subjectPaymentSchema } from "@modules/money/money.schemas.js";
import { initiatePaymentSchema, verifyPaymentSchema } from "@modules/money/payment.schemas.js";
import { documentQuerySchema } from "@modules/documents/documents.schemas.js";
import express from "express";
import {
    quoteAnswerSchema,
    quoteInputSchema,
    quoteUpdateSchema,
} from "@modules/quotes/quotes.schemas.js";
import { quoteService } from "@modules/quotes/quotes.service.js";
import { withTransaction } from "@shared/database/transaction.js";
import { createRateLimiter } from "@shared/rate-limit/rate-limiter.js";
import {
    browseQuerySchema,
    changesNoteSchema,
    compareQuerySchema,
    createProjectSchema,
    deliveryNoteSchema,
    dueWeekSchema,
    pageQuerySchema,
    placeBidSchema,
    reviseBidSchema,
    sponsorshipApplySchema,
    planSchema,
    updateProjectSchema,
} from "@modules/marketplace/market.schemas.js";
import {
    inboxQuerySchema,
    threadPrefsSchema,
    messagesQuerySchema,
    messagingService,
    readThreadSchema,
    sendMessageSchema,
} from "@modules/messaging/services/messaging.service.js";
import { sponsorshipService } from "@modules/marketplace/services/sponsorship.service.js";
import {
    walletQuerySchema,
    walletService,
    withdrawSchema,
} from "@modules/money/services/wallet.service.js";
import { marketFlowService } from "@modules/marketplace/services/market-flow.service.js";
import { consultationService } from "@modules/crm/services/consultation.service.js";
import { agencyProfileService } from "@modules/profile/services/agency-profile.service.js";

const me = (req: Request): string => {
    if (!req.customer) throw new UnauthorizedError("Authentication required");
    return req.customer.id;
};
const id = (req: Request): string => String(req.params.id ?? "");
/** The client's own file name, percent-encoded in a header so any alphabet survives the trip. */
const fileNameOf = (req: Request): string => {
    const raw = req.header("x-file-name") ?? "";
    try {
        return decodeURIComponent(raw).slice(0, 255);
    } catch {
        throw new ValidationError(
            [{ field: "file", message: "The file name could not be read." }],
            "The file name could not be read.",
        );
    }
};
/** The body's own content type is the file's type; anything unset is a plain download. */
const contentTypeOf = (req: Request): string =>
    (req.header("content-type") ?? "").split(";")[0]?.trim() ?? "application/octet-stream";

/** D7: the accepting address, as the BFF forwarded it (never a client-supplied body field). */
const clientIp = (req: Request): string => req.customerClient?.ip ?? req.ip ?? "unknown";
/** A private link is guessed at by nobody: the guest routes are rate limited by address. */
const guestLimiter = createRateLimiter({
    name: "quote-link",
    windowMs: 60_000,
    limit: 30,
    skipSuccessfulRequests: true,
});
/** The page query, validated here: Express 5 will not let middleware replace `req.query`. */
const page = (req: Request): { limit: number; cursor?: string } => pageQuerySchema.parse(req.query);

/**
 * Mounts the P10 customer routes directly on the customer router (the endpoint inventory test reads that router's
 * stack, so a sub-router would hide them). Each command is idempotent; each read and write names the caller's side.
 */
export const registerMarketRoutes = (router: Router): void => {
    // Public marketplace profile by slug (no customer session; BFF guard still applies to /auth routes).
    router.get(
        "/market/agencies/:slug",
        asyncHandler(async (req, res) => {
            ApiResponse.ok(
                res,
                await agencyProfileService.publicBySlug(String(req.params.slug ?? "")),
            );
        }),
    );
    const base = [requireUserBff(), authenticateUser()];
    const client = [...base, requireUserRole("client")];
    const agency = [...base, requireUserRole("agency")];

    const command = (
        operationId: string,
        domainGuard: string,
        run: (ctx: { req: Request; session: ClientSession }) => Promise<unknown>,
        message = "Done",
    ) =>
        idempotentCommand(
            { operationId: `market.${operationId}`, retentionClass: "standard", domainGuard },
            async ({ req, session }) => {
                const data = await run({ req, session });
                return {
                    status: 200 as const,
                    message,
                    data: data ?? null,
                    resourceRef: { type: "market", id: id(req) || operationId },
                };
            },
        );
    const idOf = async (work: Promise<string>): Promise<{ id: string }> => ({ id: await work });

    // ---- client ----
    router.post(
        "/market/projects",
        ...client,
        validateBody(createProjectSchema),
        command(
            "project.create",
            "A draft is private; a replay returns the stored answer.",
            ({ req, session }) =>
                idOf(marketFlowService.createDraft(me(req), req.body as never, session)),
        ),
    );
    router.get(
        "/market/projects",
        ...client,
        asyncHandler(async (req, res) =>
            ApiResponse.ok(res, await marketFlowService.myProjects(me(req), page(req))),
        ),
    );
    router.patch(
        "/market/projects/:id",
        ...client,
        validateBody(updateProjectSchema),
        command(
            "project.update",
            "Only a draft changes; the filter names the status.",
            ({ req, session }) =>
                marketFlowService.updateDraft(me(req), id(req), req.body as never, session),
        ),
    );
    router.post(
        "/market/projects/:id/cancel",
        ...base,
        command(
            "project.cancel",
            "The status moves to closed once: by the client before a hire (the open bids end), or by either party after one (D6).",
            ({ req, session }) => deliveryFlowService.cancelProject(me(req), id(req), session),
            "Project cancelled",
        ),
    );
    router.post(
        "/market/projects/:id/publish",
        ...client,
        command(
            "project.publish",
            "The status moves draft to published once.",
            ({ req, session }) => marketFlowService.publish(me(req), id(req), session),
            "Project published",
        ),
    );
    router.get(
        "/market/projects/:id/bids",
        ...client,
        asyncHandler(async (req, res) =>
            ApiResponse.ok(res, await marketFlowService.bidsOn(me(req), id(req), page(req))),
        ),
    );
    router.get(
        "/market/projects/:id/compare",
        ...client,
        asyncHandler(async (req, res) =>
            ApiResponse.ok(
                res,
                await marketFlowService.compare(
                    me(req),
                    id(req),
                    compareQuerySchema.parse(req.query),
                ),
            ),
        ),
    );
    router.post(
        "/market/bids/:id/shortlist",
        ...client,
        command("bid.shortlist", "Guarded by the bid's current status.", ({ req, session }) =>
            marketFlowService.shortlist(me(req), id(req), session),
        ),
    );
    router.post(
        "/market/bids/:id/reject",
        ...client,
        command("bid.reject", "Guarded by the bid's current status.", ({ req, session }) =>
            marketFlowService.reject(me(req), id(req), session),
        ),
    );
    router.post(
        "/market/bids/:id/connect",
        ...client,
        command(
            "bid.connect",
            "One introduction per project and agency (unique); a replay changes nothing.",
            ({ req, session }) => marketFlowService.connect(me(req), id(req), session),
            "Connection approved",
        ),
    );
    router.post(
        "/market/bids/:id/hire",
        ...client,
        command(
            "bid.hire",
            "The project's agency is set once, by a guarded update.",
            ({ req, session }) => marketFlowService.hire(me(req), id(req), session),
            "Agency hired",
        ),
    );
    router.post(
        "/market/projects/:id/plan/accept",
        ...client,
        command(
            "plan.accept",
            "The plan leaves proposed once.",
            ({ req, session }) => deliveryFlowService.acceptPlan(me(req), id(req), session),
            "Plan accepted",
        ),
    );
    router.post(
        "/market/milestones/:id/approve",
        ...client,
        command(
            "milestone.approve",
            "The fund settles once (guarded status and a unique ledger key).",
            ({ req, session }) => deliveryFlowService.approve(me(req), id(req), session),
            "Milestone approved",
        ),
    );
    router.post(
        "/market/milestones/:id/changes",
        ...client,
        validateBody(changesNoteSchema),
        command("milestone.changes", "Only a submitted milestone moves.", ({ req, session }) =>
            deliveryFlowService.requestChanges(
                me(req),
                id(req),
                (req.body as { note: string }).note,
                session,
            ),
        ),
    );
    router.post(
        "/market/projects/:id/review",
        ...client,
        validateBody(market_review_schema),
        command(
            "review.submit",
            "One review per client and project (unique).",
            ({ req, session }) =>
                idOf(deliveryFlowService.review(me(req), id(req), req.body as never, session)),
        ),
    );

    // ---- agency ----
    router.get(
        "/market/browse",
        ...agency,
        asyncHandler(async (req, res) =>
            ApiResponse.ok(
                res,
                await marketFlowService.browse(me(req), browseQuerySchema.parse(req.query)),
            ),
        ),
    );
    router.post(
        "/market/projects/:id/bids",
        ...agency,
        validateBody(placeBidSchema),
        command("bid.place", "One live bid per agency and project (unique).", ({ req, session }) =>
            idOf(marketFlowService.bid(me(req), id(req), req.body as never, session)),
        ),
    );
    router.post(
        "/market/projects/:id/nda",
        ...agency,
        command(
            "project.accept_nda",
            "One acceptance per agency and project (unique); a replay returns the first.",
            ({ req, session }) => marketFlowService.acceptNda(me(req), id(req), session),
            "NDA accepted",
        ),
    );
    router.patch(
        "/market/bids/:id",
        ...agency,
        validateBody(reviseBidSchema),
        command(
            "bid.revise",
            "The bid's version is a compare-and-set, so a replay cannot apply twice.",
            ({ req, session }) =>
                marketFlowService.revise(me(req), id(req), req.body as never, session),
            "Bid revised",
        ),
    );
    router.post(
        "/market/bids/:id/withdraw",
        ...agency,
        command("bid.withdraw", "Guarded by the bid's current status.", ({ req, session }) =>
            marketFlowService.withdraw(me(req), id(req), session),
        ),
    );
    router.get(
        "/market/my-bids",
        ...agency,
        asyncHandler(async (req, res) =>
            ApiResponse.ok(res, await marketFlowService.myBids(me(req), page(req))),
        ),
    );
    router.post(
        "/market/projects/:id/plan",
        ...agency,
        validateBody(planSchema),
        command(
            "plan.propose",
            "Replaces only planned milestones, and not once accepted.",
            ({ req, session }) =>
                deliveryFlowService.proposePlan(
                    me(req),
                    id(req),
                    (req.body as { milestones: { scope: string; amountMinor: number }[] })
                        .milestones,
                    session,
                ),
            "Plan proposed",
        ),
    );
    router.post(
        "/market/milestones/:id/submit",
        ...agency,
        validateBody(deliveryNoteSchema),
        command(
            "milestone.submit",
            "Only the current milestone moves to submitted.",
            ({ req, session }) =>
                deliveryFlowService.submit(
                    me(req),
                    id(req),
                    (req.body as { note: string }).note,
                    (req.body as { links?: string[] }).links ?? [],
                    session,
                ),
            "Milestone submitted",
        ),
    );
    router.patch(
        "/market/milestones/:id/due",
        ...agency,
        validateBody(dueWeekSchema),
        command(
            "milestone.due_week",
            "Only a milestone that has not started takes a new due week.",
            ({ req, session }) =>
                deliveryFlowService.setDueWeek(
                    me(req),
                    id(req),
                    (req.body as { dueWeek: number | null }).dueWeek,
                    session,
                ),
            "Due week saved",
        ),
    );

    // ---- either side of a project (membership is checked in the service) ----
    router.get(
        "/market/projects/:id",
        ...base,
        asyncHandler(async (req, res) =>
            ApiResponse.ok(res, await marketFlowService.project(me(req), id(req))),
        ),
    );
    router.get(
        "/market/projects/:id/activity",
        ...base,
        asyncHandler(async (req, res) =>
            ApiResponse.ok(res, await deliveryFlowService.activity(me(req), id(req))),
        ),
    );
    router.get(
        "/market/projects/:id/changes",
        ...base,
        asyncHandler(async (req, res) =>
            ApiResponse.ok(res, await deliveryFlowService.changes(me(req), id(req))),
        ),
    );
    router.get(
        "/market/projects/:id/disputes",
        ...base,
        asyncHandler(async (req, res) =>
            ApiResponse.ok(res, await deliveryFlowService.disputes(me(req), id(req))),
        ),
    );
    router.get(
        "/market/projects/:id/agreement",
        ...base,
        asyncHandler(async (req, res) =>
            ApiResponse.ok(res, await deliveryFlowService.agreement(me(req), id(req))),
        ),
    );
    router.post(
        "/market/projects/:id/agreement/read",
        ...base,
        command(
            "agreement.read",
            "A read is recorded once per side and version.",
            ({ req, session }) => deliveryFlowService.markAgreementRead(me(req), id(req), session),
        ),
    );
    router.post(
        "/market/projects/:id/agreement/accept",
        ...base,
        command(
            "agreement.accept",
            "One acceptance per side and version: the null check makes a replay a no-op.",
            ({ req, session }) =>
                deliveryFlowService.acceptAgreement(me(req), id(req), clientIp(req), session),
            "Agreement accepted",
        ),
    );
    router.post(
        "/market/projects/:id/agreement/lock",
        ...base,
        command(
            "agreement.lock",
            "The lock is set once, and only when both acceptances exist.",
            ({ req, session }) => deliveryFlowService.lockAgreement(me(req), id(req), session),
            "Agreement locked",
        ),
    );
    router.post(
        "/market/projects/:id/change-requests",
        ...base,
        validateBody(market_change_schema),
        command(
            "change.raise",
            "A request is a new record; the key replays the stored answer.",
            ({ req, session }) =>
                idOf(deliveryFlowService.raiseChange(me(req), id(req), req.body as never, session)),
        ),
    );
    router.post(
        "/market/change-requests/:id/decide",
        ...base,
        validateBody(market_decide_schema),
        command("change.decide", "A request is decided once.", ({ req, session }) =>
            deliveryFlowService.decideChange(
                me(req),
                id(req),
                (req.body as { approve: boolean }).approve,
                session,
            ),
        ),
    );
    router.post(
        "/market/milestones/:id/dispute",
        ...base,
        validateBody(market_dispute_schema),
        command("dispute.open", "A milestone freezes once.", ({ req, session }) =>
            idOf(deliveryFlowService.openDispute(me(req), id(req), req.body as never, session)),
        ),
    );
    router.post(
        "/market/disputes/:id/evidence",
        ...base,
        validateBody(disputeEvidenceSchema),
        command(
            "dispute.evidence",
            "Evidence is appended once per file; a decided dispute refuses it.",
            ({ req, session }) =>
                deliveryFlowService.addDisputeEvidence(
                    me(req),
                    id(req),
                    (req.body as { fileId: string }).fileId,
                    session,
                ),
            "Evidence added",
        ),
    );
    router.post(
        "/market/disputes/:id/answer",
        ...base,
        validateBody(market_answer_schema),
        command("dispute.answer", "Only an asked dispute accepts an answer.", ({ req, session }) =>
            deliveryFlowService.answerDispute(
                me(req),
                id(req),
                (req.body as { text: string }).text,
                session,
            ),
        ),
    );

    // ---- sandbox payment testing (ShurjoPay, local only) ----
    router.get(
        "/market/projects/:id/payments",
        ...base,
        asyncHandler(async (req, res) =>
            ApiResponse.ok(res, await paymentService.forProject(me(req), id(req))),
        ),
    );
    router.post(
        "/market/milestones/:id/payments",
        ...client,
        validateBody(initiatePaymentSchema),
        asyncHandler(async (req, res) =>
            ApiResponse.ok(
                res,
                await paymentService.initiatePayment(me(req), id(req), {
                    ip: clientIp(req),
                    provider: (req.body as { provider?: string }).provider,
                }),
            ),
        ),
    );
    // Both roles verify: a client verifies a milestone payment, an agency verifies its own subscription or
    // sponsorship payment. Ownership is enforced from the stored intent, not from the caller's role.
    router.post(
        "/market/payments/:provider/verify",
        ...base,
        validateBody(verifyPaymentSchema),
        asyncHandler(async (req, res) =>
            ApiResponse.ok(
                res,
                await verifyPaymentAndApply(
                    me(req),
                    (req.body as { providerOrderId: string }).providerOrderId,
                    String(req.params.provider ?? ""),
                ),
            ),
        ),
    );

    router.post(
        "/market/payments/verify",
        ...base,
        validateBody(verifyPaymentSchema),
        asyncHandler(async (req, res) =>
            ApiResponse.ok(
                res,
                await verifyPaymentAndApply(
                    me(req),
                    (req.body as { providerOrderId: string }).providerOrderId,
                    (req.body as { provider?: string }).provider,
                ),
            ),
        ),
    );

    // ---- refunds (F-06): a client asks, staff approve, execution is DEMO_SIMULATED ----
    router.post(
        "/market/milestones/:id/refund-requests",
        ...client,
        validateBody(refundRequestSchema),
        command(
            "refund.request",
            "One open refund per fund (unique); the key replays the stored answer.",
            ({ req, session }) =>
                refundService.requestForClient(
                    me(req),
                    id(req),
                    req.body as { amountMinor: number; reason: string },
                    session,
                ),
        ),
    );
    router.get(
        "/market/refunds",
        ...base,
        asyncHandler(async (req, res) =>
            ApiResponse.ok(res, { refunds: await refundService.forClient(me(req)) }),
        ),
    );
    router.get(
        "/market/projects/:id/refunds",
        ...base,
        asyncHandler(async (req, res) =>
            ApiResponse.ok(res, { refunds: await refundService.forProject(me(req), id(req)) }),
        ),
    );

    // ---- subscription and sponsorship payment triggers (sandbox collection only) ----
    router.post(
        "/market/subscription/payments",
        ...agency,
        validateBody(subjectPaymentSchema),
        asyncHandler(async (req, res) =>
            ApiResponse.ok(
                res,
                await subscriptionBillingService.startPayment(me(req), {
                    ip: clientIp(req),
                    provider: (req.body as { provider?: string }).provider,
                }),
            ),
        ),
    );
    router.post(
        "/market/sponsorship/payments",
        ...agency,
        validateBody(subjectPaymentSchema),
        asyncHandler(async (req, res) =>
            ApiResponse.ok(
                res,
                await sponsorshipBillingService.startPayment(me(req), {
                    ip: clientIp(req),
                    provider: (req.body as { provider?: string }).provider,
                }),
            ),
        ),
    );

    // ---- documents a project generates (R5-05, D9) ----
    router.get(
        "/market/projects/:id/invoices",
        ...base,
        asyncHandler(async (req, res) =>
            ApiResponse.ok(res, {
                invoices: await invoiceService.listForProject(me(req), id(req)),
            }),
        ),
    );
    router.get(
        "/market/invoices/:id/document",
        ...base,
        asyncHandler(async (req, res) =>
            ApiResponse.ok(res, await invoiceService.renderDocument(me(req), id(req))),
        ),
    );
    router.get(
        "/market/projects/:id/documents",
        ...base,
        asyncHandler(async (req, res) =>
            ApiResponse.ok(
                res,
                await documentsService.render(
                    me(req),
                    id(req),
                    documentQuerySchema.parse(req.query).kind,
                ),
            ),
        ),
    );

    // ---- files on a project (R5-01, R5-02): either side of the project, and nobody else ----
    router.post(
        "/market/projects/:id/files",
        ...base,
        // One file per request as raw bytes, so the larger body limit belongs to this route alone (X-FILE-01: 10 MB).
        // The global JSON parser ignores this content type, and uploads are a stated exclusion from the idempotency
        // wrapper (a retried upload makes a second file, not a corrupt project). The concurrency slot is taken
        // before the raw parser so excess uploads are refused without buffering their bytes.
        requireUploadSlot(),
        express.raw({ type: () => true, limit: file_upload_body_limit }),
        asyncHandler(async (req, res) =>
            ApiResponse.ok(
                res,
                await fileService.upload(
                    me(req),
                    { type: "project", id: id(req) },
                    {
                        bytes: Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0),
                        filename: fileNameOf(req),
                        contentType: contentTypeOf(req),
                    },
                ),
            ),
        ),
    );
    router.get(
        "/market/projects/:id/files",
        ...base,
        asyncHandler(async (req, res) =>
            ApiResponse.ok(res, await fileService.list(me(req), { type: "project", id: id(req) })),
        ),
    );
    router.get(
        "/market/files/:id",
        ...base,
        asyncHandler(async (req, res) =>
            ApiResponse.ok(res, await fileService.one(me(req), id(req))),
        ),
    );
    router.post(
        "/market/files/:id/remove",
        ...base,
        command(
            "file.remove",
            "Only the uploader removes a file, and it is marked gone once.",
            ({ req, session }) => fileService.remove(me(req), id(req), session),
            "File removed",
        ),
    );

    // ---- consultations (R7-04): a client sees their own booked calls and can ask for one on their lead ----
    router.get(
        "/market/consultations",
        ...client,
        asyncHandler(async (req, res) =>
            ApiResponse.ok(res, await consultationService.forCustomer(me(req))),
        ),
    );
    router.post(
        "/market/consultations/request",
        ...client,
        command(
            "consultation.request",
            "A consultation request is recorded once per lead.",
            ({ req, session }) => consultationService.requestForCustomer(me(req), session),
            "Consultation requested",
        ),
    );

    // ---- backlog: the agency keeps it, both sides read it (R4-04) ----
    router.get(
        "/market/projects/:id/tasks",
        ...base,
        asyncHandler(async (req, res) =>
            ApiResponse.ok(res, await taskService.list(me(req), id(req))),
        ),
    );
    router.get(
        "/market/projects/:id/tasks/export",
        ...base,
        asyncHandler(async (req, res) => {
            const query = exportQuerySchema.parse(req.query);
            ApiResponse.ok(
                res,
                await taskService.export(me(req), id(req), query.format, query.shape),
            );
        }),
    );
    router.post(
        "/market/projects/:id/tasks",
        ...agency,
        validateBody(addTaskSchema),
        command(
            "task.add",
            "A task is a new record; the key replays the stored answer.",
            ({ req, session }) =>
                idOf(taskService.add(me(req), id(req), req.body as never, session)),
            "Task added",
        ),
    );
    router.patch(
        "/market/tasks/:id",
        ...base,
        validateBody(updateTaskSchema),
        command(
            "task.update",
            "The agency may change anything; a client only ticks its own task, by a guarded update.",
            ({ req, session }) => taskService.update(me(req), id(req), req.body as never, session),
            "Task saved",
        ),
    );
    router.post(
        "/market/tasks/:id/remove",
        ...agency,
        command(
            "task.remove",
            "A kickoff line never goes; a task is removed once.",
            ({ req, session }) => taskService.remove(me(req), id(req), session),
            "Task removed",
        ),
    );

    // ---- quotes to the agency's own clients (R4-06) ----
    router.get(
        "/market/quotes",
        ...agency,
        asyncHandler(async (req, res) =>
            ApiResponse.ok(res, await quoteService.list(me(req), page(req))),
        ),
    );
    router.post(
        "/market/quotes",
        ...agency,
        validateBody(quoteInputSchema),
        command(
            "quote.create",
            "A draft is a new record; the key replays the stored answer.",
            ({ req, session }) => idOf(quoteService.create(me(req), req.body as never, session)),
            "Quote created",
        ),
    );
    router.get(
        "/market/quotes/:id",
        ...agency,
        asyncHandler(async (req, res) =>
            ApiResponse.ok(res, await quoteService.view(me(req), id(req))),
        ),
    );
    router.patch(
        "/market/quotes/:id",
        ...agency,
        validateBody(quoteUpdateSchema),
        command(
            "quote.update",
            "A sent quote takes a new version; an agreed one is refused.",
            ({ req, session }) => quoteService.update(me(req), id(req), req.body as never, session),
            "Quote saved",
        ),
    );
    router.post(
        "/market/quotes/:id/send",
        ...agency,
        command(
            "quote.send",
            "Only a draft is sent, once, and the gate is asked first.",
            ({ req, session }) => quoteService.send(me(req), id(req), session),
            "Quote sent",
        ),
    );
    router.post(
        "/market/quotes/:id/accept",
        ...agency,
        command(
            "quote.accept",
            "Only an answered quote becomes the agreement.",
            ({ req, session }) => quoteService.accept(me(req), id(req), session),
            "Quote accepted",
        ),
    );
    router.post(
        "/market/quotes/:id/start",
        ...agency,
        command(
            "quote.start",
            "Only an agreed quote starts.",
            ({ req, session }) => quoteService.start(me(req), id(req), session),
            "Quote started",
        ),
    );
    router.post(
        "/market/quotes/:id/link/revoke",
        ...agency,
        command(
            "quote.link_revoke",
            "A link is revoked once.",
            ({ req, session }) => quoteService.revokeLink(me(req), id(req), session),
            "Link revoked",
        ),
    );

    // ---- the private client link: no account, only the token (R4-07) ----
    router.get(
        "/market/quotes/link/:token",
        guestLimiter,
        asyncHandler(async (req, res) =>
            ApiResponse.ok(res, await quoteService.byToken(String(req.params.token ?? ""))),
        ),
    );
    router.post(
        "/market/quotes/link/:token/answer",
        guestLimiter,
        validateBody(quoteAnswerSchema),
        asyncHandler(async (req, res) => {
            const body = req.body as { choice: "confirm" | "change"; text: string };
            await withTransaction((session) =>
                quoteService.answer(
                    String(req.params.token ?? ""),
                    body.choice,
                    body.text,
                    session,
                ),
            );
            ApiResponse.ok(res, { answered: true });
        }),
    );

    // ---- agency: money and sponsorship ----
    router.get(
        "/market/subscription",
        ...agency,
        asyncHandler(async (req, res) =>
            ApiResponse.ok(res, await subscriptionBillingService.status(me(req))),
        ),
    );
    router.get(
        "/market/wallet",
        ...agency,
        asyncHandler(async (req, res) =>
            ApiResponse.ok(
                res,
                await walletService.wallet(me(req), walletQuerySchema.parse(req.query)),
            ),
        ),
    );
    router.get(
        "/market/wallet/earnings",
        ...agency,
        asyncHandler(async (req, res) =>
            ApiResponse.ok(
                res,
                await walletService.earnings(me(req), walletQuerySchema.parse(req.query)),
            ),
        ),
    );
    router.post(
        "/market/withdrawals",
        ...agency,
        validateBody(withdrawSchema),
        command(
            "withdrawal.request",
            "A request reserves its amount from the available balance; the key replays the answer.",
            ({ req, session }) => idOf(walletService.withdraw(me(req), req.body as never, session)),
        ),
    );
    router.get(
        "/market/sponsorship",
        ...agency,
        asyncHandler(async (req, res) =>
            ApiResponse.ok(res, await sponsorshipService.mine(me(req))),
        ),
    );
    router.post(
        "/market/sponsorship",
        ...agency,
        validateBody(sponsorshipApplySchema),
        command(
            "sponsorship.apply",
            "One open campaign per agency (unique); a second is a 409.",
            ({ req, session }) =>
                idOf(sponsorshipService.applyAsAgency(me(req), req.body as never, session)),
        ),
    );

    // ---- messages between a project's client and an agency ----
    router.get(
        "/market/projects/:id/threads",
        ...base,
        asyncHandler(async (req, res) =>
            ApiResponse.ok(res, await messagingService.threads(me(req), id(req))),
        ),
    );
    router.get(
        "/market/projects/:id/messages",
        ...base,
        asyncHandler(async (req, res) =>
            ApiResponse.ok(
                res,
                await messagingService.messages(
                    me(req),
                    id(req),
                    messagesQuerySchema.parse(req.query),
                ),
            ),
        ),
    );
    router.post(
        "/market/projects/:id/messages",
        ...base,
        validateBody(sendMessageSchema),
        command(
            "message.send",
            "A message is a new record; the key replays the stored answer.",
            ({ req, session }) =>
                idOf(messagingService.send(me(req), id(req), req.body as never, session)),
        ),
    );
    router.post(
        "/market/projects/:id/messages/read",
        ...base,
        validateBody(readThreadSchema),
        command("message.read", "Setting a counter to zero is repeatable.", ({ req, session }) =>
            messagingService.markRead(me(req), id(req), req.body as never, session),
        ),
    );
    router.patch(
        "/market/projects/:id/threads/prefs",
        ...base,
        validateBody(threadPrefsSchema),
        command("message.prefs", "Setting a flag or a note is repeatable.", ({ req, session }) =>
            messagingService.setPrefs(me(req), id(req), req.body as never, session),
        ),
    );
    router.get(
        "/market/inbox",
        ...base,
        asyncHandler(async (req, res) =>
            ApiResponse.ok(
                res,
                await messagingService.inbox(me(req), inboxQuerySchema.parse(req.query)),
            ),
        ),
    );
    router.get(
        "/market/messages/unread",
        ...base,
        asyncHandler(async (req, res) =>
            ApiResponse.ok(res, await messagingService.unread(me(req))),
        ),
    );
};
