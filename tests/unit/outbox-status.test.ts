import { describe, expect, it, vi } from "vitest";
import {
    collectOutboxStatus,
    default_limit,
    main,
    max_limit,
    parseOutboxStatusArgs,
    renderOutboxStatus,
    sanitiseLastError,
    type OutboxStatusReport,
} from "../../scripts/outbox-status.js";
import { registered_mail_event_types } from "@modules/notifications/mail-event-types.js";

/**
 * CLI argument/rendering contract for `scripts/outbox-status.ts` (read-only
 * outbox inspection). Database behaviour is covered by
 * `tests/db/outbox-status.db.test.ts`; this file never opens a connection.
 */

const good = (argv: string[]) => {
    const parsed = parseOutboxStatusArgs(argv);
    if (parsed.kind !== "ok") throw new Error(`expected ok, got ${parsed.kind}`);
    return parsed.options;
};

const bad = (argv: string[]) => {
    const parsed = parseOutboxStatusArgs(argv);
    if (parsed.kind !== "error") throw new Error(`expected error, got ${parsed.kind}`);
    return parsed.message;
};

const emptyReport = (overrides: Partial<OutboxStatusReport> = {}): OutboxStatusReport => ({
    generatedAt: "2026-01-01T00:00:00.000Z",
    filter: { type: null },
    registeredTypes: registered_mail_event_types,
    pending: { total: 0, byType: [], unhandled: 0, unhandledByType: [] },
    processingTotal: 0,
    deadLetters: { total: 0, byType: [], preview: [], limit: default_limit, truncated: false },
    ...overrides,
});

describe("outbox-status CLI arguments (read-only tooling)", () => {
    it("defaults to 20 dead-letter rows and no type filter", () => {
        expect(good([])).toEqual({ limit: default_limit });
        expect(default_limit).toBe(20);
        expect(max_limit).toBe(200);
    });

    it("accepts --limit and --type in both spellings", () => {
        expect(good(["--limit", "5"])).toEqual({ limit: 5 });
        expect(good(["--limit=5"])).toEqual({ limit: 5 });
        expect(good(["--type", "user.verification_code.requested"])).toEqual({
            limit: default_limit,
            type: "user.verification_code.requested",
        });
        expect(good(["--type=user.password_reset.requested", "--limit=1"])).toEqual({
            limit: 1,
            type: "user.password_reset.requested",
        });
    });

    it("accepts the hard maximum and rejects anything above it", () => {
        expect(good(["--limit", String(max_limit)]).limit).toBe(max_limit);
        expect(bad(["--limit", String(max_limit + 1)])).toContain("must not exceed");
    });

    it("returns help for --help/-h without requiring other arguments", () => {
        expect(parseOutboxStatusArgs(["--help"]).kind).toBe("help");
        expect(parseOutboxStatusArgs(["-h"]).kind).toBe("help");
        expect(parseOutboxStatusArgs(["--limit", "1", "--help"]).kind).toBe("help");
    });

    it("rejects unknown, malformed and repeated options", () => {
        expect(bad(["--nope"])).toContain("unknown option");
        expect(bad(["-x"])).toContain("unknown option");
        expect(bad(["stray"])).toContain("unexpected argument");
        expect(bad(["--limit"])).toContain("requires a value");
        expect(bad(["--type"])).toContain("requires a value");
        expect(bad(["--limit", "0"])).toContain("--limit must be");
        expect(bad(["--limit", "-1"])).toContain("--limit must be");
        expect(bad(["--limit", "abc"])).toContain("--limit must be");
        expect(bad(["--limit", "1.5"])).toContain("--limit must be");
        expect(bad(["--limit", "99999999999999999999"])).toContain("--limit must be");
        expect(bad(["--limit", "2", "--limit", "3"])).toContain("may be given once");
        expect(
            bad(["--type", "user.google_activated", "--type", "staff.invite.requested"]),
        ).toContain("may be given once");
    });

    it("never invents event types: only registered types are accepted", () => {
        expect(bad(["--type", "user.invented.event"])).toContain("not a registered event type");
        expect(bad(["--type", "user.invented.event"])).toContain(
            "user.verification_code.requested",
        );
        for (const type of registered_mail_event_types) {
            expect(good(["--type", type]).type).toBe(type);
        }
    });

    it("uses exactly the event types the mail handlers register", async () => {
        // Proves the CLI list is the *registered* list, not a hand-copy.
        const { registerMailHandlers } = await import("@modules/notifications/mail-handlers.js");
        const { outboxHandlers } = await import("@shared/outbox/outbox.service.js");
        registerMailHandlers();
        expect([...outboxHandlers.registeredTypes()].sort()).toEqual(
            [...registered_mail_event_types].sort(),
        );
    });
});

