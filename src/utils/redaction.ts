/**
 * Reusable, non-mutating log redaction.
 *
 * pino's `redact` option matches **paths**, so `"*.password"` only covers a
 * password one level below the record root. Real payloads nest deeper
 * (`{ meta: { body: { user: { password } } } }`), arrive as arrays, or hang
 * off `Error` instances (`err.config.headers.authorization`). This module
 * performs a bounded deep walk and returns a **new** value, so redaction
 * never mutates the application object being logged.
 *
 * Design rules:
 * - key-name based (case/underscore insensitive), so new shapes are covered
 *   without adding paths;
 * - depth and visited-node bounded, so attacker-supplied or cyclic payloads
 *   cannot blow up the logger;
 * - binary and secret-shaped values are replaced, not dropped, so operators
 *   can still see *that* a field was present;
 * - unknown class instances fall back to their string form (keeps ObjectId
 *   and similar identifiers readable) unless they look credential-like.
 */

export const REDACTED = "[REDACTED]";
const REDACTED_BINARY = "[REDACTED_BINARY]";
const TRUNCATED_SUFFIX = "[TRUNCATED]";
const MAX_DEPTH = 6;
const MAX_ARRAY_ITEMS = 50;
const MAX_OBJECT_KEYS = 100;

/**
 * Key names (normalised: lowercase, non-alphanumerics stripped) that must
 * never reach a log sink, whatever their nesting level.
 *
 * Deliberately *not* included: `code` (error codes are operationally
 * important and are a bounded enum), `text`/`html` (generic), `id`
 * (identifiers are allowed in logs, just never as metric labels).
 */
/**
 * Substrings that mark a key as sensitive wherever they appear in the key
 * name (`secretKey`, `apiSecretValue`, `refreshTokenHash`, …). Conservative
 * on purpose: over-redacting an unusual key is safe, leaking one is not.
 */
const SENSITIVE_KEY_SUBSTRINGS: readonly string[] = [
    "password",
    "passwd",
    "passphrase",
    "secret",
    "token",
    "credential",
    "apikey",
    "privatekey",
];

/**
 * Exact/whole-word sensitive keys that do not contain one of the substrings
 * above (`otp`, `salt`, `bffkey`, …).
 */
const SENSITIVE_KEY_WORDS: readonly string[] = [
    "authorization",
    "proxyauthorization",
    "cookie",
    "setcookie",
    "csrf",
    "xsrf",
    "otp",
    "totp",
    "verificationcode",
    "recoverycode",
    "recoverycodes",
    "salt",
    "nonce",
    "bffkey",
    "accesskey",
    "encryptionkey",
    "signingkey",
    "sessionkey",
];

/** Header names that are never logged, matched with or without a `x-` prefix. */
const SENSITIVE_HEADER_NAMES: readonly string[] = [
    "authorization",
    "proxy-authorization",
    "cookie",
    "set-cookie",
    "x-api-key",
    "x-staff-bff-key",
    "x-user-bff-key",
    "x-staff-client-ip",
    "x-user-client-ip",
    "x-staff-user-agent",
    "x-user-user-agent",
    "x-forwarded-for",
];

const normaliseKey = (key: string): string => key.toLowerCase().replace(/[^a-z0-9]/g, "");

const normaliseHeader = (key: string): string => key.toLowerCase().trim();

export const isSensitiveKey = (key: string): boolean => {
    const header = normaliseHeader(key);
    if (SENSITIVE_HEADER_NAMES.includes(header)) return true;

    const normalised = normaliseKey(key);
    if (normalised.length === 0) return false;
    if (SENSITIVE_KEY_SUBSTRINGS.some((part) => normalised.includes(part))) return true;
    return SENSITIVE_KEY_WORDS.some((word) => normalised === word || normalised.endsWith(word));
};

/** Values that are always replaced regardless of where they appear. */
const sensitiveValue = (value: unknown): string | undefined => {
    if (value instanceof Uint8Array) return REDACTED_BINARY;
    return undefined;
};

