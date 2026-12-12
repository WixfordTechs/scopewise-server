import { hash, verify } from "@node-rs/argon2";

export const password_min_length = 10;
export const password_max_length = 128;

// Argon2id is the library default; parameters follow the OWASP minimum.
const argon_options = {
    memoryCost: 19_456,
    timeCost: 2,
    parallelism: 1,
} as const;

export const passwordPolicyIssues = (password: string): string[] => {
    const issues: string[] = [];
    if (password.length < password_min_length) {
        issues.push(`Use at least ${password_min_length} characters.`);
    }
    if (password.length > password_max_length) {
        issues.push(`Use at most ${password_max_length} characters.`);
    }
    if (!/[a-z]/.test(password)) issues.push("Include a lower-case letter.");
    if (!/[A-Z]/.test(password)) issues.push("Include an upper-case letter.");
    if (!/\d/.test(password)) issues.push("Include a digit.");
    return issues;
};

export const hashPassword = (password: string): Promise<string> => hash(password, argon_options);

export const verifyPassword = async (storedHash: string, password: string): Promise<boolean> => {
    try {
        return await verify(storedHash, password);
    } catch {
        return false;
    }
};

let dummyHash: Promise<string> | undefined;

/** Burns the same CPU as a real check so unknown emails are not distinguishable by timing. */
export const verifyAgainstDummy = async (password: string): Promise<false> => {
    dummyHash ??= hashPassword("timing-equaliser-Password1");
    await verifyPassword(await dummyHash, password);
    return false;
};
