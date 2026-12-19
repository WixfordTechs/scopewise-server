import type { ClientSession } from "mongoose";
import { Router, type Request } from "express";
import { asyncHandler } from "@utils/async.handler.js";
import { validateBody } from "@middleware/validate.middleware.js";
import { ApiResponse } from "@shared/http/api-response.js";
import { UnauthorizedError } from "@shared/errors/app.error.js";
import { idempotentCommand } from "@shared/idempotency/idempotent-command.js";
import { requireBff } from "@modules/staff-auth/middleware/staff-bff.middleware.js";
import {
    authenticateStaff,
    requirePermission,
} from "@modules/staff-auth/middleware/staff-authenticate.middleware.js";
import {
    campaignReasonSchema,
    emptyBodySchema,
    hideBidSchema,
    projectReasonSchema,
    resolveFlagSchema,
    type ProjectReasonInput,
    type ResolveFlagInput,
} from "@modules/marketplace/marketplace.schemas.js";
import type { HideReason } from "@modules/marketplace/marketplace.constants.js";
import { marketplaceModerationService as moderation } from "@modules/marketplace/services/marketplace-moderation.service.js";
import { sponsorshipService as sponsorship } from "@modules/marketplace/services/sponsorship.service.js";

/**
 * Marketplace moderation (`moderate`: admin, support) and sponsorship (`sponsor`: admin) routes, P6.
 * Every mutation is an idempotent command: a retry replays the stored answer and never applies a hold twice.
 */
const staffOf = (req: Request): NonNullable<Request["staff"]> => {
    if (!req.staff) throw new UnauthorizedError("Authentication required");
    return req.staff;
};
const param = (req: Request, name: string): string => String(req.params[name] ?? "");

export const createMarketplaceRouter = (): Router => {
    const router = Router();
    const moderate = [requireBff(), authenticateStaff(), requirePermission("moderate")];
    const sponsor = [requireBff(), authenticateStaff(), requirePermission("sponsor")];

    const command = <T>(
        operationId: string,
        domainGuard: string,
        refType: string,
        message: string,
        run: (ctx: { req: Request; session: ClientSession }) => Promise<T>,
    ) =>
        idempotentCommand(
            { operationId, retentionClass: "standard", domainGuard },
            async ({ req, session }) => ({
                status: 200,
                message,
                data: await run({ req, session }),
                resourceRef: { type: refType, id: param(req, "id") },
            }),
        );

    router.get(
        "/marketplace/moderation",
        ...moderate,
        asyncHandler(async (_req, res) => {
            ApiResponse.ok(res, await moderation.snapshot());
        }),
    );

    router.get(
        "/marketplace/flags/:id/thread",
        ...moderate,
        asyncHandler(async (req, res) =>
            ApiResponse.ok(res, await moderation.flagThread(staffOf(req), param(req, "id"))),
        ),
    );

    router.post(
        "/marketplace/flags/:id/resolve",
        ...moderate,
        validateBody(resolveFlagSchema),
        command(
            "marketplace.flag.resolve",
            "A flag resolves once; the guarded update refuses a second resolution.",
            "flag",
            "Flag resolved",
            ({ req, session }) => {
                const body = req.body as ResolveFlagInput;
                return moderation.resolveFlag(
                    staffOf(req),
                    param(req, "id"),
                    body.action,
                    body.reason,
                    session,
                );
            },
        ),
    );
    router.post(
        "/marketplace/projects/:id/hold",
        ...moderate,
        validateBody(projectReasonSchema),
        command(
            "marketplace.project.hold",
            "Only a published project moves to held; a repeat finds it held and is refused.",
            "project",
            "Project held",
            ({ req, session }) =>
                moderation.holdProject(
                    staffOf(req),
                    param(req, "id"),
                    (req.body as ProjectReasonInput).reason,
                    session,
                ),
        ),
    );
    router.post(
        "/marketplace/projects/:id/release",
        ...moderate,
        validateBody(emptyBodySchema),
        command(
            "marketplace.project.release",
            "Only a held project is released.",
            "project",
            "Project released",
            ({ req, session }) =>
                moderation.releaseProject(staffOf(req), param(req, "id"), session),
        ),
    );
    router.post(
        "/marketplace/projects/:id/remove",
        ...moderate,
        validateBody(projectReasonSchema),
        command(
            "marketplace.project.remove",
            "Removal is final; a repeat finds it removed and is refused.",
            "project",
            "Project removed",
            ({ req, session }) =>
                moderation.removeProject(
                    staffOf(req),
                    param(req, "id"),
                    (req.body as ProjectReasonInput).reason,
                    session,
                ),
        ),
    );
    router.post(
        "/marketplace/bids/:id/hide",
        ...moderate,
        validateBody(hideBidSchema),
        command(
            "marketplace.bid.hide",
            "Only a submitted or shortlisted bid is hidden.",
            "bid",
            "Bid hidden",
            ({ req, session }) =>
                moderation.hideBid(
                    staffOf(req),
                    param(req, "id"),
                    (req.body as { reason: HideReason }).reason,
                    session,
                ),
        ),
    );
    router.post(
        "/marketplace/bids/:id/restore",
        ...moderate,
        validateBody(emptyBodySchema),
        command(
            "marketplace.bid.restore",
            "Only a hidden bid is restored.",
            "bid",
            "Bid restored",
            ({ req, session }) => moderation.restoreBid(staffOf(req), param(req, "id"), session),
        ),
    );
    router.post(
        "/marketplace/bids/:id/remove",
        ...moderate,
        validateBody(emptyBodySchema),
        command(
            "marketplace.bid.remove",
            "Only a hidden bid is removed; removal is final.",
            "bid",
            "Bid removed",
            ({ req, session }) => moderation.removeBid(staffOf(req), param(req, "id"), session),
        ),
    );

    router.get(
        "/sponsorship",
        ...sponsor,
        asyncHandler(async (_req, res) => {
            ApiResponse.ok(res, await sponsorship.snapshot());
        }),
    );
    router.post(
        "/sponsorship/campaigns/:id/approve",
        ...sponsor,
        validateBody(emptyBodySchema),
        command(
            "sponsorship.approve",
            "Only a pending campaign is approved.",
            "campaign",
            "Campaign approved",
            ({ req, session }) => sponsorship.approve(staffOf(req), param(req, "id"), session),
        ),
    );
    router.post(
        "/sponsorship/campaigns/:id/reject",
        ...sponsor,
        validateBody(campaignReasonSchema),
        command(
            "sponsorship.reject",
            "Only a pending campaign is rejected; final.",
            "campaign",
            "Campaign rejected",
            ({ req, session }) =>
                sponsorship.reject(
                    staffOf(req),
                    param(req, "id"),
                    (req.body as { reason: string }).reason,
                    session,
                ),
        ),
    );
    router.post(
        "/sponsorship/campaigns/:id/stop",
        ...sponsor,
        validateBody(campaignReasonSchema),
        command(
            "sponsorship.stop",
            "Only an active campaign is stopped; final.",
            "campaign",
            "Campaign stopped",
            ({ req, session }) =>
                sponsorship.stop(
                    staffOf(req),
                    param(req, "id"),
                    (req.body as { reason: string }).reason,
                    session,
                ),
        ),
    );

    return router;
};
