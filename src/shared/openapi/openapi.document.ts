import {
    OpenApiGeneratorV31,
    OpenAPIRegistry,
    extendZodWithOpenApi,
} from "@asteasolutions/zod-to-openapi";
import { z } from "zod";
import { ErrorCode, error_status } from "@shared/errors/app.error.js";
import {
    cursor_pagination_schema,
    offset_pagination_schema,
    pagination_default_limit,
    pagination_max_limit,
    paginationMetaSchema,
} from "@shared/http/pagination.js";

// Must run before any `.openapi()` call; idempotent.
extendZodWithOpenApi(z);

/** Metadata describing the API, overridable per deployment. */
export interface OpenApiInfo {
    readonly title: string;
    readonly version: string;
    readonly description?: string;
    readonly serverUrl?: string;
}

/** Structural subset of an OpenAPI 3.1 document (avoids depending on openapi3-ts directly). */
export interface OpenApiDocumentObject {
    readonly openapi: string;
    readonly info: { readonly title: string; readonly version: string };
    readonly paths?: Record<string, unknown>;
}

/**
 * Zod → OpenAPI 3.1 generator.
 *
 * Schemas are registered once here and reused for both runtime validation and
 * documentation, so a schema change can never leave the docs stale — the
 * failure mode that makes hand-written specs worthless.
 *
 * @example
 * // inside a module's schema file
 * export const createUserSchema = z.object({ email: z.email() }).openapi("CreateUser");
 */
export class OpenApiDocument {
    private static shared: OpenApiDocument | undefined;

    public readonly registry = new OpenAPIRegistry();
    /** Registered error envelope, reusable as a `$ref` in any path. */
    public errorEnvelope!: ReturnType<typeof z.object>;

    /** Registers reusable error/success envelopes and security schemes. */
    public static getShared(): OpenApiDocument {
        OpenApiDocument.shared ??= OpenApiDocument.buildShared();
        return OpenApiDocument.shared;
    }

    private static buildShared(): OpenApiDocument {
        const doc = new OpenApiDocument();

        doc.registry.register(
            "FieldError",
            z.object({
                field: z.string().openapi({ example: "email" }),
                message: z.string().openapi({ example: "Invalid email address" }),
            }),
        );

        const fieldError = z.object({
            field: z.string(),
            message: z.string(),
        });

        doc.registry.registerComponent("securitySchemes", "staffBffKey", {
            type: "apiKey",
            in: "header",
            name: "x-staff-bff-key",
            description: "Shared secret held only by the admin BFF.",
        });
        doc.registry.registerComponent("securitySchemes", "staffSession", {
            type: "http",
            scheme: "bearer",
            description: "Opaque staff session token returned by sign-in.",
        });

        doc.registry.registerComponent("securitySchemes", "userBffKey", {
            type: "apiKey",
            in: "header",
            name: "x-user-bff-key",
            description: "Shared secret held only by the customer web BFF.",
        });
        doc.registry.registerComponent("securitySchemes", "userSession", {
            type: "http",
            scheme: "bearer",
            description: "Opaque customer session token returned by sign-in.",
        });

        // One documented status per code (N-DATA-01d). Generated from the same
        // table the runtime uses, so the spec cannot drift from the behaviour.
        const errorCode = doc.registry.register(
            "ErrorCode",
            z.enum(Object.values(ErrorCode) as [ErrorCode, ...ErrorCode[]]).openapi({
                description: [
                    "Stable machine-readable code. Clients branch on this, never on `message`.",
                    "",
                    "Code → HTTP status:",
                    ...Object.entries(error_status).map(
                        ([code, status]) => `- \`${code}\` → ${status}`,
                    ),
                ].join("\n"),
            }),
        );

        doc.errorEnvelope = doc.registry.register(
            "ErrorEnvelope",
            z.object({
                success: z.literal(false),
                error: z.object({
                    code: errorCode,
                    message: z.string(),
                    requestId: z.string().optional(),
                    errors: z.array(fieldError).optional(),
                    details: z.unknown().optional(),
                }),
            }),
        );

        doc.registry.register(
            "HealthStatus",
            z.object({
                status: z.enum(["ok", "degraded"]),
                database: z.enum(["up", "down"]),
                uptimeSeconds: z.number(),
                environment: z.string(),
                version: z.string(),
            }),
        );

        // List conventions (N-DATA-01b). Registered once so a list endpoint
        // references them instead of re-declaring the same parameters.
        doc.registry.register(
            "PaginationMeta",
            z.object({ ...paginationMetaSchema.shape }).openapi({
                description:
                    "Pagination metadata. `total`/`totalPages` appear only on offset lists; " +
                    "`cursor` appears only on cursor lists and is null on the last page.",
            }),
        );
        doc.registry.register(
            "OffsetPaginationQuery",
            z.object({ ...offset_pagination_schema.shape }).openapi({
                description: `Offset paging for tables that need page numbers and totals. \`limit\` defaults to ${pagination_default_limit} and is capped at ${pagination_max_limit}.`,
            }),
        );
        doc.registry.register(
            "CursorPaginationQuery",
            z.object({ ...cursor_pagination_schema.shape }).openapi({
                description:
                    "Cursor paging for append-heavy lists. The cursor is opaque and comes from the previous page's `meta.cursor`.",
            }),
        );

        return doc;
    }

