import { describe, expect, it } from "vitest";
import {
    demo_bdt,
    demo_fee_percent,
    demo_fee_versions,
    demo_invoice,
} from "@modules/money/demo-finance.constants.js";
import { fee_units, revenue_streams } from "@modules/money/money.constants.js";

describe("canonical DEMO financial placeholders (N-DEF-02, N-FIN-05)", () => {
    it("keeps the owner-visible demo fee values in one source", () => {
        expect(demo_fee_versions).toEqual({
            transaction: { kind: "percent", value: 500 },
            subscription: { kind: "fixed", value: 100_000 },
            sponsorship: { kind: "fixed", value: 500_000 },
            introduction: { kind: "fixed", value: 200_000 },
        });
        expect(revenue_streams.map((category) => fee_units[category])).toEqual([
            "per month",
            "per campaign",
            "per introduction",
            "of each released milestone",
        ]);
        expect(demo_fee_percent(demo_fee_versions.transaction.value)).toBe("5%");
        expect(demo_bdt(demo_fee_versions.subscription.value)).toBe("৳1,000");
        expect(demo_bdt(demo_fee_versions.sponsorship.value)).toBe("৳5,000");
        expect(demo_bdt(demo_fee_versions.introduction.value)).toBe("৳2,000");
    });

    it("keeps the DEMO invoice placeholders explicit", () => {
        expect(demo_invoice).toEqual({
            issuer: "ScopeWise (DEMO)",
            bin: "DEMO-BIN-0000000000",
            vatRateBps: 1500,
            vatLabel: "15% VAT (DEMO)",
            retentionYears: 6,
        });
    });
});
