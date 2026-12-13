import { describe, expect, it } from "vitest";
import { staff_endpoints } from "@modules/staff-auth/staff-auth.endpoints.js";
import { user_endpoints } from "@modules/user-auth/user-auth.endpoints.js";
import {
    role_permissions,
    staff_roles,
} from "@modules/staff-auth/constants/staff-auth.constants.js";

/**
 * The contract must describe the middleware stack, no more and no less.
 *
 * The endpoint lists below are the same objects the routers are built from, and
 * `tests/db/*-authorization-matrix.db.test.ts` proves those lists equal the
 * mounted routes at runtime. So this test closes the loop without a database.
 */
type Operation = {
    security?: readonly Record<string, readonly string[]>[];
    description?: string;
    responses: Record<string, unknown>;
};

type Document = {
    security?: unknown;
    paths: Record<string, Record<string, Operation>>;
    components: { securitySchemes: Record<string, unknown>; schemas: Record<string, unknown> };
};

const load = async (): Promise<Document> => {
    const { buildOpenApiDocument } = await import("@routes/docs.routes.js");
    return buildOpenApiDocument() as unknown as Document;
};

const operations = (doc: Document): { key: string; operation: Operation }[] =>
    Object.entries(doc.paths).flatMap(([path, methods]) =>
        Object.entries(methods)
            .filter(([, operation]) => typeof operation === "object" && operation !== null)
            .map(([method, operation]) => ({
                key: `${method.toUpperCase()} ${path}`,
                operation: operation as Operation,
            })),
    );

const schemeNames = (operation: Operation): string[] =>
    (operation.security ?? []).flatMap((requirement) => Object.keys(requirement));

describe("security schemes", () => {
    it("declares exactly the four real schemes", async () => {
        const doc = await load();
        expect(Object.keys(doc.components.securitySchemes).sort()).toEqual([
            "staffBffKey",
            "staffSession",
            "userBffKey",
            "userSession",
        ]);
    });

    it("no longer declares the unused JWT bearerAuth scheme", async () => {
        const doc = await load();
        expect(doc.components.securitySchemes.bearerAuth).toBeUndefined();
        expect(JSON.stringify(doc)).not.toContain("bearerAuth");
        expect(JSON.stringify(doc.components.securitySchemes)).not.toContain("bearerFormat");
    });

    it("describes the BFF keys as headers and the sessions as opaque bearer tokens", async () => {
        const doc = await load();
        const schemes = doc.components.securitySchemes as Record<
            string,
            { type: string; in?: string; name?: string; scheme?: string; description?: string }
        >;

        expect(schemes.staffBffKey).toMatchObject({ type: "apiKey", in: "header" });
        expect(schemes.userBffKey).toMatchObject({ type: "apiKey", in: "header" });
        for (const session of ["staffSession", "userSession"]) {
            expect(schemes[session]).toMatchObject({ type: "http", scheme: "bearer" });
            // No JWT claim: the runtime token is opaque and hashed at rest.
            expect(JSON.stringify(schemes[session])).not.toContain("jwt");
        }
    });

    it("uses per-operation security only", async () => {
        const doc = await load();
        expect(doc.security).toBeUndefined();
        for (const { key, operation } of operations(doc)) {
            if (!key.includes("/health")) expect(operation.security, key).toBeDefined();
        }
    });

    it("keeps health anonymous", async () => {
        const doc = await load();
        for (const { key, operation } of operations(doc)) {
            if (key.includes("/health")) expect(operation.security, key).toBeUndefined();
        }
    });
});

