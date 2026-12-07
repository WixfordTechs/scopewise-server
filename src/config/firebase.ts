import { env } from "@config/env.js";

/**
 * The Firebase service-account fields, already narrowed to strings.
 *
 * The env contract makes the three fields all-or-nothing, but TypeScript only
 * sees three independent optional values. Reading them once here turns the
 * group into a single `FirebaseConfig | null`, so the push service gets either
 * a complete credential or a clean "not configured" branch.
 */
export interface FirebaseConfig {
    readonly projectId: string;
    readonly clientEmail: string;
    readonly privateKey: string;
}

const readConfig = (): FirebaseConfig | null => {
    const { FIREBASE_PROJECT_ID, FIREBASE_CLIENT_EMAIL, FIREBASE_PRIVATE_KEY } = env;
    if (!FIREBASE_PROJECT_ID || !FIREBASE_CLIENT_EMAIL || !FIREBASE_PRIVATE_KEY) return null;

    return Object.freeze({
        projectId: FIREBASE_PROJECT_ID,
        clientEmail: FIREBASE_CLIENT_EMAIL,
        // `.env` files cannot hold real newlines: the key is stored quoted with
        // literal `\n` escapes and must be expanded before `cert()` sees it.
        privateKey: FIREBASE_PRIVATE_KEY.replace(/\\n/g, "\n"),
    });
};

/** The complete service account, or `null` when push is disabled. */
export const firebaseConfig: FirebaseConfig | null = readConfig();
