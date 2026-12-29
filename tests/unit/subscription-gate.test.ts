import { describe, expect, it } from "vitest";
import { subscriptionGate } from "@modules/marketplace/subscription-gate.js";

describe("subscription entitlement integrity (D4, R6-09 pending)", () => {
    it("keeps the approved launch gate open without inventing a paid entitlement", async () => {
        await expect(subscriptionGate.canBid("agency-1")).resolves.toEqual({ allowed: true });
        await expect(subscriptionGate.canQuote("agency-1")).resolves.toEqual({ allowed: true });
        await expect(subscriptionGate.status("agency-1")).resolves.toEqual({
            billingConfigured: false,
            paidEntitlement: false,
            gate: "off",
            allowed: true,
            basis: "D4",
            reason: expect.stringMatching(/billing is not connected/i),
        });
    });
});
