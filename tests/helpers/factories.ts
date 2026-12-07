import { randomBytes, randomUUID } from "node:crypto";
import { Types } from "mongoose";

/**
 * Builders for test data.
 *
 * Factories keep tests readable and resistant to schema changes: when a new
 * required field appears, you update one file instead of twenty tests.
 *
 * @example
 * const user = TestDataFactory.user({ email: "specific@example.com" });
 */
export class TestDataFactory {
    private static sequence = 0;

    /** Monotonic counter so generated values never collide within a run. */
    public static nextId(): number {
        TestDataFactory.sequence += 1;
        return TestDataFactory.sequence;
    }

    /** Resets the counter; call in `beforeEach` for reproducible output. */
    public static reset(): void {
        TestDataFactory.sequence = 0;
    }

    public static uuid(): string {
        return randomUUID();
    }

    public static objectId(): Types.ObjectId {
        return new Types.ObjectId();
    }

    public static email(prefix = "user"): string {
        return `${prefix}${TestDataFactory.nextId()}@example.test`;
    }

    public static password(): string {
        // 12 random bytes → URL-safe, long enough to pass typical policies.
        return `Pw-${randomBytes(12).toString("base64url")}`;
    }

    public static name(): string {
        return `Test User ${TestDataFactory.nextId()}`;
    }

    /** A valid-shaped user payload for auth/user endpoints. */
    public static user(
        overrides: Partial<{ email: string; password: string; name: string }> = {},
    ): { email: string; password: string; name: string } {
        return {
            email: TestDataFactory.email(),
            password: TestDataFactory.password(),
            name: TestDataFactory.name(),
            ...overrides,
        };
    }

    /** An ISO timestamp offset from now, in minutes. */
    public static date(minutesFromNow = 0): Date {
        return new Date(Date.now() + minutesFromNow * 60_000);
    }
}
