import { describe, expect, it } from "vitest";
import { audit_event_metadata, audit_events } from "@shared/audit/audit.events.js";
import { sanitizeMetadata } from "@shared/audit/audit.service.js";

describe("sanitizeMetadata", () => {
    it("keeps only the keys allowed for the event", () => {
        const clean = sanitizeMetadata("staff.role_changed", {
            fromRole: "support",
            toRole: "analyst",
            password: "Admin@123456",
            token: "abc",
            cookie: "x",
            authorization: "Bearer y",
        });

        expect(clean).toEqual({ fromRole: "support", toRole: "analyst" });
    });

    it("drops objects and mixed arrays, truncates long text and caps lists", () => {
        const clean = sanitizeMetadata("staff.role_changed", {
            fromRole: { nested: true },
            toRole: "x".repeat(500),
            changedFields: Array.from({ length: 50 }, (_, i) => `f${i}`),
            revokedSessions: 3,
        });

        expect(clean.fromRole).toBeUndefined();
        expect((clean.toRole as string).length).toBe(200);
        expect(clean.changedFields).toHaveLength(20);
        expect(clean.revokedSessions).toBe(3);
        expect(sanitizeMetadata("staff.role_changed", { changedFields: ["a", 1] })).toEqual({});
    });

    it("returns nothing for events without metadata keys", () => {
        expect(sanitizeMetadata("staff.password_reset_requested", { anything: "x" })).toEqual({});
    });

    it("covers the approved event set, including the additions", () => {
        expect(audit_events).toEqual(
            expect.arrayContaining([
                "staff.login_succeeded",
                "staff.login_failed",
                "staff.logout",
                "staff.logout_all_devices",
                "staff.session_revoked",
                "staff.invite_sent",
                "staff.invite_resent",
                "staff.invite_expired",
                "staff.invite_accepted",
                "staff.password_reset_requested",
                "staff.password_reset_completed",
                "staff.role_changed",
                "staff.suspended",
                "staff.reactivated",
            ]),
        );
    });

    it("never allows a secret-looking metadata key", () => {
        const keys = Object.values(audit_event_metadata).flat() as string[];
        expect(keys.filter((key) => /pass|token|cookie|secret|hash/i.test(key))).toEqual([]);
    });
});