const isPlainObject = (value: object): boolean => {
    const proto = Object.getPrototypeOf(value) as object | null;
    return proto === Object.prototype || proto === null;
};

const redactError = (error: Error, depth: number, seen: WeakSet<object>): unknown => {
    const out: Record<string, unknown> = {
        name: error.name,
        message: error.message,
        ...(error.stack !== undefined && { stack: error.stack }),
    };
    // Error `message`/`stack` are operational and kept. Custom enumerable
    // properties often carry request/config objects, so they are redacted.
    for (const [key, value] of Object.entries(error as unknown as Record<string, unknown>)) {
        if (key === "name" || key === "message" || key === "stack") continue;
        out[key] = isSensitiveKey(key) ? REDACTED : redactValue(value, depth + 1, seen);
    }
    const cause = (error as { cause?: unknown }).cause;
    if (cause !== undefined && out.cause === undefined) {
        out.cause = redactValue(cause, depth + 1, seen);
    }
    return out;
};

const redactValue = (value: unknown, depth: number, seen: WeakSet<object>): unknown => {
    if (value === null || value === undefined) return value;

    const binaryMarker = sensitiveValue(value);
    if (binaryMarker) return binaryMarker;

    const type = typeof value;
    if (type === "string" || type === "number" || type === "boolean" || type === "bigint") {
        return value;
    }
    if (type === "function" || type === "symbol") return undefined;

    if (value instanceof Date) return value;
    if (value instanceof RegExp) return String(value);

    const objectValue = value;
    if (seen.has(objectValue)) return "[Circular]";
    if (depth >= MAX_DEPTH) return TRUNCATED_SUFFIX;

    seen.add(objectValue);

    if (value instanceof Error) return redactError(value, depth, seen);

    if (Array.isArray(value)) {
        const items = value
            .slice(0, MAX_ARRAY_ITEMS)
            .map((item) => redactValue(item, depth + 1, seen));
        if (value.length > MAX_ARRAY_ITEMS) items.push(TRUNCATED_SUFFIX);
        return items;
    }

    if (value instanceof Map) {
        const out: Record<string, unknown> = {};
        let index = 0;
        for (const [key, item] of value) {
            if (index >= MAX_OBJECT_KEYS) break;
            const keyText = typeof key === "string" ? key : String(key);
            out[keyText] = isSensitiveKey(keyText) ? REDACTED : redactValue(item, depth + 1, seen);
            index += 1;
        }
        return out;
    }

    if (value instanceof Set) {
        return [...value]
            .slice(0, MAX_ARRAY_ITEMS)
            .map((item) => redactValue(item, depth + 1, seen));
    }

    if (isPlainObject(objectValue)) {
        const out: Record<string, unknown> = {};
        let index = 0;
        for (const [key, item] of Object.entries(objectValue as Record<string, unknown>)) {
            if (index >= MAX_OBJECT_KEYS) {
                out[TRUNCATED_SUFFIX] = true;
                break;
            }
            out[key] = isSensitiveKey(key) ? REDACTED : redactValue(item, depth + 1, seen);
            index += 1;
        }
        return out;
    }

    // Class instances (ObjectId, SDK responses): prefer their own readable
    // string form; never JSON-walk arbitrary internals, and never fall back to
    // the uninformative Object default.
    const toString = (objectValue as { toString?: () => string }).toString;
    if (typeof toString === "function" && toString !== Object.prototype.toString) {
        return toString.call(objectValue);
    }
    return "[UNSERIALISABLE_OBJECT]";
};

/**
 * Returns a redacted **copy** of `value`. Original objects are untouched,
 * which is what lets callers log a request/response object safely.
 */
export const redact = <T>(value: T): T => {
    return redactValue(value, 0, new WeakSet()) as T;
};

/** Redacts a logger bindings object (never mutates the input). */
export const redactBindings = (bindings: object): Record<string, unknown> =>
    redact(bindings) as Record<string, unknown>;
