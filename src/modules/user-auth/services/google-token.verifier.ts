import { createPublicKey, verify, type JsonWebKey } from "node:crypto";
import { env } from "@config/env.js";
import { ErrorCode, UnauthorizedError } from "@shared/errors/app.error.js";

const jwks_url = "https://www.googleapis.com/oauth2/v3/certs";
const issuers = new Set(["accounts.google.com", "https://accounts.google.com"]);
const default_cache_ms = 3_600_000;
const refetch_floor_ms = 60_000;
const clock_skew_ms = 60_000;

export interface GoogleProfile {
    readonly subject: string;
    readonly email: string;
    readonly name: string;
}

interface Jwk extends JsonWebKey {
    readonly kid?: string;
}

export interface GoogleVerifierOptions {
    readonly clientId?: string | undefined;
    readonly fetcher?: typeof fetch;
    readonly now?: () => number;
}

const fail = (): UnauthorizedError =>
    new UnauthorizedError("Google sign-in failed. Try again.", { code: ErrorCode.INVALID_TOKEN });

const nonEmpty = (value: string | undefined): string | undefined => {
    const trimmed = value?.trim();
    return trimmed === "" ? undefined : trimmed;
};

const decode = <T>(part: string | undefined): T => {
    if (!part) throw fail();
    return JSON.parse(Buffer.from(part, "base64url").toString("utf8")) as T;
};

/**
 * Verifies a Google ID token locally: RS256 signature against Google's published
 * keys, issuer, audience, expiry and a verified email. No extra dependency (UA-11).
 */
export class GoogleTokenVerifier {
    private keys = new Map<string, Jwk>();
    private fetchedAt = 0;
    private expiresAt = 0;

    constructor(private readonly options: GoogleVerifierOptions = {}) {}

    public isConfigured(): boolean {
        return Boolean(this.options.clientId ?? env.GOOGLE_CLIENT_ID);
    }

    public async verify(idToken: string): Promise<GoogleProfile> {
        const clientId = this.options.clientId ?? env.GOOGLE_CLIENT_ID;
        if (!clientId) throw fail();
        const now = (this.options.now ?? Date.now)();

        try {
            const [rawHeader, rawPayload, signature, extra] = idToken.split(".");
            if (extra !== undefined || !signature) throw fail();

            const header = decode<{ alg?: string; kid?: string }>(rawHeader);
            if (header.alg !== "RS256" || !header.kid) throw fail();

            const key = await this.keyFor(header.kid, now);
            const valid = verify(
                "RSA-SHA256",
                Buffer.from(`${rawHeader}.${rawPayload}`),
                createPublicKey({ key, format: "jwk" }),
                Buffer.from(signature, "base64url"),
            );
            if (!valid) throw fail();

            const claims = decode<{
                iss?: string;
                aud?: string;
                exp?: number;
                iat?: number;
                sub?: string;
                email?: string;
                email_verified?: boolean | string;
                name?: string;
            }>(rawPayload);

            const verified = claims.email_verified === true || claims.email_verified === "true";
            if (
                !claims.iss ||
                !issuers.has(claims.iss) ||
                claims.aud !== clientId ||
                typeof claims.exp !== "number" ||
                claims.exp * 1000 <= now - clock_skew_ms ||
                (typeof claims.iat === "number" && claims.iat * 1000 > now + clock_skew_ms) ||
                !claims.sub ||
                !claims.email ||
                !verified
            ) {
                throw fail();
            }
            return {
                subject: claims.sub,
                email: claims.email.trim().toLowerCase(),
                name: nonEmpty(claims.name) ?? nonEmpty(claims.email.split("@")[0]) ?? "Customer",
            };
        } catch (err) {
            throw err instanceof UnauthorizedError ? err : fail();
        }
    }

    private async keyFor(kid: string, now: number): Promise<Jwk> {
        const known = this.keys.get(kid);
        if (known && now < this.expiresAt) return known;
        if (now - this.fetchedAt >= refetch_floor_ms || now >= this.expiresAt) {
            await this.refresh(now);
        }
        const key = this.keys.get(kid);
        if (!key) throw fail();
        return key;
    }

    private async refresh(now: number): Promise<void> {
        const response = await (this.options.fetcher ?? fetch)(jwks_url, {
            signal: AbortSignal.timeout(5_000),
        });
        if (!response.ok) throw fail();
        const body = (await response.json()) as { keys?: Jwk[] };
        this.keys = new Map(
            (body.keys ?? []).flatMap((key) => (key.kid ? [[key.kid, key] as const] : [])),
        );
        const maxAge = /max-age=(\d+)/.exec(response.headers.get("cache-control") ?? "")?.[1];
        this.fetchedAt = now;
        this.expiresAt = now + (maxAge ? Number(maxAge) * 1000 : default_cache_ms);
    }
}

export const googleTokenVerifier = new GoogleTokenVerifier();
