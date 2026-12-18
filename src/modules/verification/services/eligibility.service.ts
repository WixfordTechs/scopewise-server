import { Types } from "mongoose";
import { InvalidIdError, NotFoundError } from "@shared/errors/app.error.js";
import { VerificationApplicationModel } from "@modules/verification/models/verification-application.model.js";
import {
    evaluateEligibility,
    type EligibilityDecision,
    type EligibilityInput,
    type EligibilitySignal,
} from "@modules/verification/eligibility.js";
import {
    eligibility_keys,
    type EligibilityKey,
} from "@modules/verification/verification.constants.js";
import { verificationQueueService } from "@modules/verification/services/verification-queue.service.js";

/**
 * The eligibility answer other modules ask for (M8-T06).
 *
 * M10 (marketplace lists) and M11 (bid creation) will call this instead of re-deriving the rules, so there is
 * exactly one place that knows what "Listed" means for bidding and what a `block` rule does. The signals arrive
 * from the caller because only the marketplace knows a fit score; this service owns the policy and the data.
 */
export class EligibilityService {
    constructor(
        private readonly rules: {
            rules(): Promise<{
                rules: readonly { key: EligibilityKey; mode: "block" | "warn" | "off" }[];
            }>;
        } = verificationQueueService,
    ) {}

    /**
     * `null` means the agency has never applied, which is not an error: it is simply Listed (nothing verified),
     * and the answer says so instead of throwing and forcing every caller to special-case it.
     */
    public async forAgency(
        agencyUserId: string,
        signals: Partial<Record<EligibilityKey, EligibilitySignal>> = {},
    ): Promise<EligibilityDecision> {
        if (!Types.ObjectId.isValid(agencyUserId)) {
            throw new InvalidIdError("agencyUserId is not a valid id");
        }
        const application = await VerificationApplicationModel.findOne({
            agencyUserId: new Types.ObjectId(agencyUserId),
        })
            .sort({ createdAt: -1 })
            .exec();

        const configured = await this.rules.rules();
        const rules = Object.fromEntries(
            eligibility_keys.map((key) => {
                const row = configured.rules.find((rule) => rule.key === key);
                return [key, row?.mode ?? "warn"];
            }),
        ) as EligibilityInput["rules"];

        return evaluateEligibility({
            tier: application?.tier ?? "listed",
            suspended: application?.suspended ?? false,
            affiliated: application?.affiliated ?? null,
            rules,
            signals,
        });
    }

    /** Convenience for a caller that only needs to know whether bidding is allowed right now. */
    public async canBid(
        agencyUserId: string,
    ): Promise<{ allowed: boolean; reasons: readonly string[] }> {
        const decision = await this.forAgency(agencyUserId);
        return {
            allowed: decision.canBid,
            reasons: decision.blocks.map((finding) => finding.reason),
        };
    }

    /** A stalled lookup should be a 404 rather than a silent "Listed" when the caller needs a real application. */
    public async requireApplication(agencyUserId: string): Promise<void> {
        const exists = await VerificationApplicationModel.exists({
            agencyUserId: new Types.ObjectId(agencyUserId),
        });
        if (!exists) {
            throw new NotFoundError("That agency has not applied for verification.");
        }
    }
}

export const eligibilityService = new EligibilityService();
