import { describe, expect, it } from "vitest";
import {
    emptyVerification,
    toVerificationSummary,
    verification_check_labels,
} from "@modules/profile/verification.read-model.js";
import { verification_checks } from "@modules/profile/models/client-profile.model.js";

/**
 * Verification read model (M7-T07).
 *
 * These are pure derivations, so they are unit-tested rather than round-tripped through HTTP: the point
 * is that every surface (own Settings page, profile card, and later the admin vetting drawer) reads the
 * same seven keys and the same words, and that nothing here pretends to decide policy.
 */

describe("verification read model (M7-T07)", () => {
    it("describes all seven checks in the prototype's order with its labels", () => {
        const summary = toVerificationSummary(emptyVerification);

        expect(summary.checks.map((check) => check.key)).toEqual([...verification_checks]);
        expect(summary.checks.map((check) => check.label)).toEqual([
            "Business identity",
            "Team info",
            "Portfolio",
            "Stack & domain",
            "Client references",
            "Rates",
            "Platform review",
        ]);
        expect(summary.total).toBe(7);
        expect(summary.completed).toBe(0);
        expect(summary.status).toBe("not_started");
        expect(summary.statusLabel).toBe("Not started");
        expect(summary.tier).toBe("listed");
    });

    it("gives an account with nothing checked a next step instead of an empty screen", () => {
        const summary = toVerificationSummary(emptyVerification);

        expect(summary.nextStep).toMatchObject({
            key: "identity",
            state: 0,
            stateLabel: "Not started",
        });
        expect(summary.pending).toHaveLength(7);
    });

    it("counts passed checks, keeps pending in check order, and picks the first one as next", () => {
        const summary = toVerificationSummary({
            status: "in_review",
            tier: "listed",
            checks: {
                identity: 1,
                team: 1,
                portfolio: 2,
                stack: 1,
                refs: 0,
                rates: 0,
                review: 0,
            },
        });

        expect(summary.completed).toBe(3);
        expect(summary.pending.map((check) => check.key)).toEqual([
            "portfolio",
            "refs",
            "rates",
            "review",
        ]);
        // Submitted-and-waiting is not "done", so it becomes the next thing to look at.
        expect(summary.nextStep).toMatchObject({ key: "portfolio", stateLabel: "In review" });
        expect(summary.statusLabel).toBe("In review");
    });

    it("has no next step when everything has passed", () => {
        const summary = toVerificationSummary({
            status: "verified",
            tier: "verified",
            checks: {
                identity: 1,
                team: 1,
                portfolio: 1,
                stack: 1,
                refs: 1,
                rates: 1,
                review: 1,
            },
            submittedAt: new Date("2026-12-01T00:00:00.000Z"),
            reviewedAt: new Date("2026-12-05T00:00:00.000Z"),
        });

        expect(summary.nextStep).toBeNull();
        expect(summary.pending).toHaveLength(0);
        expect(summary.completed).toBe(7);
        expect(summary.submittedAt).toBe("2026-12-01T00:00:00.000Z");
        expect(summary.reviewedAt).toBe("2026-12-05T00:00:00.000Z");
    });

    it("covers every approved check key with a label, so no surface has to invent one", () => {
        for (const key of verification_checks) {
            expect(verification_check_labels[key]).toBeTruthy();
        }
        expect(Object.keys(verification_check_labels).sort()).toEqual(
            [...verification_checks].sort(),
        );
    });
});
