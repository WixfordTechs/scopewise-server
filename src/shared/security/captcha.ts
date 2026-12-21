import { env } from "@config/env.js";
import { AppError, ErrorCode } from "@shared/errors/app.error.js";

const siteverify_url = "https://challenges.cloudflare.com/turnstile/v0/siteverify";

export interface CaptchaOptions {
    readonly enforce?: boolean;
    readonly secret?: string | undefined;
    readonly fetcher?: typeof fetch;
    /** Expected Cloudflare `action` on the token (for example `signup`). */
    readonly action?: string | undefined;
    /** Hostnames accepted in the siteverify response; defaults to configured env. */
    readonly expectedHostnames?: readonly string[] | undefined;
}

const normalizeHost = (value: string): string => value.trim().toLowerCase().replace(/\.$/, "");

/** Whether captcha verification applies. Production is always enforced; dev/test are explicit. */
export const captchaEnforced = (options: CaptchaOptions = {}): boolean =>
    options.enforce ?? env.CAPTCHA_ENFORCE ?? env.NODE_ENV === "production";

/**
 * Cloudflare Turnstile check for public routes that send email or create rows (UA-09).
 *
 * Production always fails closed. Development/test verify only when `CAPTCHA_ENFORCE`
 * is true (or a caller passes `enforce`). When configured, the response action and
 * hostname are checked as well as `success`.
 */
export const verifyCaptcha = async (
    token: string | undefined,
    ip: string | undefined,
    options: CaptchaOptions = {},
): Promise<boolean> => {
    if (!captchaEnforced(options)) return true;

    const secret = options.secret ?? env.TURNSTILE_SECRET_KEY;
    if (!secret || !token) return false;

    try {
        const response = await (options.fetcher ?? fetch)(siteverify_url, {
            method: "POST",
            headers: { "content-type": "application/x-www-form-urlencoded" },
            body: new URLSearchParams({ secret, response: token, ...(ip && { remoteip: ip }) }),
            signal: AbortSignal.timeout(5_000),
        });
        if (!response.ok) return false;
        const result = (await response.json()) as {
            success?: boolean;
            hostname?: string;
            action?: string;
        };
        if (result.success !== true) return false;

        if (options.action !== undefined && result.action !== options.action) return false;

        const expectedHosts = (options.expectedHostnames ?? env.TURNSTILE_EXPECTED_HOSTNAMES)
            .map(normalizeHost)
            .filter(Boolean);
        if (expectedHosts.length > 0) {
            if (!result.hostname || !expectedHosts.includes(normalizeHost(result.hostname))) {
                return false;
            }
        }
        return true;
    } catch {
        return false;
    }
};

export const assertCaptcha = async (
    token: string | undefined,
    ip: string | undefined,
    options?: CaptchaOptions,
): Promise<void> => {
    if (!(await verifyCaptcha(token, ip, options))) {
        throw new AppError("Security check failed. Complete the check and try again.", {
            code: ErrorCode.CAPTCHA_FAILED,
            httpStatus: 400,
        });
    }
};
