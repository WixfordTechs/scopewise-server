import { describe, expect, it } from "vitest";
import { z } from "zod";
import type { ZodError } from "zod";
import {
    AppError,
    BadRequestError,
    ConflictError,
    ForbiddenError,
    InternalServerError,
    InvalidIdError,
    NotFoundError,
    PreconditionFailedError,
    ServiceUnavailableError,
    TooManyRequestsError,
    UnauthorizedError,
    UnprocessableEntityError,
    ValidationError,
    VersionConflictError,
    ErrorCode,
    error_status,
    statusForCode,
} from "@shared/errors/app.error.js";
import { ErrorNormalizer } from "@shared/errors/error.normalizer.js";

const codes = Object.values(ErrorCode);
const error_statuses = new Set([400, 401, 403, 404, 408, 409, 412, 422, 429, 500, 503]);

/**
 * Statuses a call site deliberately overrides with `httpStatus`, recorded so a
 * regression in the registry is visible rather than silently accepted.
 * Both predate the registry (server behaviour, kept for compatibility).
 */
const documented_overrides = [
    { code: ErrorCode.REQUEST_TIMEOUT, registry: 408, used: 503 },
    { code: ErrorCode.INVALID_TOKEN, registry: 400, used: 401 },
];

describe("code → status registry", () => {
    it("maps every code exactly once and nothing else", () => {
        expect(Object.keys(error_status).sort()).toEqual([...codes].sort());
        expect(new Set(codes).size).toBe(codes.length);
    });

    it("uses only real HTTP error statuses", () => {
        for (const [code, status] of Object.entries(error_status)) {
            expect(error_statuses.has(status), `${code} → ${status}`).toBe(true);
            expect(status).toBeGreaterThanOrEqual(400);
            expect(status).toBeLessThan(600);
        }
    });

    it("keeps the previously shipped statuses unchanged", () => {
        expect(error_status).toMatchObject({
            VALIDATION_FAILED: 400,
            BAD_REQUEST: 400,
            INVALID_ID: 400,
            INVALID_TOKEN: 400,
            CAPTCHA_FAILED: 400,
            UNAUTHORIZED: 401,
            INVALID_CREDENTIALS: 401,
            TOKEN_EXPIRED: 401,
            FORBIDDEN: 403,
            EMAIL_NOT_VERIFIED: 403,
            NOT_FOUND: 404,
            ROUTE_NOT_FOUND: 404,
            CONFLICT: 409,
            DUPLICATE_KEY: 409,
            UNPROCESSABLE_ENTITY: 422,
            REQUEST_TIMEOUT: 408,
            RATE_LIMITED: 429,
            INTERNAL_ERROR: 500,
            DATABASE_ERROR: 500,
            SERVICE_UNAVAILABLE: 503,
        });
    });

    it("adds the two approved codes at their documented statuses", () => {
        expect(statusForCode(ErrorCode.VERSION_CONFLICT)).toBe(409);
        expect(statusForCode(ErrorCode.PRECONDITION_FAILED)).toBe(412);
    });

    it("contains the idempotency codes registered with the M2-T05 infrastructure", () => {
        expect(codes).toContain("IDEMPOTENCY_KEY_REUSED");
        expect(codes).toContain("IDEMPOTENCY_KEY_REQUIRED");
        expect(statusForCode(ErrorCode.IDEMPOTENCY_KEY_REQUIRED)).toBe(400);
        expect(statusForCode(ErrorCode.IDEMPOTENCY_KEY_REUSED)).toBe(422);
    });

    it("fails closed to 500 for an unknown code", () => {
        expect(statusForCode("SOMETHING_FROM_THE_FUTURE")).toBe(500);
    });

    it("records the known call-site overrides explicitly", () => {
        for (const row of documented_overrides) {
            expect(error_status[row.code]).toBe(row.registry);
            expect(row.used).not.toBe(row.registry);
        }
    });
});

