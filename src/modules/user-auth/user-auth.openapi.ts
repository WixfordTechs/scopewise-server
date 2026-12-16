import { z } from "zod";
import type { OpenApiDocument } from "@shared/openapi/openapi.document.js";
import { user_endpoints } from "@modules/user-auth/user-auth.endpoints.js";

const error_descriptions = {
    400: "Validation failed, malformed id, invalid code or link, or captcha failed",
    401: "Missing or invalid BFF key or session, or invalid credentials",
    403: "Email not verified, or the account has no password yet",
    404: "Not found",
    409: "The profile was saved elsewhere; reload to get the current version",
    412: "A precondition is not met yet (evidence missing, reapply window closed, or the record already decided)",
    429: "Too many requests",
    503: "Customer authentication is not configured or the service is unavailable",
} as const;

const base_path = "/api/v1/auth";

export const registerUserAuthPaths = (doc: OpenApiDocument): void => {
    for (const endpoint of user_endpoints) {
        const { success } = endpoint;
        const names = [...endpoint.path.matchAll(/\{(\w+)\}/g)].map((m) => m[1]!);
        const params =
            names.length > 0
                ? z.object(Object.fromEntries(names.map((name) => [name, z.string()])))
                : undefined;

        doc.registry.registerPath({
            method: endpoint.method,
            path: `${base_path}${endpoint.path}`,
            tags: ["Customer auth"],
            summary: endpoint.summary,
            description:
                endpoint.access.kind === "public"
                    ? "No session needed; BFF key required."
                    : "Any signed-in customer.",
            security:
                endpoint.access.kind === "public"
                    ? [{ userBffKey: [] }]
                    : [{ userBffKey: [], userSession: [] }],
            request: {
                ...(params && { params }),
                ...(endpoint.query && { query: endpoint.query as z.ZodObject }),
                ...(endpoint.body && {
                    body: { content: { "application/json": { schema: endpoint.body } } },
                }),
            },
            responses: {
                [success.status]: {
                    description: success.description,
                    ...(success.status !== 204 && {
                        content: {
                            "application/json": {
                                schema: z.object({
                                    success: z.literal(true),
                                    statusCode: z.literal(success.status),
                                    message: z.string(),
                                    data: success.data ?? z.null(),
                                }),
                            },
                        },
                    }),
                },
                ...Object.fromEntries(
                    endpoint.errors.map((status) => [
                        status,
                        {
                            description: error_descriptions[status],
                            content: { "application/json": { schema: doc.errorEnvelope } },
                        },
                    ]),
                ),
            },
        });
    }
};
