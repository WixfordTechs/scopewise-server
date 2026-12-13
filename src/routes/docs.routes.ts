import { Router, type RequestHandler } from "express";
import swaggerUi from "swagger-ui-express";
import { env } from "@config/env.js";
import { service_name } from "@shared/identity.js";
import { registerUserAuthPaths } from "@modules/user-auth/user-auth.openapi.js";
import { registerStaffAuthPaths } from "@modules/staff-auth/staff-auth.openapi.js";
import { registerMoneySchemas } from "@shared/money/money.openapi.js";
import {
    OpenApiDocument,
    registerHealthPaths,
    type OpenApiDocumentObject,
} from "@shared/openapi/openapi.document.js";

/** Builds the document on first request; it never changes at runtime. */
let cached: OpenApiDocumentObject | undefined;

/**
 * Generates the OpenAPI 3.1 document from the registered Zod schemas.
 *
 * Exported so a CI step can write it to disk (see `scripts/generate-openapi.ts`)
 * and diff it between releases.
 */
export const buildOpenApiDocument = (): OpenApiDocumentObject => {
    if (cached) return cached;

    const doc = OpenApiDocument.getShared();
    registerHealthPaths(doc);
    registerStaffAuthPaths(doc);
    registerUserAuthPaths(doc);
    registerMoneySchemas(doc);

    cached = doc.toJson({
        title: `${service_name} API`,
        version: process.env.npm_package_version ?? "1.0.0",
        description:
            "Generated from the runtime Zod schemas, so it cannot drift from the implementation.",
    });

    return cached;
};

/** Serves the raw spec — useful for client generation. */
export const openApiJsonHandler: RequestHandler = (_req, res): void => {
    res.json(buildOpenApiDocument());
};

/**
 * Interactive docs at `/docs`.
 *
 * Only mounted when `METRICS_ENABLED` is on (it exposes the full route surface).
 */
export const createDocsRouter = (): Router => {
    const router = Router();

    router.get("/openapi.json", openApiJsonHandler);
    router.use("/", swaggerUi.serve, swaggerUi.setup(buildOpenApiDocument()));

    return router;
};

export const isDocsEnabled = (): boolean => env.METRICS_ENABLED;
