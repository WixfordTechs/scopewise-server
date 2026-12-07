/**
 * Global test setup.
 *
 * `vitest.config.ts` injects the required environment variables before this
 * file runs, so importing application modules here is safe.
 */
import { afterEach, vi } from "vitest";

afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
});
