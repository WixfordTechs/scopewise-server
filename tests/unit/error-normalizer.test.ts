import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
    BadRequestError,
    ConflictError,
    ErrorCode,
    InternalServerError,
    NotFoundError,
    UnauthorizedError,
    ValidationError,
} from "@shared/errors/app.error.js";
import { ErrorNormalizer } from "@shared/errors/error.normalizer.js";

describe("ErrorNormalizer", () => {
    describe("AppError handling", () => {
        it("preserves status, code and message for 4xx", () => {
            const result = ErrorNormalizer.normalize(new NotFoundError("User missing"));

            expect(result.statusCode).toBe(404);
            expect(result.code).toBe(ErrorCode.NOT_FOUND);
            expect(result.message).toBe("User missing");
            expect(result.isUnexpected).toBe(false);
        });

        it("uses class-specific default codes", () => {
            expect(ErrorNormalizer.normalize(new UnauthorizedError()).code).toBe(
                ErrorCode.UNAUTHORIZED,
            );
            expect(ErrorNormalizer.normalize(new ConflictError()).code).toBe(ErrorCode.CONFLICT);
        });

        it("never exposes a 5xx message", () => {
            const result = ErrorNormalizer.normalize(
                new InternalServerError("database password is hunter2"),
            );

            expect(result.statusCode).toBe(500);
            expect(result.message).toBe("Internal server error");
            expect(result.message).not.toContain("hunter2");
            expect(result.isUnexpected).toBe(true);
        });

        it("carries field errors through", () => {
            const result = ErrorNormalizer.normalize(
                new ValidationError([{ field: "email", message: "Invalid" }]),
            );

            expect(result.errors).toEqual([{ field: "email", message: "Invalid" }]);
        });
    });

    describe("Zod errors", () => {
        it("maps issues to field errors with dotted paths", () => {
            const schema = z.object({
                email: z.string().email(),
                profile: z.object({ age: z.number().min(18) }),
                tags: z.array(z.string().min(2)),
            });

            const parsed = schema.safeParse({
                email: "nope",
                profile: { age: 10 },
                tags: ["ok", "x"],
            });
            expect(parsed.success).toBe(false);

            const result = ErrorNormalizer.normalize(parsed.error);

            expect(result.statusCode).toBe(400);
            expect(result.code).toBe(ErrorCode.VALIDATION_FAILED);
            expect(result.isUnexpected).toBe(false);
            expect(result.errors?.map((e) => e.field)).toEqual(["email", "profile.age", "tags[1]"]);
        });
    });

    describe("MongoDB errors", () => {
        it("maps duplicate key (E11000) to a 409 conflict", () => {
            const err = Object.assign(new Error("E11000 duplicate key"), {
                name: "MongoServerError",
                code: 11_000,
                keyValue: { email: "taken@example.com" },
            });

            const result = ErrorNormalizer.normalize(err);

            expect(result.statusCode).toBe(409);
            expect(result.code).toBe(ErrorCode.DUPLICATE_KEY);
            expect(result.message).toContain("email");
            expect(result.isUnexpected).toBe(false);
        });

        it("maps a CastError to a 400", () => {
            const err = Object.assign(new Error("Cast to ObjectId failed"), {
                name: "CastError",
                path: "_id",
            });

            const result = ErrorNormalizer.normalize(err);

            expect(result.statusCode).toBe(400);
            expect(result.code).toBe(ErrorCode.INVALID_ID);
        });

        it("maps a mongoose ValidationError to a 400 with field errors", () => {
            const err = Object.assign(new Error("User validation failed"), {
                name: "ValidationError",
                errors: {
                    email: { path: "email", message: "Email is required" },
                    name: { path: "name", message: "Name too short" },
                },
            });

            const result = ErrorNormalizer.normalize(err);

            expect(result.statusCode).toBe(400);
            expect(result.errors).toEqual([
                { field: "email", message: "Email is required" },
                { field: "name", message: "Name too short" },
            ]);
        });

        it("maps network errors to a 503", () => {
            const err = Object.assign(new Error("connection timed out"), {
                name: "MongoNetworkError",
            });

            const result = ErrorNormalizer.normalize(err);

            expect(result.statusCode).toBe(503);
            expect(result.code).toBe(ErrorCode.DATABASE_ERROR);
            expect(result.isUnexpected).toBe(true);
        });
    });

    describe("HTTP framework errors", () => {
        it("maps body-parser payload-too-large to a 400", () => {
            const err = Object.assign(new Error("request entity too large"), {
                status: 413,
                type: "entity.too.large",
            });

            const result = ErrorNormalizer.normalize(err);

            expect(result.statusCode).toBe(400);
            expect(result.message).toBe("Request body too large");
        });

        it("maps an unknown Error to a generic 500 without leaking the message", () => {
            const result = ErrorNormalizer.normalize(new Error("secret internals"));

            expect(result.statusCode).toBe(500);
            expect(result.message).toBe("Internal server error");
            expect(result.isUnexpected).toBe(true);
        });

        it("maps a non-Error throw to a generic 500", () => {
            const result = ErrorNormalizer.normalize("just a string");

            expect(result.statusCode).toBe(500);
            expect(result.message).toBe("Internal server error");
        });
    });

    it("keeps the original error as `cause` for logging", () => {
        const original = new BadRequestError("bad");
        expect(ErrorNormalizer.normalize(original).cause).toBe(original);
    });
});
