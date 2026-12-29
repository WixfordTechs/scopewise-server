import { describe, expect, it, vi } from "vitest";
import { assertCaptcha, verifyCaptcha } from "@shared/security/captcha.js";

const reply = (body: unknown, ok = true): typeof fetch =>
    vi.fn(async () => ({ ok, json: async () => body }) as Response);

describe("verifyCaptcha", () => {
    it("is bypassed when not enforced and never calls the network", async () => {
        const fetcher = reply({ success: false });
        expect(await verifyCaptcha(undefined, "1.1.1.1", { enforce: false, fetcher })).toBe(true);
        expect(fetcher).not.toHaveBeenCalled();
    });

    it("refuses when enforced without a token or a secret", async () => {
        const fetcher = reply({ success: true });
        expect(
            await verifyCaptcha(undefined, undefined, { enforce: true, secret: "s", fetcher }),
        ).toBe(false);
        expect(
            await verifyCaptcha("t", undefined, { enforce: true, secret: undefined, fetcher }),
        ).toBe(false);
        expect(fetcher).not.toHaveBeenCalled();
    });

    it("accepts only a successful Turnstile answer", async () => {
        const ok = { enforce: true, secret: "s", fetcher: reply({ success: true }) };
        expect(await verifyCaptcha("t", "1.1.1.1", ok)).toBe(true);
        expect(
            await verifyCaptcha("t", undefined, { ...ok, fetcher: reply({ success: false }) }),
        ).toBe(false);
        expect(await verifyCaptcha("t", undefined, { ...ok, fetcher: reply({}, false) })).toBe(
            false,
        );
    });

    it("checks the configured action and hostname when supplied", async () => {
        const answer = reply({
            success: true,
            action: "signup",
            hostname: "app.scopewise.example",
        });
        const base = {
            enforce: true,
            secret: "s",
            fetcher: answer,
            action: "signup",
            expectedHostnames: ["app.scopewise.example"],
        };
        expect(await verifyCaptcha("t", undefined, base)).toBe(true);
        expect(await verifyCaptcha("t", undefined, { ...base, action: "forgot" })).toBe(false);
        expect(
            await verifyCaptcha("t", undefined, {
                ...base,
                expectedHostnames: ["other.example"],
            }),
        ).toBe(false);
        expect(
            await verifyCaptcha("t", undefined, {
                ...base,
                fetcher: reply({ success: true, action: "signup" }),
            }),
        ).toBe(false);
    });

    it("matches hostnames case-insensitively and ignores a trailing dot", async () => {
        const answer = reply({
            success: true,
            action: "resend",
            hostname: "App.ScopeWise.Example.",
        });
        expect(
            await verifyCaptcha("t", undefined, {
                enforce: true,
                secret: "s",
                fetcher: answer,
                action: "resend",
                expectedHostnames: ["app.scopewise.example"],
            }),
        ).toBe(true);
    });

    it("fails closed when Turnstile is unreachable", async () => {
        const fetcher = vi.fn(async () => {
            throw new Error("network down");
        }) as unknown as typeof fetch;
        expect(await verifyCaptcha("t", undefined, { enforce: true, secret: "s", fetcher })).toBe(
            false,
        );
    });

    it("assertCaptcha throws CAPTCHA_FAILED with a 400", async () => {
        await expect(
            assertCaptcha("bad", undefined, {
                enforce: true,
                secret: "s",
                fetcher: reply({ success: false }),
            }),
        ).rejects.toMatchObject({ code: "CAPTCHA_FAILED", httpStatus: 400 });
    });
});
