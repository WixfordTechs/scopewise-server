import { describe, expect, it } from "vitest";
import {
    defaultRules,
    evaluateEligibility,
    evaluateRule,
} from "@modules/verification/eligibility.js";
import { eligibility_keys } from "@modules/verification/verification.constants.js";

/**
 * The eligibility rules as a pure function (M8-T06).
 *
 * These tests pin the three claims that matter: **Listed cannot bid** (X-AUTH-03 (2)), a `block` rule blocks
 * only when the signal actually says the agency does not match, and a signal nobody measured becomes a warning
 * instead of a silent pass or an unfair block.
 */

const base = {
    tier: "verified" as const,
    suspended: false,
    affiliated: null,
    rules: defaultRules(),
    signals: {},
};

const allSatisfied = Object.fromEntries(eligibility_keys.map((key) => [key, { satisfied: true }]));

describe("eligibility evaluation", () => {
    it("blocks a Listed agency and allows a Verified one", () => {
        const listed = evaluateEligibility({ ...base, tier: "listed" });
        expect(listed.canBid).toBe(false);
        expect(listed.blocks[0]?.reason).toMatch(/Listed/);

        const verified = evaluateEligibility({ ...base, signals: allSatisfied });
        expect(verified.canBid).toBe(true);
        expect(verified.canBePaidOut).toBe(true);
    });

    it("blocks a suspended agency even when its tier is Proven", () => {
        const decision = evaluateEligibility({
            ...base,
            tier: "proven",
            suspended: true,
            signals: allSatisfied,
        });
        expect(decision.canBid).toBe(false);
        expect(decision.canBePaidOut).toBe(false);
        expect(decision.blocks[0]?.reason).toMatch(/suspended/i);
    });

    it("treats an unmeasured signal as a warning, never as a pass or a block", () => {
        const decision = evaluateEligibility({ ...base, signals: { stack: { satisfied: false } } });
        // `stack` defaults to warn, so the mismatch warns and bidding stays allowed.
        expect(decision.canBid).toBe(true);
        expect(decision.warnings.map((finding) => finding.key)).toContain("stack");

        const unmeasured = evaluateEligibility({ ...base, signals: {} });
        expect(unmeasured.canBid).toBe(true);
        expect(unmeasured.warnings).toHaveLength(eligibility_keys.length);
        expect(unmeasured.warnings[0]?.reason).toMatch(/not been measured/);
    });

    it("lets a `block` rule block only when the signal says it does not match", () => {
        const blocked = evaluateEligibility({
            ...base,
            rules: { ...defaultRules(), budget: "block" },
            signals: { budget: { satisfied: false } },
        });
        expect(blocked.canBid).toBe(false);
        expect(blocked.blocks.map((finding) => finding.key)).toContain("budget");

        const matched = evaluateEligibility({
            ...base,
            rules: { ...defaultRules(), budget: "block" },
            signals: { budget: { satisfied: true } },
        });
        expect(matched.canBid).toBe(true);
    });

    it("reports a switched-off rule as skipped, not as satisfied", () => {
        const finding = evaluateRule("fit", "off", { satisfied: false });
        expect(finding.outcome).toBe("skipped");

        const decision = evaluateEligibility({
            ...base,
            rules: { ...defaultRules(), fit: "off" },
            signals: { fit: { satisfied: false } },
        });
        expect(decision.canBid).toBe(true);
        expect(decision.findings.find((item) => item.key === "fit")?.outcome).toBe("skipped");
    });

    it("warns about affiliation without inventing a disqualification", () => {
        const decision = evaluateEligibility({ ...base, affiliated: true, signals: allSatisfied });
        expect(decision.canBid).toBe(true);
        expect(decision.warnings.map((finding) => finding.key)).toContain("affiliation");
    });

    it("keeps payout eligibility tied to the tier, not to the marketplace rules", () => {
        const listed = evaluateEligibility({ ...base, tier: "listed", signals: allSatisfied });
        expect(listed.canBePaidOut).toBe(false);
        const blockedByRule = evaluateEligibility({
            ...base,
            rules: { ...defaultRules(), fit: "block" },
            signals: { fit: { satisfied: false } },
        });
        expect(blockedByRule.canBid).toBe(false);
        expect(blockedByRule.canBePaidOut).toBe(true);
    });
});
