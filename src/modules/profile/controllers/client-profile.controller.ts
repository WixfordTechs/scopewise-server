import type { Request, Response } from "express";
import { BadRequestError, UnauthorizedError } from "@shared/errors/app.error.js";
import { ApiResponse } from "@shared/http/api-response.js";
import { clientProfileService } from "@modules/profile/services/client-profile.service.js";
import { agencyProfileService } from "@modules/profile/services/agency-profile.service.js";
import { verificationService } from "@modules/profile/services/verification.service.js";
import { portfolioService } from "@modules/profile/services/portfolio.service.js";
import { profileMediaService } from "@modules/profile/services/profile-media.service.js";
import { agencyMemberService } from "@modules/profile/services/agency-member.service.js";
import { verificationApplicationService } from "@modules/verification/services/verification-application.service.js";
import type { AttachVerificationDocumentInput } from "@modules/verification/verification.schemas.js";
import {
    clientProfileSchema,
    profileMediaPurposeSchema,
    type ChangeAgencyMemberRoleInput,
    type CreatePortfolioItemInput,
    type InviteAgencyMemberInput,
    type UpdateAgencyProfileInput,
    type UpdatePortfolioItemInput,
    type UpdateClientProfileInput,
} from "@modules/profile/profile.schemas.js";

/**
 * The caller's own marketplace profile (M7-T02).
 *
 * Ownership is implicit: the id always comes from the session, never from the URL, so there is no IDOR
 * surface to forget here (M7-T09 tests the routes that do take an id).
 */
export class ClientProfileController {
    public static get = async (req: Request, res: Response): Promise<void> => {
        if (!req.customer) throw new UnauthorizedError("Authentication required");
        const profile = await clientProfileService.get(req.customer.id, req.customer.roles);
        ApiResponse.ok(res, profile);
    };

    public static update = async (req: Request, res: Response): Promise<void> => {
        if (!req.customer) throw new UnauthorizedError("Authentication required");
        const profile = await clientProfileService.upsert(
            req.customer.id,
            req.customer.roles,
            req.body as UpdateClientProfileInput,
        );
        ApiResponse.ok(res, profile, { message: "Profile saved" });
    };

    /** Documented in the registry so the OpenAPI response shape and the code cannot drift. */
    public static readonly schema = clientProfileSchema;

    /** M7-T07: one read for both account kinds; an account without a profile is simply unverified. */
    public static verification = async (req: Request, res: Response): Promise<void> => {
        if (!req.customer) throw new UnauthorizedError("Authentication required");
        ApiResponse.ok(res, await verificationService.forUser(req.customer.id, req.customer.roles));
    };

    /** M8: the agency's own application detail (documents, review notes, decision reason). */
    public static verificationApplication = async (req: Request, res: Response): Promise<void> => {
        if (!req.customer) throw new UnauthorizedError("Authentication required");
        ApiResponse.ok(
            res,
            await verificationApplicationService.forAgency(req.customer.id, req.customer.roles),
        );
    };

