import express from "express";
import request from "supertest";
import { afterEach, describe, expect, it } from "vitest";
import { ErrorMiddleware } from "@middleware/error.middleware.js";
import { setErrorReporter, type ErrorReport } from "@shared/errors/error-reporter.js";
import {
    ErrorCode,
    PreconditionFailedError,
    VersionConflictError,
} from "@shared/errors/app.error.js";
import { ValidationError } from "@shared/errors/app.error.js";

/** A minimal app: only the error handler under test is real. */
const app = express();
app.use(express.json());

app.get("/conflict", () => {
    throw new VersionConflictError("The record changed since you read it.");
});
app.post("/precondition", () => {
    throw new PreconditionFailedError("Connect an agency before funding a milestone.");
});
app.get("/validation", () => {
    throw new ValidationError([{ field: "limit", message: "Too big" }]);
});
app.get("/bug", () => {
    throw new Error("secret internal detail");
});
app.get("/async-bug", () => {
    return Promise.reject(new Error("another secret"));
});
app.use(ErrorMiddleware.handle());

describe("error envelope contract", () => {
    it("returns the documented envelope for a version conflict", async () => {
        const res = await request(app).get("/conflict");

        expect(res.status).toBe(409);
        expect(res.body).toMatchObject({
            success: false,
            error: {
                code: ErrorCode.VERSION_CONFLICT,
                message: "The record changed since you read it.",
            },
        });
        expect(Object.keys(res.body)).toEqual(["success", "error"]);
    });

    it("returns 412 for a failed precondition", async () => {
        const res = await request(app).post("/precondition");

        expect(res.status).toBe(412);
        expect(res.body.error.code).toBe(ErrorCode.PRECONDITION_FAILED);
    });

    it("returns field-level detail for a validation failure", async () => {
        const res = await request(app).get("/validation");

        expect(res.status).toBe(400);
        expect(res.body.error).toMatchObject({
            code: ErrorCode.VALIDATION_FAILED,
            errors: [{ field: "limit", message: "Too big" }],
        });
    });

    it("hides internals of an unexpected error", async () => {
        for (const path of ["/bug", "/async-bug"]) {
            const res = await request(app).get(path);

            expect(res.status).toBe(500);
            expect(res.body.error.code).toBe(ErrorCode.INTERNAL_ERROR);
            expect(res.body.error.message).toBe("Internal server error");
            expect(JSON.stringify(res.body)).not.toContain("secret");
            expect(res.body.error.stack).toBeUndefined();
        }
    });
});

describe("unexpected-error tracking hook", () => {
    afterEach(() => setErrorReporter(null));

    it("reports bounded fields only and never leaks them into the response", async () => {
        const reports: ErrorReport[] = [];
        setErrorReporter((report) => reports.push(report));

        const res = await request(app).get("/bug?token=abc123");

        expect(res.status).toBe(500);
        expect(reports).toHaveLength(1);
        expect(reports[0]).toMatchObject({
            code: ErrorCode.INTERNAL_ERROR,
            statusCode: 500,
            method: "GET",
            route: "/bug",
            environment: expect.any(String),
            occurredAt: expect.any(String),
        });
        expect(JSON.stringify(reports[0])).not.toMatch(/secret|token|cookie|authorization/i);
    });

    it("ignores a failing reporter so telemetry cannot break the response", async () => {
        setErrorReporter(() => {
            throw new Error("reporter failed");
        });

        const res = await request(app).get("/bug");
        expect(res.status).toBe(500);
        expect(res.body.error.code).toBe(ErrorCode.INTERNAL_ERROR);
    });
});

describe("the generated OpenAPI document", () => {
    it("documents every code with its status and references ErrorEnvelope everywhere", async () => {
        const { buildOpenApiDocument } = await import("@routes/docs.routes.js");
        const { error_status } = await import("@shared/errors/app.error.js");

        const doc = buildOpenApiDocument() as unknown as {
            paths: Record<string, Record<string, { responses?: Record<string, unknown> }>>;
            components: { schemas: Record<string, unknown> };
        };

        const schemas = doc.components.schemas;
        const errorCode = schemas.ErrorCode as { enum?: string[]; description?: string };
        expect([...(errorCode.enum ?? [])].sort()).toEqual(Object.keys(error_status).sort());

        for (const [code, status] of Object.entries(error_status)) {
            expect(errorCode.description).toContain(`\`${code}\` → ${status}`);
        }

        // The envelope references the component, so the enum is declared once.
        const envelope = JSON.stringify(schemas.ErrorEnvelope);
        expect(envelope).toContain("#/components/schemas/ErrorCode");
        expect(envelope).not.toContain("VALIDATION_FAILED");

        let checked = 0;
        for (const [path, operations] of Object.entries(doc.paths)) {
            for (const [method, operation] of Object.entries(operations)) {
                for (const [status, response] of Object.entries(operation.responses ?? {})) {
                    if (status.startsWith("4") || status.startsWith("5")) {
                        expect(
                            JSON.stringify(response),
                            `${method.toUpperCase()} ${path} ${status}`,
                        ).toContain("#/components/schemas/ErrorEnvelope");
                        checked += 1;
                    }
                }
            }
        }
        expect(checked).toBeGreaterThan(100);
    }, 20_000);
});