    /** Produces the final OpenAPI 3.1 document object. */
    public toJson(info: OpenApiInfo): OpenApiDocumentObject {
        const generator = new OpenApiGeneratorV31(this.registry.definitions);

        return generator.generateDocument({
            openapi: "3.1.0",
            info: {
                title: info.title,
                version: info.version,
                ...(info.description && { description: info.description }),
            },
            servers: [{ url: info.serverUrl ?? "/" }],
            tags: [
                { name: "Health", description: "Liveness and readiness probes" },
                { name: "System", description: "Operational endpoints" },
                {
                    name: "Staff auth",
                    description: "Staff sign-in, sessions, invitations, password reset",
                },
                {
                    name: "Staff management",
                    description: "Staff members, roles, suspension, live sessions",
                },
                {
                    name: "Customer auth",
                    description:
                        "Customer sign-up, email verification, sign-in, Google, password reset, sessions",
                },
                { name: "Audit log", description: "Append-only record of staff security events" },
                {
                    name: "Overview",
                    description:
                        "Admin overview dashboard: viewer, period, counted or ledger-derived KPIs, and truthful unavailable reasons",
                },
                {
                    name: "Platform settings",
                    description:
                        "Read-only settings status: every section is pending on its owning decision",
                },
                {
                    name: "Notifications",
                    description: "Session-scoped staff notification feed (own records only)",
                },
                {
                    name: "Global search",
                    description:
                        "Permission-scoped admin search over existing identity collections",
                },
            ],
        });
    }
}

/** Registers the health routes in the document. */
export const registerHealthPaths = (doc: OpenApiDocument): void => {
    doc.registry.registerPath({
        method: "get",
        path: "/health/live",
        tags: ["Health"],
        summary: "Liveness probe",
        description: "Returns 200 while the process is running. Never touches the database.",
        responses: {
            200: {
                description: "Process is alive",
                content: {
                    "application/json": {
                        schema: z.object({
                            success: z.literal(true),
                            statusCode: z.literal(200),
                            message: z.string(),
                            data: z.object({
                                status: z.literal("ok"),
                                uptimeSeconds: z.number(),
                            }),
                        }),
                    },
                },
            },
        },
    });

    doc.registry.registerPath({
        method: "get",
        path: "/health/ready",
        tags: ["Health"],
        summary: "Readiness probe",
        description:
            "Ready only when startup completed, shutdown has not begun, the scheduler is started and MongoDB answers a ping on the existing connection. Returns 503 otherwise so load balancers stop routing traffic here. Optional subsystems (notifications, storage and malware scanner) are reported in `dependencies` and do not block readiness.",
        responses: {
            200: {
                description: "Ready to serve traffic",
                content: {
                    "application/json": {
                        schema: z.object({
                            success: z.literal(true),
                            statusCode: z.literal(200),
                            message: z.string(),
                            data: z.object({
                                status: z.enum(["ok", "degraded"]),
                                database: z.enum(["up", "down"]),
                                dependencies: z.object({
                                    database: z.enum(["up", "down"]),
                                    scheduler: z.enum([
                                        "healthy",
                                        "degraded",
                                        "unavailable",
                                        "not_configured",
                                    ]),
                                    notifications: z.enum([
                                        "healthy",
                                        "degraded",
                                        "unavailable",
                                        "not_configured",
                                    ]),
                                    storage: z.enum([
                                        "healthy",
                                        "degraded",
                                        "unavailable",
                                        "not_configured",
                                    ]),
                                    malwareScanner: z.enum([
                                        "healthy",
                                        "degraded",
                                        "unavailable",
                                        "not_configured",
                                    ]),
                                }),
                                uptimeSeconds: z.number(),
                                environment: z.string(),
                                version: z.string(),
                            }),
                        }),
                    },
                },
            },
            503: {
                description: "Database unreachable (SERVICE_UNAVAILABLE)",
                content: { "application/json": { schema: doc.errorEnvelope } },
            },
        },
    });
};
