import { describe, expect, it } from "vitest";

/**
 * R8-02 provider contract guard: every operation in the generated OpenAPI document is reachable through
 * one of the two endpoint registries (or is a health probe), carries a summary, documents its success
 * response shape (except 204 No Content) and sends every 4xx/5xx through the shared ErrorEnvelope.
 * Consumer adapters are covered by the admin contract suite and the web proxy/screen tests.
 */
interface Operation {
    readonly summary?: string;
    readonly responses: Record<
        string,
        { readonly content?: Record<string, { readonly schema?: unknown }> }
    >;
}

interface SchemaObject {
    readonly type?: string;
    readonly enum?: readonly unknown[];
    readonly properties?: Readonly<Record<string, SchemaObject>>;
    readonly required?: readonly string[];
}

interface OperationWithSchemas extends Operation {
    readonly requestBody?: {
        readonly content?: Readonly<Record<string, { readonly schema?: SchemaObject }>>;
    };
    readonly responses: Record<
        string,
        {
            readonly content?: Readonly<Record<string, { readonly schema?: SchemaObject }>>;
        }
    >;
}

interface Document {
    readonly paths: Record<string, Record<string, Operation | unknown>>;
}

const operation = (doc: Document, path: string, method: string): OperationWithSchemas => {
    const value = doc.paths[path]?.[method];
    if (!value) throw new Error(`missing ${method} ${path}`);
    return value as OperationWithSchemas;
};

const load = async (): Promise<Document> => {
    const { buildOpenApiDocument } = await import("@routes/docs.routes.js");
    return buildOpenApiDocument() as unknown as Document;
};

const isOperation = (value: unknown): value is Operation =>
    typeof value === "object" && value !== null && "responses" in value;

describe("OpenAPI contract integrity (R8-02)", () => {
    it("documents only the two product namespaces and the health probes", async () => {
        const doc = await load();
        const paths = Object.keys(doc.paths).sort();
        const outside = paths.filter(
            (path) =>
                !path.startsWith("/api/v1/staff") &&
                !path.startsWith("/api/v1/auth") &&
                path !== "/health/live" &&
                path !== "/health/ready",
        );
        expect(outside).toEqual([]);
        expect(paths).toContain("/health/live");
        expect(paths).toContain("/health/ready");
    });

    it("documented staff preference, change-request note and document review contracts are pinned", async () => {
        const doc = await load();
        const options = [30, 60, 480, 720];

        const preferences = operation(doc, "/api/v1/staff/auth/me/preferences", "patch").requestBody
            ?.content?.["application/json"]?.schema;
        expect(preferences?.required).toEqual(["sessionIdleMinutes"]);
        expect(preferences?.properties?.sessionIdleMinutes?.enum).toEqual(options);

        const me = operation(doc, "/api/v1/staff/auth/me", "get").responses["200"]?.content?.[
            "application/json"
        ]?.schema;
        expect(me?.properties?.data?.properties?.sessionIdleMinutes?.enum).toEqual(options);

        const note = operation(doc, "/api/v1/staff/change-requests/{id}/notes", "post").requestBody
            ?.content?.["application/json"]?.schema;
        expect(note?.required).toEqual(["text"]);
        expect(note?.properties).toHaveProperty("text");
        expect(note?.properties).not.toHaveProperty("note");

        const review = operation(
            doc,
            "/api/v1/staff/verification/applications/{applicationId}/documents/{mediaId}/review",
            "post",
        ).requestBody?.content?.["application/json"]?.schema;
        expect(review?.properties?.decision?.enum).toEqual(["accept", "reject"]);
    });

    it("gives every operation a summary, a success shape and error envelopes", async () => {
        const doc = await load();
        const problems: string[] = [];
        for (const [path, methods] of Object.entries(doc.paths)) {
            for (const [method, operation] of Object.entries(methods)) {
                if (!isOperation(operation)) continue;
                const key = `${method.toUpperCase()} ${path}`;
                if (!operation.summary || operation.summary.trim().length === 0) {
                    problems.push(`${key}: no summary`);
                }
                const codes = Object.keys(operation.responses);
                if (!codes.some((code) => /^2\d\d$/.test(code))) {
                    problems.push(`${key}: no success response`);
                }
                for (const [code, response] of Object.entries(operation.responses)) {
                    if (/^2\d\d$/.test(code) && code !== "204") {
                        const schema = response.content?.["application/json"]?.schema;
                        if (!schema) problems.push(`${key} ${code}: no JSON schema`);
                    }
                    if (/^[45]\d\d$/.test(code)) {
                        if (!JSON.stringify(response).includes("ErrorEnvelope")) {
                            problems.push(`${key} ${code}: not an ErrorEnvelope`);
                        }
                    }
                }
            }
        }
        expect(problems).toEqual([]);
    });
});