describe("AppError hierarchy uses the registry", () => {
    const cases: readonly [AppError, number, ErrorCode][] = [
        [new BadRequestError(), 400, ErrorCode.BAD_REQUEST],
        [new UnauthorizedError(), 401, ErrorCode.UNAUTHORIZED],
        [new ForbiddenError(), 403, ErrorCode.FORBIDDEN],
        [new NotFoundError(), 404, ErrorCode.NOT_FOUND],
        [new ConflictError(), 409, ErrorCode.CONFLICT],
        [new VersionConflictError(), 409, ErrorCode.VERSION_CONFLICT],
        [new PreconditionFailedError(), 412, ErrorCode.PRECONDITION_FAILED],
        [new UnprocessableEntityError(), 422, ErrorCode.UNPROCESSABLE_ENTITY],
        [new TooManyRequestsError(), 429, ErrorCode.RATE_LIMITED],
        [new InternalServerError(), 500, ErrorCode.INTERNAL_ERROR],
        [new ServiceUnavailableError(), 503, ErrorCode.SERVICE_UNAVAILABLE],
        [new InvalidIdError(), 400, ErrorCode.INVALID_ID],
    ];

    it.each(cases)("%s carries its registry status", (error, status, code) => {
        expect(error.httpStatus).toBe(status);
        expect(error.code).toBe(code);
        expect(statusForCode(error.code)).toBe(status);
    });

    it("keeps a field-level validation error at 400 VALIDATION_FAILED", () => {
        const error = new ValidationError([{ field: "email", message: "required" }]);
        expect(error.httpStatus).toBe(400);
        expect(error.code).toBe(ErrorCode.VALIDATION_FAILED);
        expect(error.errors).toEqual([{ field: "email", message: "required" }]);
    });

    it("lets the base class take an explicit status", () => {
        const error = new AppError("teapot", { code: ErrorCode.BAD_REQUEST, httpStatus: 418 });
        expect(error.httpStatus).toBe(418);
        expect(error.code).toBe(ErrorCode.BAD_REQUEST);
    });

    it("keeps each subclass pinned to its own status (existing behaviour)", () => {
        const error = new BadRequestError("custom", { httpStatus: 418 });
        expect(error.httpStatus).toBe(400);
        expect(error.code).toBe(ErrorCode.BAD_REQUEST);
    });

    it("defaults an unknown AppError to 500 without exposing it", () => {
        const error = new AppError("boom");
        expect(error.code).toBe(ErrorCode.INTERNAL_ERROR);
        expect(error.httpStatus).toBe(500);
        expect(error.isExposed()).toBe(false);
    });

    it("never exposes a 5xx message", () => {
        const normalized = ErrorNormalizer.normalize(new InternalServerError("database exploded"));
        expect(normalized.message).toBe("Internal server error");
        expect(normalized.code).toBe(ErrorCode.INTERNAL_ERROR);
        expect(normalized.isUnexpected).toBe(true);
    });
});

describe("Zod and malformed error mapping", () => {
    it("maps a Zod failure to VALIDATION_FAILED with field paths", () => {
        const schema = z.object({
            email: z.email(),
            items: z.array(z.object({ name: z.string().min(1) })),
        });

        let failure: ZodError | undefined;
        try {
            schema.parse({ email: "nope", items: [{ name: "" }] });
        } catch (error) {
            failure = error as ZodError;
        }

        const normalized = ErrorNormalizer.normalize(failure);
        expect(normalized.statusCode).toBe(400);
        expect(normalized.code).toBe(ErrorCode.VALIDATION_FAILED);
        expect(normalized.errors?.map((entry) => entry.field)).toEqual(["email", "items[0].name"]);
        expect(normalized.isUnexpected).toBe(false);
    });

    it("maps an unknown thrown value to a generic 500", () => {
        for (const thrown of ["a string", 42, null, undefined, { weird: true }]) {
            const normalized = ErrorNormalizer.normalize(thrown);
            expect(normalized.statusCode).toBe(500);
            expect(normalized.code).toBe(ErrorCode.INTERNAL_ERROR);
            expect(normalized.message).toBe("Internal server error");
        }
    });

    it("maps a native Error to a generic 500 without leaking its message", () => {
        const normalized = ErrorNormalizer.normalize(new Error("secret prompt text"));
        expect(normalized.statusCode).toBe(500);
        expect(normalized.message).toBe("Internal server error");
        expect(normalized.cause).toBeInstanceOf(Error);
    });

    it("keeps the envelope contract for a normalised 4xx", () => {
        const normalized = ErrorNormalizer.normalize(
            new VersionConflictError("The review changed since you opened it."),
        );
        expect(normalized).toMatchObject({
            statusCode: 409,
            code: ErrorCode.VERSION_CONFLICT,
            message: "The review changed since you opened it.",
            isUnexpected: false,
        });
    });
});
