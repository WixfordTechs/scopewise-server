import { Types } from "mongoose";
import { ForbiddenError, InvalidIdError } from "@shared/errors/app.error.js";
import { AgencyProfileModel } from "@modules/profile/models/agency-profile.model.js";
import { ClientProfileModel } from "@modules/profile/models/client-profile.model.js";
import {
    emptyVerification,
    toVerificationSummary,
    type VerificationSummary,
} from "@modules/profile/verification.read-model.js";

/**
 * Verification status for the signed-in account (M7-T07).
 *
 * An account with no profile yet is **not** an error: it simply has nothing checked, so the answer is the
 * empty summary. Returning 404 there would push a special case into every UI that shows a badge.
 *
 * Writes are M8's (vetting decides the checks); this service only reads, which is why it can serve clients
 * and agencies from one endpoint while the profiles stay separate.
 */
export class VerificationService {
    public async forUser(userId: string, roles: readonly string[]): Promise<VerificationSummary> {
        if (!Types.ObjectId.isValid(userId)) throw new InvalidIdError("userId is not a valid id");
        const id = new Types.ObjectId(userId);

        if (roles.includes("agency")) {
            const agency = await AgencyProfileModel.findOne({ userId: id }).exec();
            return toVerificationSummary(agency?.verification ?? emptyVerification);
        }
        if (roles.includes("client")) {
            const client = await ClientProfileModel.findOne({ userId: id }).exec();
            return toVerificationSummary(client?.verification ?? emptyVerification);
        }
        throw new ForbiddenError("Verification status is only available to customer accounts.");
    }
}

export const verificationService = new VerificationService();
