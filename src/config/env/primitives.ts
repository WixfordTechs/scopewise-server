import { z } from "zod";

/**
 * Reusable Zod primitives for environment variables.
 *
 * `process.env` only ever contains strings, so every numeric/boolean/union
 * coercion lives here instead of being duplicated in each schema. Each helper
 * returns a Zod schema, keeping env parsing fully declarative.
 */

/** Options accepted by {@link EnvPrimitives.integer}. */
export interface IntegerBounds {
    readonly min?: number;
    readonly max?: number;
}

/**
 * Factory methods for typing raw environment strings.
 *
 * @example
 * const schema = z.object({
 *   PORT: EnvPrimitives.integer(5000, { min: 1, max: 65535 }),
 *   DEBUG: EnvPrimitives.boolean(false),
 * });
 */
export class EnvPrimitives {
    /**
     * A port number in the valid TCP range.
     *
     * @param fallback - Used when the variable is absent.
     */
    public static port(fallback: number): z.ZodNumber {
        return EnvPrimitives.integer(fallback, { min: 1, max: 65_535 });
    }

    /**
     * An integer parsed from a decimal string.
     *
     * Rejects `"12abc"`, empty strings and floats rather than silently
     * coercing them, which is what `z.coerce.number()` would do.
     *
     * @param fallback - Used when the variable is absent.
     * @param bounds - Inclusive `min`/`max` constraints.
     */
    public static integer(fallback: number, bounds: IntegerBounds = {}): z.ZodNumber {
        const schema = z.number().int();
        const constrained =
            bounds.min !== undefined && bounds.max !== undefined
                ? schema.min(bounds.min).max(bounds.max)
                : bounds.min !== undefined
                  ? schema.min(bounds.min)
                  : bounds.max !== undefined
                    ? schema.max(bounds.max)
                    : schema;

        return z.preprocess((raw) => {
            if (raw === undefined || raw === null || raw === "") return fallback;
            if (typeof raw === "number") return raw;
            if (typeof raw !== "string") return raw;

            const trimmed = raw.trim();
            // Only accept pure decimal integers; reject "1e3", "12abc", "1.5".
            return /^[+-]?\d+$/.test(trimmed) ? Number.parseInt(trimmed, 10) : raw;
        }, constrained) as unknown as z.ZodNumber;
    }

    /**
     * A boolean parsed from common truthy/falsy string spellings.
     *
     * @param fallback - Used when the variable is absent.
     */
    public static boolean(fallback: boolean): z.ZodBoolean {
        return z.preprocess((raw) => {
            if (raw === undefined || raw === null || raw === "") return fallback;
            if (typeof raw === "boolean") return raw;
            if (typeof raw !== "string") return raw;

            const normalized = raw.trim().toLowerCase();
            if (["true", "1", "yes", "on"].includes(normalized)) return true;
            if (["false", "0", "no", "off"].includes(normalized)) return false;
            return raw;
        }, z.boolean()) as unknown as z.ZodBoolean;
    }

    /**
     * A comma-separated list, trimmed and de-duplicated.
     *
     * @param fallback - Used when the variable is absent.
     */
    public static stringList(fallback: readonly string[] = []): z.ZodType<string[], string> {
        const output = z.array(z.string().min(1));

        return z.preprocess((raw): unknown => {
            if (raw === undefined || raw === null || raw === "") return [...fallback];
            if (Array.isArray(raw)) return raw as unknown[];
            if (typeof raw !== "string") return raw;

            return [
                ...new Set(
                    raw
                        .split(",")
                        .map((entry) => entry.trim())
                        .filter((entry) => entry.length > 0),
                ),
            ];
        }, output);
    }

    /**
     * A duration in milliseconds, accepting plain numbers or `30s`/`5m`/`2h`/`500ms`.
     *
     * @param fallback - Used when the variable is absent.
     */
    public static duration(fallback: number): z.ZodNumber {
        const units: Readonly<Record<string, number>> = {
            ms: 1,
            s: 1_000,
            m: 60_000,
            h: 3_600_000,
        };

        return z.preprocess((raw) => {
            if (raw === undefined || raw === null || raw === "") return fallback;
            if (typeof raw === "number") return raw;
            if (typeof raw !== "string") return raw;

            const match = /^(\d+)\s*(ms|s|m|h)?$/i.exec(raw.trim());
            if (!match) return raw;
            const amount = Number.parseInt(match[1] ?? "", 10);
            const unit = units[(match[2] ?? "ms").toLowerCase()] ?? 1;
            return amount * unit;
        }, z.number().int().nonnegative()) as unknown as z.ZodNumber;
    }
}

/** Integer coercion with an explicit default; kept for ergonomic imports. */
export const integerFromEnv = (fallback: number, bounds: IntegerBounds = {}): z.ZodNumber =>
    EnvPrimitives.integer(fallback, bounds);
