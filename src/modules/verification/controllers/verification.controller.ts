import type { Request, Response } from "express";
import { UnauthorizedError, InvalidIdError } from "@shared/errors/app.error.js";
import { ApiResponse } from "@shared/http/api-response.js";
import { verificationApplicationService } from "@modules/verification/services/verification-application.service.js";
import { verificationQueueService } from "@modules/verification/services/verification-queue.service.js";
import {
    eligibility_keys,
    type EligibilityKey,
} from "@modules/verification/verification.constants.js";
import type { VerificationQueueQuery } from "@modules/verification/verification.staff.schemas.js";
import type {
    AddVerificationReferenceInput,
    ReviewVerificationDocumentInput,
    SetReferenceStatusBody,
    SetVerificationChecksInput,
    VerificationDecisionInput,
} from "@modules/verification/verification.schemas.js";
import type { SetEligibilityRuleInput } from "@modules/verification/verification.staff.schemas.js";

/**
 * Staff vetting endpoints (M8-T05).
 *
 * Thin on purpose: every rule is in a service, so the route layer only turns a request into arguments and the
 * result into a response. The permission (`vet`) is enforced by the router, and the idempotency and audit
 * declarations live in the endpoint registry, which its unit tests check.
 */
export class VerificationController {
    public static list = async (req: Request, res: Response): Promise<void> => {
        const result = await verificationQueueService.list(
            req.query as unknown as VerificationQueueQuery,
        );
        ApiResponse.ok(res, result);
    };

    public static summary = async (_req: Request, res: Response): Promise<void> => {
        ApiResponse.ok(res, await verificationQueueService.summary());
    };

    public static detail = async (req: Request, res: Response): Promise<void> => {
        ApiResponse.ok(res, await verificationQueueService.detail(idOf(req.params.applicationId)));
    };

    public static setChecks = async (req: Request, res: Response): Promise<void> => {
        if (!req.staff) throw new UnauthorizedError("Authentication required");
        const application = await verificationApplicationService.setChecks(
            idOf(req.params.applicationId),
            req.staff.id,
            req.body as SetVerificationChecksInput,
        );
        ApiResponse.ok(res, application, { message: "Checks updated" });
    };

    public static decide = async (req: Request, res: Response): Promise<void> => {
        if (!req.staff) throw new UnauthorizedError("Authentication required");
        const application = await verificationApplicationService.decide(
            idOf(req.params.applicationId),
            req.staff.id,
            req.body as VerificationDecisionInput,
        );
        ApiResponse.ok(res, application, { message: "Decision recorded" });
    };

    public static addNote = async (req: Request, res: Response): Promise<void> => {
        if (!req.staff) throw new UnauthorizedError("Authentication required");
        const note = await verificationQueueService.addNote(
            idOf(req.params.applicationId),
            req.staff.id,
            (req.body as { text: string }).text,
        );
        ApiResponse.ok(res, note, { message: "Note added" });
    };

    public static notes = async (req: Request, res: Response): Promise<void> => {
        ApiResponse.ok(res, {
            notes: await verificationQueueService.notes(idOf(req.params.applicationId)),
        });
    };

    public static addReference = async (req: Request, res: Response): Promise<void> => {
        if (!req.staff) throw new UnauthorizedError("Authentication required");
        const application = await verificationApplicationService.addReference(
            idOf(req.params.applicationId),
            req.staff.id,
            req.body as AddVerificationReferenceInput,
        );
        ApiResponse.ok(res, application, { message: "Reference added" });
    };

    public static setReferenceStatus = async (req: Request, res: Response): Promise<void> => {
        if (!req.staff) throw new UnauthorizedError("Authentication required");
        const index = Number(req.params.index);
        if (!Number.isInteger(index) || index < 0) {
            throw new InvalidIdError("That reference does not exist on this application.");
        }
        const application = await verificationApplicationService.setReferenceStatus(
            idOf(req.params.applicationId),
            req.staff.id,
            { ...(req.body as SetReferenceStatusBody), index },
        );
        ApiResponse.ok(res, application, { message: "Reference updated" });
    };

    public static reviewDocument = async (req: Request, res: Response): Promise<void> => {
        if (!req.staff) throw new UnauthorizedError("Authentication required");
        const application = await verificationApplicationService.reviewDocument(
            idOf(req.params.applicationId),
            req.staff.id,
            req.body as ReviewVerificationDocumentInput,
        );
        ApiResponse.ok(res, application, { message: "Document reviewed" });
    };

    public static rules = async (_req: Request, res: Response): Promise<void> => {
        ApiResponse.ok(res, await verificationQueueService.rules());
    };

    public static setRule = async (req: Request, res: Response): Promise<void> => {
        if (!req.staff) throw new UnauthorizedError("Authentication required");
        const key = String(req.params.key ?? "");
        if (!(eligibility_keys as readonly string[]).includes(key)) {
            throw new InvalidIdError("That eligibility rule does not exist.");
        }
        ApiResponse.ok(
            res,
            await verificationQueueService.setRule(
                key as EligibilityKey,
                req.staff.id,
                req.body as SetEligibilityRuleInput,
            ),
            { message: "Rule updated" },
        );
    };
}

const idOf = (value: unknown): string => {
    if (typeof value !== "string" || value === "") {
        throw new InvalidIdError("applicationId is required");
    }
    return value;
};
