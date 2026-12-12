import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";

const algorithm = "aes-256-gcm";

/** Any string works as a key; it is hashed to 32 bytes so a short env value cannot weaken the cipher. */
const keyOf = (secret: string): Buffer => createHash("sha256").update(secret).digest();

/** AES-256-GCM. Output is `iv.tag.ciphertext`, base64url. */
export const seal = (plaintext: string, secret: string): string => {
    const iv = randomBytes(12);
    const cipher = createCipheriv(algorithm, keyOf(secret), iv);
    const body = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
    return [iv, cipher.getAuthTag(), body].map((part) => part.toString("base64url")).join(".");
};

/** Throws when the key is wrong or the value was altered. */
export const unseal = (sealed: string, secret: string): string => {
    const [iv, tag, body] = sealed.split(".").map((part) => Buffer.from(part, "base64url"));
    if (!iv || !tag || !body) throw new Error("Malformed sealed value");
    const decipher = createDecipheriv(algorithm, keyOf(secret), iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(body), decipher.final()]).toString("utf8");
};
