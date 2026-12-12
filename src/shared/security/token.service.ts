import { createHash, randomBytes } from "node:crypto";

export interface IssuedToken {
    readonly token: string;
    readonly tokenHash: string;
}

export const hashToken = (token: string): string =>
    createHash("sha256").update(token).digest("hex");

export const issueToken = (): IssuedToken => {
    const token = randomBytes(32).toString("base64url");
    return { token, tokenHash: hashToken(token) };
};