describe("staff operations", () => {
    it("match the endpoint registry exactly", async () => {
        const doc = await load();
        const documented = operations(doc)
            .filter(({ key }) => key.includes("/api/v1/staff"))
            .map(({ key }) => key)
            .sort();
        const expected = staff_endpoints
            .map((endpoint) => `${endpoint.method.toUpperCase()} /api/v1/staff${endpoint.path}`)
            .sort();
        expect(documented).toEqual(expected);
    });

    it("require the staff BFF key, and the session only when signed in", async () => {
        const doc = await load();

        for (const endpoint of staff_endpoints) {
            const key = `${endpoint.method.toUpperCase()} /api/v1/staff${endpoint.path}`;
            const operation = doc.paths[`/api/v1/staff${endpoint.path}`]![endpoint.method]!;
            const schemes = schemeNames(operation);

            expect(operation.security, key).toHaveLength(1);
            expect(schemes, key).toContain("staffBffKey");
            expect(schemes, key).not.toContain("userBffKey");
            expect(schemes, key).not.toContain("userSession");

            if (endpoint.access.kind === "public") {
                expect(schemes, key).not.toContain("staffSession");
            } else {
                expect(schemes, key).toContain("staffSession");
            }
        }
    });

    it("document 403 exactly where a permission is enforced", async () => {
        const doc = await load();

        for (const endpoint of staff_endpoints) {
            const key = `${endpoint.method.toUpperCase()} /api/v1/staff${endpoint.path}`;
            const operation = doc.paths[`/api/v1/staff${endpoint.path}`]![endpoint.method]!;
            const has403 = "403" in operation.responses;

            expect(has403, key).toBe(endpoint.access.kind === "permission");
        }
    });

    it("name the permission and the roles that hold it, from the SA-16 matrix", async () => {
        const doc = await load();

        for (const endpoint of staff_endpoints) {
            const access = endpoint.access;
            if (access.kind !== "permission") continue;
            const operation = doc.paths[`/api/v1/staff${endpoint.path}`]![endpoint.method]!;
            const roles = staff_roles
                .filter((role) => role_permissions[role].includes(access.permission))
                .join(", ");

            expect(operation.description, endpoint.path).toContain(
                `\`${access.permission}\` permission`,
            );
            expect(operation.description, endpoint.path).toContain(`roles: ${roles}`);
            expect(operation.description, endpoint.path).not.toContain("admin only");
        }
    });
});

describe("customer operations", () => {
    it("match the endpoint registry exactly", async () => {
        const doc = await load();
        const documented = operations(doc)
            .filter(({ key }) => key.includes("/api/v1/auth"))
            .map(({ key }) => key)
            .sort();
        const expected = user_endpoints
            .map((endpoint) => `${endpoint.method.toUpperCase()} /api/v1/auth${endpoint.path}`)
            .sort();
        expect(documented).toEqual(expected);
    });

    it("require the user BFF key, and the session only when signed in", async () => {
        const doc = await load();

        for (const endpoint of user_endpoints) {
            const key = `${endpoint.method.toUpperCase()} /api/v1/auth${endpoint.path}`;
            const operation = doc.paths[`/api/v1/auth${endpoint.path}`]![endpoint.method]!;
            const schemes = schemeNames(operation);

            expect(operation.security, key).toHaveLength(1);
            expect(schemes, key).toContain("userBffKey");
            expect(schemes, key).not.toContain("staffBffKey");
            expect(schemes, key).not.toContain("staffSession");

            if (endpoint.access.kind === "public") {
                expect(schemes, key).not.toContain("userSession");
            } else {
                expect(schemes, key).toContain("userSession");
            }
        }
    });
});

describe("money components", () => {
    it("documents Money and Currency once, with the launch currency", async () => {
        const doc = await load();
        const money = doc.components.schemas.Money as {
            properties: { amount_minor: { type: string; format?: string }; currency: unknown };
        };
        const currency = doc.components.schemas.Currency as { enum: string[] };

        expect(money.properties.amount_minor).toMatchObject({ type: "integer" });
        expect(money.properties.currency).toEqual({ $ref: "#/components/schemas/Currency" });
        expect(currency.enum).toEqual(["BDT"]);
        expect(JSON.stringify(doc.components.schemas.Money)).not.toContain("numberDecimal");
    });
});
