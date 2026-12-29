import { describe, expect, it } from "vitest";
import { account_kind, ledger_accounts } from "@modules/money/money.constants.js";
import { party_ledger_accounts } from "@modules/money/services/ledger.service.js";

/**
 * The approved funds-holding model (D-M14-01, owner 2026-12-29, option A, conditional).
 *
 * The partner — not a ScopeWise-owned account — holds and moves client money, and ScopeWise keeps its
 * internal ledger. These assertions pin the chart-of-accounts side of that model so a later change cannot
 * quietly introduce a ScopeWise cash account or rename the partner's cash line. No money moves here.
 */
describe("funds-holding model — chart of accounts (D-M14-01 option A)", () => {
    it("keeps exactly one cash asset, and it is the partner's", () => {
        const assets = ledger_accounts.filter((account) => account_kind[account] === "asset");
        expect(assets).toEqual(["partner_cash"]);
        expect(account_kind.partner_cash).toBe("asset");
    });

    it("has no ScopeWise-owned cash or client-money account", () => {
        for (const account of ledger_accounts) {
            expect(account).not.toMatch(/scope|platform_cash|own_account|escrow/i);
        }
    });

    it("records client money as a liability owed to a named party, never as revenue", () => {
        expect(account_kind.client_held).toBe("liability");
        expect(party_ledger_accounts).toContain("client_held");
        expect(account_kind.agency_owed).toBe("liability");
        expect(party_ledger_accounts).toContain("agency_owed");
        // Revenue accounts are only the four platform streams; client money is never one of them.
        const revenue = ledger_accounts.filter((account) => account_kind[account] === "revenue");
        expect(revenue).toEqual([
            "revenue_subscription",
            "revenue_sponsorship",
            "revenue_introduction",
            "revenue_transaction",
        ]);
    });
});
