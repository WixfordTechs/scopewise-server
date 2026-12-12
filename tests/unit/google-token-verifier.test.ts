import { describe, expect, it, vi } from "vitest";
import { GoogleTokenVerifier } from "@modules/user-auth/services/google-token.verifier.js";
import { google_client_id, googleToken, jwksResponse } from "../helpers/google.js";

const verifier = (now = () => Date.now()) =>
    new GoogleTokenVerifier({
        clientId: google_client_id,
        fetcher: vi.fn(async () => jwksResponse()) as unknown as typeof fetch,
        now,
    });

const rejects = async (token: string, v = verifier()) =>
    expect(v.verify(token)).rejects.toMatchObject({ httpStatus: 401, code: "INVALID_TOKEN" });

describe("GoogleTokenVerifier", () => {
    it("accepts a correctly signed token and lowercases the email", async () => {
        const profile = await verifier().verify(googleToken({ email: "Person@Example.com" }));
        expect(profile).toEqual({
            subject: "google-sub-1",
            email: "person@example.com",
            name: "Google Person",
        });
    });

    it("accepts the legacy issuer and a string email_verified", async () => {
        await expect(
            verifier().verify(googleToken({ iss: "accounts.google.com", email_verified: "true" })),
        ).resolves.toBeDefined();
    });

    it("rejects a token signed with another key", async () => {
        await rejects(googleToken({}, { wrongKey: true }));
    });

    it("rejects a changed payload", async () => {
        const [h, , s] = googleToken().split(".");
        const forged = Buffer.from(
            JSON.stringify({ sub: "x", email: "victim@example.com", email_verified: true }),
        ).toString("base64url");
        await rejects(`${h}.${forged}.${s}`);
    });

    it("rejects the wrong audience, issuer, expiry and unverified email", async () => {
        await rejects(googleToken({ aud: "someone-else" }));
        await rejects(googleToken({ iss: "https://evil.example" }));
        await rejects(googleToken({ exp: Math.floor(Date.now() / 1000) - 3600 }));
        await rejects(googleToken({ email_verified: false }));
        await rejects(googleToken({ email: undefined as unknown as string }));
    });

    it("rejects none, other algorithms, unknown keys and garbage", async () => {
        await rejects(googleToken({}, { alg: "none" }));
        await rejects(googleToken({}, { alg: "HS256" }));
        await rejects(googleToken({}, { kid: "unknown" }));
        await rejects("not.a.jwt");
        await rejects("a.b.c.d");
    });

    it("caches the signing keys", async () => {
        const fetcher = vi.fn(async () => jwksResponse()) as unknown as typeof fetch;
        const v = new GoogleTokenVerifier({ clientId: google_client_id, fetcher });
        await v.verify(googleToken());
        await v.verify(googleToken());
        expect(fetcher).toHaveBeenCalledTimes(1);
    });

    it("fails closed when Google cannot be reached", async () => {
        const fetcher = vi.fn(async () => {
            throw new Error("offline");
        }) as unknown as typeof fetch;
        await rejects(
            googleToken(),
            new GoogleTokenVerifier({ clientId: google_client_id, fetcher }),
        );
    });
});
