import { createSign, generateKeyPairSync, type JsonWebKey } from "node:crypto";

export const google_client_id = "test-client.apps.googleusercontent.com";

const pair = generateKeyPairSync("rsa", { modulusLength: 2048 });
const other = generateKeyPairSync("rsa", { modulusLength: 2048 });

export const jwks = {
    keys: [
        {
            ...(pair.publicKey.export({ format: "jwk" }) as JsonWebKey),
            kid: "test-kid",
            alg: "RS256",
        },
    ],
};

export interface Claims {
    iss?: string;
    aud?: string;
    exp?: number;
    iat?: number;
    sub?: string;
    email?: string;
    email_verified?: boolean | string;
    name?: string;
}

const b64 = (value: object): string => Buffer.from(JSON.stringify(value)).toString("base64url");

export const googleToken = (
    claims: Claims = {},
    options: { kid?: string; alg?: string; wrongKey?: boolean } = {},
): string => {
    const now = Math.floor(Date.now() / 1000);
    const payload = {
        iss: "https://accounts.google.com",
        aud: google_client_id,
        exp: now + 3600,
        iat: now,
        sub: "google-sub-1",
        email: "person@example.com",
        email_verified: true,
        name: "Google Person",
        ...claims,
    };
    const header = b64({ alg: options.alg ?? "RS256", kid: options.kid ?? "test-kid", typ: "JWT" });
    const body = `${header}.${b64(payload)}`;
    const signature = createSign("RSA-SHA256")
        .update(body)
        .sign((options.wrongKey ? other : pair).privateKey)
        .toString("base64url");
    return `${body}.${signature}`;
};

export const jwksResponse = (): Response =>
    new Response(JSON.stringify(jwks), {
        status: 200,
        headers: { "cache-control": "public, max-age=3600" },
    });
