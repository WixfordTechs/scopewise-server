import { Types } from "mongoose";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AuditEventModel } from "@shared/audit/audit.model.js";
import { eligibilityService } from "@modules/verification/services/eligibility.service.js";
import { verificationApplicationService } from "@modules/verification/services/verification-application.service.js";
import { verificationQueueService } from "@modules/verification/services/verification-queue.service.js";
import { VerificationApplicationModel } from "@modules/verification/models/verification-application.model.js";
import { VerificationRuleModel } from "@modules/verification/models/verification-rule.model.js";
import { verification_checks } from "@modules/profile/models/client-profile.model.js";
import { connectIsolatedDb } from "./helpers.js";

/**
 * Eligibility against a real database (M8-T06).
 *
 * The unit test proves the logic; this one proves the *wiring*: the tier stored on the application and the six
 * rules staff actually changed are what decide whether an agency may bid. That is the contract M10/M11 will
 * call, so it is worth testing through the real collections rather than a stub.
 */

let cleanup: () => Promise<void>;
let sequence = 0;

beforeAll(async () => {
    cleanup = await connectIsolatedDb("eligibility");
    await Promise.all([
        AuditEventModel.init(),
        VerificationApplicationModel.init(),
        VerificationRuleModel.init(),
    ]);
});

afterAll(async () => {
    await cleanup();
});

const agency = (): Types.ObjectId => {
    sequence += 1;
    return new Types.ObjectId();
};

const allPassed = Object.fromEntries(verification_checks.map((key) => [key, 1])) as Record<
    string,
    0 | 1 | 2
>;

const seedApplication = async (
    agencyUserId: Types.ObjectId,
    tier: "listed" | "verified" | "proven",
    status: "new" | "review" | "verified" | "rejected" | "more" = "review",
    suspended = false,
) =>
    VerificationApplicationModel.create({
        agencyUserId,
        status,
        tier,
        checks: allPassed,
        checkMeta: {},
        documents: [],
        references:
            tier === "proven" ? [{ name: "Rina", status: "verified", addedAt: new Date() }] : [],
        affiliated: false,
        version: 1,
        submittedAt: new Date(),
        createdAt: new Date(),
        updatedAt: new Date(),
        suspended,
    });

describe("eligibility service (M8-T06)", () => {
    it("answers Listed for an agency that never applied, without throwing", async () => {
        const decision = await eligibilityService.forAgency(agency().toString());

        expect(decision.canBid).toBe(false);
        expect(decision.canBePaidOut).toBe(false);
        expect(decision.blocks[0]?.key).toBe("tier");
    });

    it("never lets an agency bid without a recorded approval, whatever state the application is in (P5 boundary)", async () => {
        for (const status of ["new", "review", "more", "rejected"] as const) {
            const id = agency();
            await seedApplication(id, "listed", status);
            const decision = await eligibilityService.forAgency(id.toString());
            expect(decision.canBid, status).toBe(false);
            expect(decision.canBePaidOut, status).toBe(false);
            expect((await eligibilityService.canBid(id.toString())).allowed, status).toBe(false);
        }
    });

    it("allows a verified agency to bid and be paid out", async () => {
        const id = agency();
        await seedApplication(id, "verified", "verified");

        const decision = await eligibilityService.forAgency(id.toString());
        expect(decision.canBid).toBe(true);
        expect(decision.canBePaidOut).toBe(true);
        expect(decision.findings.find((finding) => finding.key === "tier")?.outcome).toBe(
            "allowed",
        );
    });

    it("reports Proven as eligible with its own reason, and keeps a suspension blocking", async () => {
        const proven = agency();
        await seedApplication(proven, "proven", "verified");
        const allowed = await eligibilityService.forAgency(proven.toString());
        expect(allowed.canBid).toBe(true);
        expect(allowed.findings[0]?.reason).toMatch(/Proven/);

        const suspended = agency();
        await seedApplication(suspended, "proven", "rejected", true);
        const blocked = await eligibilityService.forAgency(suspended.toString());
        expect(blocked.canBid).toBe(false);
        expect(blocked.canBePaidOut).toBe(false);
    });

    it("changes the answer when staff change a rule, because the rule is data and not code", async () => {
        const id = agency();
        await seedApplication(id, "verified", "verified");

        const staffId = new Types.ObjectId().toString();
        const before = await eligibilityService.forAgency(id.toString(), {
            budget: { satisfied: false },
        });
        expect(before.canBid).toBe(true);
        expect(before.warnings.map((finding) => finding.key)).toContain("budget");

        const set = await verificationQueueService.setRule("budget", staffId, {
            version: 1,
            mode: "block",
        });
        expect(set.mode).toBe("block");

        const after = await eligibilityService.forAgency(id.toString(), {
            budget: { satisfied: false },
        });
        expect(after.canBid).toBe(false);
        expect(after.blocks.map((finding) => finding.key)).toContain("budget");

        // And back off again: a rule nobody measures stops affecting the answer.
        await verificationQueueService.setRule("budget", staffId, {
            version: set.version,
            mode: "off",
        });
        const off = await eligibilityService.forAgency(id.toString(), {
            budget: { satisfied: false },
        });
        expect(off.canBid).toBe(true);
        expect(off.findings.find((finding) => finding.key === "budget")?.outcome).toBe("skipped");
    });

    it("uses the tier that the state machine granted, not a value the caller supplies", async () => {
        const id = agency();
        const application = await seedApplication(id, "listed", "review");

        const staffId = new Types.ObjectId().toString();
        const decided = await verificationApplicationService.decide(
            application._id.toString(),
            staffId,
            { version: application.version, decision: "approve" },
        );
        expect(decided.tier).toBe("verified");

        const decision = await eligibilityService.forAgency(id.toString());
        expect(decision.canBid).toBe(true);
    });

    it("offers a one-line answer for callers that only gate a button", async () => {
        const id = agency();
        await seedApplication(id, "listed", "new");

        const result = await eligibilityService.canBid(id.toString());
        expect(result.allowed).toBe(false);
        expect(result.reasons[0]).toMatch(/Listed/);
    });
});
