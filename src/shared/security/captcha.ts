import { env } from "@config/env.js";
import { AppError, ErrorCode } from "@shared/errors/app.error.js";

const siteverify_url = "https://challenges.cloudflare.com/turnstile/v0/siteverify";

export interface CaptchaOptions {
    readonly enforce?: boolean;
    readonly secret?: string | undefined;
    readonly fetcher?: typeof fetch;
}

/**
 * Cloudflare Turnstile check for public routes that send email or create rows.
 * Bypassed outside production (UA-09).
 * TODO(captcha): the web app must render the Turnstile widget and send its token;
 * set TURNSTILE_SECRET_KEY in production to switch enforcement on.
 */
export const verifyCaptcha = async (
    token: string | undefined,
    ip: string | undefined,
    options: CaptchaOptions = {},
): Promise<boolean> => {
    const enforce = options.enforce ?? env.NODE_ENV === "production";
    if (!enforce) return true;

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
        const result = (await response.json()) as { success?: boolean };
        return result.success === true;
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
        throw new AppError("Captcha check failed. Try again.", {
            code: ErrorCode.CAPTCHA_FAILED,
            httpStatus: 400,
        });
    }
};
