import { describe, expect, it } from "vitest";
import {
    notificationCategoryForKind,
    notification_categories,
} from "@modules/notifications/services/notification-preference.service.js";

describe("notification preference categories (R3-08 / N-NOT-03)", () => {
    it("maps messages, bids and delivery updates to their optional categories", () => {
        expect(notificationCategoryForKind("message")).toBe("messages");
        for (const kind of [
            "market.bid_received",
            "market.bid_revised",
            "market.bid_closed",
            "market.bid_shortlisted",
            "market.bid_rejected",
            "market.connected",
            "market.hired",
        ]) {
            expect(notificationCategoryForKind(kind)).toBe("bids");
        }
        for (const kind of [
            "market.plan_proposed",
            "market.plan_accepted",
            "market.milestone_submitted",
            "market.changes_requested",
            "market.project_cancelled",
            "market.agreement_accepted",
            "market.agreement_locked",
            "delivery.change_nudged",
        ]) {
            expect(notificationCategoryForKind(kind)).toBe("delivery");
        }
    });

    it("keeps payments, disputes, moderation, account and unknown kinds always on", () => {
        for (const kind of [
            "money.review_reminder",
            "money.released",
            "dispute.opened",
            "dispute.decided",
            "review.published",
            "marketplace.warning",
            "marketplace.bid_hidden",
            "verification.decided",
            "sponsorship.approved",
            "consultation.booked",
            "future.kind_without_a_mapping",
        ]) {
            expect(notificationCategoryForKind(kind)).toBeNull();
        }
        expect(notification_categories).toEqual(["messages", "bids", "delivery"]);
    });
});
