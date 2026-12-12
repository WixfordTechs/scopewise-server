import { describe, expect, it, vi } from "vitest";
import {
    buildAdminLink,
    StaffMailService,
    type MailTransport,
} from "@modules/staff-auth/services/staff-mail.service.js";
import {
    escapeHtml,
    renderInviteEmail,
    renderPasswordResetEmail,
} from "@modules/staff-auth/services/staff-email.templates.js";

const config = { adminAppUrl: "https://admin.example.com", logLinks: false };

const transport = (overrides: Partial<MailTransport> = {}): MailTransport => ({
    isConfigured: () => true,
    send: vi.fn().mockResolvedValue({}),
    ...overrides,
});

describe("email templates", () => {
    it("escapes HTML in every interpolated value", () => {
        expect(escapeHtml(`<script>"a" & 'b'</script>`)).toBe(
            "&lt;script&gt;&quot;a&quot; &amp; &#39;b&#39;&lt;/script&gt;",
        );
        const email = renderInviteEmail({
            roleLabel: "Admin",
            link: "https://x.test/a?token=1&b=2",
            expiresInHours: 72,
            invitedBy: `<img src=x onerror=alert(1)>`,
        });

        expect(email.html).not.toContain("<img");
        expect(email.html).toContain("&lt;img");
        expect(email.html).toContain("token=1&amp;b=2");
    });

    it("renders a complete invitation with html and plain text", () => {
        const email = renderInviteEmail({
            roleLabel: "Analyst",
            link: "https://admin.example.com/accept-invite?token=abc",
            expiresInHours: 72,
            invitedBy: "Mahin",
        });

        expect(email.subject).toBe("You're invited to the ScopeWise staff console");
        expect(email.html).toContain("<!doctype html>");
        expect(email.html).toContain("Your role: Analyst");
        expect(email.html).toContain("Accept invitation");
        expect(email.html).toContain("expires in 72 hours");
        expect(email.text).toContain("https://admin.example.com/accept-invite?token=abc");
        expect(email.text).toContain("Mahin");
        expect(email.text).not.toContain("<");
    });

    it("renders a password reset with its expiry and no role", () => {
        const email = renderPasswordResetEmail({
            link: "https://admin.example.com/reset-password?token=abc",
            expiresInMinutes: 60,
        });

        expect(email.subject).toBe("Reset your ScopeWise password");
        expect(email.html).toContain("Choose a new password");
        expect(email.html).toContain("60 minutes");
        expect(email.html).not.toContain("Your role");
        expect(email.text).toContain("reset-password?token=abc");
    });
});

describe("buildAdminLink", () => {
    it("joins the base URL, path and encoded token", () => {
        expect(buildAdminLink("https://admin.example.com/", "/accept-invite", "a b/c")).toBe(
            "https://admin.example.com/accept-invite?token=a+b%2Fc",
        );
    });
});

describe("StaffMailService", () => {
    it("sends an invitation and reports delivery", async () => {
        const send = vi.fn().mockResolvedValue({});
        const service = new StaffMailService(transport({ send }), config);

        const delivered = await service.sendInvitation({
            to: "new@example.com",
            token: "tok",
            role: "support",
            invitedBy: "Admin",
        });

        expect(delivered).toBe(true);
        expect(send).toHaveBeenCalledWith(
            expect.objectContaining({
                to: "new@example.com",
                subject: expect.stringContaining("invited"),
                html: expect.stringContaining("https://admin.example.com/accept-invite?token=tok"),
                text: expect.stringContaining("token=tok"),
            }),
        );
    });

    it("reports false instead of throwing when SMTP is not configured", async () => {
        const send = vi.fn();
        const service = new StaffMailService(
            transport({ isConfigured: () => false, send }),
            config,
        );

        expect(await service.sendPasswordReset({ to: "a@b.co", token: "t" })).toBe(false);
        expect(send).not.toHaveBeenCalled();
    });

    it("reports false when delivery fails", async () => {
        const service = new StaffMailService(
            transport({ send: vi.fn().mockRejectedValue(new Error("smtp down")) }),
            config,
        );

        expect(await service.sendPasswordReset({ to: "a@b.co", token: "t" })).toBe(false);
    });
});