describe("outbox-status lastError sanitisation", () => {
    it("masks emails, URLs, bearer material and token-shaped blobs", () => {
        const dirty =
            "delivery to victim@example.test failed: GET https://api.example.test/x?token=abc " +
            "Authorization: Bearer abcdefghijklmnopqrstuvwxyz0123456789 " +
            "key=0123456789abcdef0123456789abcdef01234567";
        const clean = sanitiseLastError(dirty);

        expect(clean).not.toBeNull();
        for (const secret of [
            "victim@example.test",
            "https://api.example.test",
            "abcdefghijklmnopqrstuvwxyz0123456789",
            "0123456789abcdef0123456789abcdef01234567",
        ]) {
            expect(clean).not.toContain(secret);
        }
        expect(clean).toContain("[redacted-email]");
        expect(clean).toContain("[redacted-url]");
    });

    it("collapses control characters and bounds length", () => {
        expect(sanitiseLastError("line one\nline two\tend")).toBe("line one line two end");
        // A long blob with spaces is plain text (not token-shaped), so it is
        // truncated rather than masked.
        const long = sanitiseLastError("provider rejected the message ".repeat(40));
        expect(long).not.toBeNull();
        expect(long!.length).toBe(200);
        expect(long!.endsWith("...")).toBe(true);
    });

    it("returns null for absent or non-string values", () => {
        expect(sanitiseLastError(undefined)).toBeNull();
        expect(sanitiseLastError(null)).toBeNull();
        expect(sanitiseLastError("   ")).toBeNull();
        expect(sanitiseLastError(42)).toBeNull();
        expect(sanitiseLastError({ message: "secret" })).toBeNull();
    });
});

describe("outbox-status rendering", () => {
    it("shows zeros for registered types and explains unhandled backlog", () => {
        const report = emptyReport({
            pending: {
                total: 3,
                byType: [
                    { type: "user.verification_code.requested", count: 2 },
                    { type: "user.password_reset.requested", count: 0 },
                ],
                unhandled: 1,
                unhandledByType: [{ type: "legacy.unknown_event", count: 1 }],
            },
            processingTotal: 1,
        });

        const text = renderOutboxStatus(report);
        expect(text).toContain("Pending backlog (status=pending): 3");
        expect(text).toContain("user.verification_code.requested");
        expect(text).toContain("user.password_reset.requested");
        expect(text).toContain("Unhandled pending (no registered handler): 1");
        expect(text).toContain("legacy.unknown_event");
        expect(text).toContain("do not delete them");
        expect(text).toContain("Processing (status=processing): 1");
        expect(text).toContain("read-only");
        expect(text).not.toContain("undefined");
    });

    it("reports empty results clearly", () => {
        const text = renderOutboxStatus(emptyReport());
        expect(text).toContain("Pending backlog (status=pending): 0");
        expect(text).toContain("Unhandled pending (no registered handler): 0");
        expect(text).toContain("(none)");
        expect(text).toContain("Dead letters (status=failed): 0");
    });

    it("marks a truncated dead-letter list and never prints raw payload data", () => {
        const text = renderOutboxStatus(
            emptyReport({
                deadLetters: {
                    total: 5,
                    byType: [{ type: "user.data_export.requested", count: 5 }],
                    preview: [
                        {
                            type: "user.data_export.requested",
                            status: "failed",
                            attempts: 5,
                            createdAt: "2026-01-01T00:00:00.000Z",
                            updatedAt: "2026-01-01T01:00:00.000Z",
                            lastError: "smtp rejected message for [redacted-email]",
                        },
                    ],
                    limit: 1,
                    truncated: true,
                },
            }),
        );

        expect(text).toContain("Dead letters (status=failed): 5");
        expect(text).toContain("more exist");
        expect(text).toContain("attempts=5");
        expect(text).toContain("last error: smtp rejected message for [redacted-email]");
        expect(text).not.toContain("payload");
    });
});

