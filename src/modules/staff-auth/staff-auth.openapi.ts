import { z } from "zod";
import type { OpenApiDocument } from "@shared/openapi/openapi.document.js";
import {
    role_permissions,
    staff_roles,
    type StaffPermission,
    type StaffRole,
} from "@modules/staff-auth/constants/staff-auth.constants.js";
import { staff_endpoints, type StaffEndpoint } from "@modules/staff-auth/staff-auth.endpoints.js";

const error_descriptions = {
    400: "Validation failed or malformed id",
    401: "Missing, invalid or expired BFF key or session",
    403: "The role lacks the required permission",
    404: "Not found",
    409: "Conflicts with the current state, or a stale version (VERSION_CONFLICT)",
    412: "A required precondition is not met (PRECONDITION_FAILED)",
    429: "Too many requests",
    503: "Staff authentication is not configured or the service is unavailable",
} as const;

const base_path = "/api/v1/staff";

const pathParams = (path: string): z.ZodObject | undefined => {
    const names = [...path.matchAll(/\{(\w+)\}/g)].map((m) => m[1]!);
    return names.length === 0
        ? undefined
        : z.object(Object.fromEntries(names.map((name) => [name, z.string()])));
};

// Roles come from the SA-16 matrix, never from a hand-written description.
const rolesHolding = (permission: StaffPermission): readonly StaffRole[] =>
    staff_roles.filter((role) => role_permissions[role].includes(permission));

const accessNote = (endpoint: StaffEndpoint): string => {
    switch (endpoint.access.kind) {
        case "public":
            return "No session needed; BFF key required.";
        case "session":
            return "Any signed-in staff member.";
        case "permission": {
            const roles = rolesHolding(endpoint.access.permission).join(", ");
            return `Requires the \`${endpoint.access.permission}\` permission (roles: ${roles}). Returns 403 when the signed-in role lacks it.`;
        }
    }
};

export const registerStaffAuthPaths = (doc: OpenApiDocument): void => {
    for (const endpoint of staff_endpoints) {
        const { success } = endpoint;
        const params = pathParams(endpoint.path);

        doc.registry.registerPath({
            method: endpoint.method,
            path: `${base_path}${endpoint.path}`,
            tags: [endpoint.tag],
            summary: endpoint.summary,
            description: accessNote(endpoint),
            security:
                endpoint.access.kind === "public"
                    ? [{ staffBffKey: [] }]
                    : [{ staffBffKey: [], staffSession: [] }],
            request: {
                ...(params && { params }),
                ...(endpoint.query && { query: endpoint.query }),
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
