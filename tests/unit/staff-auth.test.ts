import { describe, expect, it } from "vitest";
import { envSchema } from "@config/env/schema.js";
import {
    hasPermission,
    role_permissions,
    staff_permissions,
    staff_roles,
} from "@modules/staff-auth/constants/staff-auth.constants.js";
import {
    isStaffEmailAllowed,
    normalizeEmail,
} from "@modules/staff-auth/services/staff-email.policy.js";
import {
    hashPassword,
    passwordPolicyIssues,
    verifyAgainstDummy,
    verifyPassword,
} from "@modules/staff-auth/services/password.service.js";
import { hashToken, issueToken } from "@modules/staff-auth/services/token.service.js";

describe("password policy", () => {
    it("accepts a strong password", () => {
        expect(passwordPolicyIssues("Admin@123456")).toEqual([]);
    });

    it.each([
        ["Short1a", /at least 10/],
        ["alllowercase123", /upper-case/],
        ["ALLUPPERCASE123", /lower-case/],
        ["NoDigitsHereAtAll", /digit/],
        [`Aa1${"x".repeat(130)}`, /at most 128/],
    ])("rejects %s", (password, message) => {
        expect(passwordPolicyIssues(password).join(" ")).toMatch(message);
    });
});

describe("password hashing", () => {
    it("hashes with Argon2id and verifies only the right password", async () => {
        const stored = await hashPassword("Admin@123456");

        expect(stored).toMatch(/^\$argon2id\$v=19\$m=19456,t=2,p=1\$/);
        expect(await verifyPassword(stored, "Admin@123456")).toBe(true);
        expect(await verifyPassword(stored, "Admin@1234567")).toBe(false);
    });

    it("salts every hash", async () => {
        expect(await hashPassword("Admin@123456")).not.toBe(await hashPassword("Admin@123456"));
    });

    it("treats a malformed stored hash as a failed check", async () => {
        expect(await verifyPassword("not-a-hash", "Admin@123456")).toBe(false);
    });

    it("runs a dummy verification that always fails", async () => {
        expect(await verifyAgainstDummy("Admin@123456")).toBe(false);
    });
});

describe("opaque tokens", () => {
    it("issues 256-bit URL-safe tokens and stores only their SHA-256", () => {
        const { token, tokenHash } = issueToken();

        expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
        expect(tokenHash).toMatch(/^[0-9a-f]{64}$/);
        expect(hashToken(token)).toBe(tokenHash);
        expect(tokenHash).not.toContain(token);
    });

    it("never repeats", () => {
        expect(issueToken().token).not.toBe(issueToken().token);
    });
});

describe("role permissions", () => {
    it("defines exactly the four roles and thirteen permissions", () => {
        expect([...staff_roles]).toEqual(["admin", "analyst", "finance", "support"]);
        expect(staff_permissions).toHaveLength(13);
    });

    it("gives admin everything", () => {
        for (const permission of staff_permissions) {
            expect(hasPermission("admin", permission)).toBe(true);
        }
    });

    it("keeps payouts, approve, audit and staff admin-only", () => {
        for (const permission of ["payouts", "approve", "audit", "staff"] as const) {
            for (const role of staff_roles.filter((r) => r !== "admin")) {
                expect(hasPermission(role, permission)).toBe(false);
            }
        }
    });

    it("maps the other roles as approved", () => {
        expect(role_permissions.analyst).toEqual(["review", "vet", "library"]);
        expect(role_permissions.finance).toEqual(["revenue"]);
        expect(role_permissions.support).toEqual(["moderate", "crm"]);
    });
});

describe("staff email policy", () => {
    it("normalizes case and whitespace", () => {
        expect(normalizeEmail("  Admin.Wixford@Gmail.Test ")).toBe("admin.wixford@gmail.test");
    });

    it("accepts any email outside production", () => {
        expect(
            isStaffEmailAllowed("a@anything.io", { isProduction: false, allowedDomains: [] }),
        ).toBe(true);
    });

    it("accepts only listed domains in production, case-insensitively", () => {
        const config = { isProduction: true, allowedDomains: ["ScopeWise.app"] };

        expect(isStaffEmailAllowed("a@scopewise.app", config)).toBe(true);
        expect(isStaffEmailAllowed("A@SCOPEWISE.APP", config)).toBe(true);
        expect(isStaffEmailAllowed("a@evil.io", config)).toBe(false);
        expect(isStaffEmailAllowed("a@sub.scopewise.app", config)).toBe(false);
        expect(isStaffEmailAllowed("no-at-sign", config)).toBe(false);
    });

    it("accepts a leading @ and a wildcard in the allow-list", () => {
        expect(
            isStaffEmailAllowed("a@gmail.com", {
                isProduction: true,
                allowedDomains: ["@Gmail.com"],
            }),
        ).toBe(true);
        expect(
            isStaffEmailAllowed("a@anything.io", { isProduction: true, allowedDomains: ["*"] }),
        ).toBe(true);
        expect(
            isStaffEmailAllowed("a@evil.io", {
                isProduction: true,
                allowedDomains: ["@gmail.com"],
            }),
        ).toBe(false);
    });

    it("rejects everyone in production when no domain is configured", () => {
        expect(
            isStaffEmailAllowed("a@scopewise.app", { isProduction: true, allowedDomains: [] }),
        ).toBe(false);
    });
});

describe("staff auth env", () => {
    const base = { MONGODB_URI: "mongodb://127.0.0.1:27017/scopewise_test" };

    it("parses the domain list and defaults the admin URL", () => {
        const parsed = envSchema.parse({
            ...base,
            STAFF_ALLOWED_EMAIL_DOMAINS: "scopewise.app, example.com",
        });

        expect(parsed.STAFF_ALLOWED_EMAIL_DOMAINS).toEqual(["scopewise.app", "example.com"]);
        expect(parsed.ADMIN_APP_URL).toBe("http://localhost:5015");
    });

    it("does not require domains outside production", () => {
        expect(envSchema.safeParse(base).success).toBe(true);
    });

    it("requires domains in production", () => {
        const result = envSchema.safeParse({ ...base, NODE_ENV: "production" });

        expect(result.success).toBe(false);
        if (!result.success) {
            expect(result.error.issues.map((i) => i.path.join("."))).toContain(
                "STAFF_ALLOWED_EMAIL_DOMAINS",
            );
        }
    });
});