    /** M7/M8: upload a file for a portfolio entry or verification evidence; returns its media id. */
    public static profileMedia = async (req: Request, res: Response): Promise<void> => {
        if (!req.customer) throw new UnauthorizedError("Authentication required");
        const purpose = profileMediaPurposeSchema.parse(String(req.params.purpose ?? ""));
        const rawName = req.header("x-file-name") ?? "";
        let filename: string;
        try {
            filename = decodeURIComponent(rawName).slice(0, 255);
        } catch {
            throw new BadRequestError("The file name could not be read.");
        }
        const media = await profileMediaService.upload(req.customer.id, req.customer.roles, {
            purpose,
            filename,
            contentType: req.header("content-type") ?? "application/octet-stream",
            bytes: Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0),
        });
        ApiResponse.ok(res, media, {
            message:
                purpose === "portfolio" ? "Portfolio file uploaded" : "Verification file uploaded",
        });
    };

    public static listPortfolio = async (req: Request, res: Response): Promise<void> => {
        if (!req.customer) throw new UnauthorizedError("Authentication required");
        ApiResponse.ok(res, await portfolioService.list(req.customer.id, req.customer.roles));
    };

    public static createPortfolio = async (req: Request, res: Response): Promise<void> => {
        if (!req.customer) throw new UnauthorizedError("Authentication required");
        const item = await portfolioService.create(
            req.customer.id,
            req.customer.roles,
            req.body as CreatePortfolioItemInput,
        );
        ApiResponse.ok(res, item, { message: "Portfolio entry added" });
    };

    public static updatePortfolio = async (req: Request, res: Response): Promise<void> => {
        if (!req.customer) throw new UnauthorizedError("Authentication required");
        const item = await portfolioService.update(
            req.customer.id,
            req.customer.roles,
            req.params.itemId as string,
            req.body as UpdatePortfolioItemInput,
        );
        ApiResponse.ok(res, item, { message: "Portfolio entry saved" });
    };

    public static removePortfolio = async (req: Request, res: Response): Promise<void> => {
        if (!req.customer) throw new UnauthorizedError("Authentication required");
        await portfolioService.remove(
            req.customer.id,
            req.customer.roles,
            req.params.itemId as string,
        );
        res.status(204).end();
    };

    /** M8: mark the agency's application ready for review (evidence must already be attached). */
    public static applyForVerification = async (req: Request, res: Response): Promise<void> => {
        if (!req.customer) throw new UnauthorizedError("Authentication required");
        const application = await verificationApplicationService.submit(
            req.customer.id,
            req.customer.roles,
        );
        ApiResponse.ok(res, application, { message: "Application submitted" });
    };

    public static attachVerificationDocument = async (
        req: Request,
        res: Response,
    ): Promise<void> => {
        if (!req.customer) throw new UnauthorizedError("Authentication required");
        const application = await verificationApplicationService.attachDocument(
            req.customer.id,
            req.customer.roles,
            req.body as AttachVerificationDocumentInput,
        );
        ApiResponse.ok(res, application, { message: "Document attached" });
    };

    public static removeVerificationDocument = async (
        req: Request,
        res: Response,
    ): Promise<void> => {
        if (!req.customer) throw new UnauthorizedError("Authentication required");
        await verificationApplicationService.removeDocument(
            req.customer.id,
            req.customer.roles,
            req.params.mediaId as string,
        );
        res.status(204).end();
    };

    public static listMembers = async (req: Request, res: Response): Promise<void> => {
        if (!req.customer) throw new UnauthorizedError("Authentication required");
        ApiResponse.ok(res, await agencyMemberService.list(req.customer.id, req.customer.roles));
    };

    public static inviteMember = async (req: Request, res: Response): Promise<void> => {
        if (!req.customer) throw new UnauthorizedError("Authentication required");
        const member = await agencyMemberService.invite(
            req.customer.id,
            req.customer.roles,
            req.body as InviteAgencyMemberInput,
        );
        ApiResponse.ok(res, member, { message: "Invitation sent" });
    };

    public static changeMemberRole = async (req: Request, res: Response): Promise<void> => {
        if (!req.customer) throw new UnauthorizedError("Authentication required");
        const member = await agencyMemberService.changeRole(
            req.customer.id,
            req.customer.roles,
            req.params.memberId as string,
            req.body as ChangeAgencyMemberRoleInput,
        );
        ApiResponse.ok(res, member, { message: "Role updated" });
    };

    public static removeMember = async (req: Request, res: Response): Promise<void> => {
        if (!req.customer) throw new UnauthorizedError("Authentication required");
        await agencyMemberService.remove(
            req.customer.id,
            req.customer.roles,
            req.params.memberId as string,
        );
        res.status(204).end();
    };

    /** The invited person's own inbox of pending invitations. */
    public static myInvitations = async (req: Request, res: Response): Promise<void> => {
        if (!req.customer) throw new UnauthorizedError("Authentication required");
        ApiResponse.ok(res, await agencyMemberService.invitationsFor(req.customer.id));
    };

    public static acceptInvitation = async (req: Request, res: Response): Promise<void> => {
        if (!req.customer) throw new UnauthorizedError("Authentication required");
        const member = await agencyMemberService.accept(
            req.customer.id,
            req.params.memberId as string,
        );
        ApiResponse.ok(res, member, { message: "Invitation accepted" });
    };

    public static declineInvitation = async (req: Request, res: Response): Promise<void> => {
        if (!req.customer) throw new UnauthorizedError("Authentication required");
        await agencyMemberService.decline(req.customer.id, req.params.memberId as string);
        res.status(204).end();
    };

    public static getAgency = async (req: Request, res: Response): Promise<void> => {
        if (!req.customer) throw new UnauthorizedError("Authentication required");
        ApiResponse.ok(res, await agencyProfileService.get(req.customer.id, req.customer.roles));
    };

    public static updateAgency = async (req: Request, res: Response): Promise<void> => {
        if (!req.customer) throw new UnauthorizedError("Authentication required");
        const profile = await agencyProfileService.upsert(
            req.customer.id,
            req.customer.roles,
            req.body as UpdateAgencyProfileInput,
        );
        ApiResponse.ok(res, profile, { message: "Agency profile saved" });
    };
}