describe("outbox-status exit codes and connection cleanup", () => {
    const runtime = (overrides: Record<string, unknown> = {}) => {
        const written: string[] = [];
        const errors: string[] = [];
        return {
            written,
            errors,
            overrides: {
                connect: vi.fn(async () => undefined),
                disconnect: vi.fn(async () => undefined),
                collect: vi.fn(async () => emptyReport()),
                write: (line: string) => written.push(line),
                writeError: (line: string) => errors.push(line),
                ...overrides,
            },
        };
    };

    it("prints usage and exits 2 on invalid arguments without touching the database", async () => {
        const r = runtime();
        const code = await main(["--limit", "nope"], r.overrides);

        expect(code).toBe(2);
        expect(r.errors.join("\n")).toContain("--limit must be");
        expect(r.overrides.connect).not.toHaveBeenCalled();
        expect(r.overrides.collect).not.toHaveBeenCalled();
        expect(r.overrides.disconnect).not.toHaveBeenCalled();
    });

    it("prints help and exits 0 without connecting", async () => {
        const r = runtime();
        const code = await main(["--help"], r.overrides);

        expect(code).toBe(0);
        expect(r.written.join("\n")).toContain("Usage: pnpm outbox:status");
        expect(r.overrides.connect).not.toHaveBeenCalled();
        expect(r.overrides.disconnect).not.toHaveBeenCalled();
    });

    it("connects, reports and disconnects on success", async () => {
        const r = runtime();
        const code = await main(["--limit", "2"], r.overrides);

        expect(code).toBe(0);
        expect(r.overrides.connect).toHaveBeenCalledTimes(1);
        expect(r.overrides.collect).toHaveBeenCalledWith({ limit: 2 });
        expect(r.overrides.disconnect).toHaveBeenCalledTimes(1);
        expect(r.written.join("\n")).toContain("outbox status (read-only)");
    });

    it("returns a clear error and still disconnects when the database is unavailable", async () => {
        const r = runtime({
            connect: vi.fn(async () => {
                throw new Error(
                    "connect failed for mongodb://admin:hunter2@db.internal:27017/scopewise",
                );
            }),
        });

        const code = await main([], r.overrides);
        const errors = r.errors.join("\n");

        expect(code).toBe(1);
        expect(errors).toContain("database unavailable or query failed");
        expect(errors).not.toContain("hunter2");
        expect(errors).not.toContain("mongodb://");
        expect(errors).not.toContain("db.internal");
        expect(r.overrides.disconnect).toHaveBeenCalledTimes(1);
    });

    it("returns a clear error and still disconnects when the query fails", async () => {
        const r = runtime({
            collect: vi.fn(async () => {
                throw new Error("MongoServerError: not authorized on scopewise");
            }),
        });

        const code = await main([], r.overrides);

        expect(code).toBe(1);
        expect(r.errors.join("\n")).not.toContain("MongoServerError");
        expect(r.overrides.disconnect).toHaveBeenCalledTimes(1);
    });

    it("still disconnects when disconnect itself fails", async () => {
        const r = runtime({
            disconnect: vi.fn(async () => {
                throw new Error("socket already closed");
            }),
        });

        await expect(main([], r.overrides)).resolves.toBe(0);
        expect(r.overrides.disconnect).toHaveBeenCalledTimes(1);
    });

    it("exposes the collector for direct use (no connection of its own)", () => {
        expect(typeof collectOutboxStatus).toBe("function");
    });
});
