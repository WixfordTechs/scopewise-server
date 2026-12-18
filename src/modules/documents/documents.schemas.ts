import { z } from "zod";
import { document_kinds } from "@modules/documents/documents.service.js";

export const documentQuerySchema = z.object({ kind: z.enum(document_kinds) }).strict();

/** A generated document comes back as base64 so the browser saves a file without a second request (like the export). */
export const documentFileSchema = z
    .object({
        filename: z.string(),
        contentType: z.literal("application/pdf"),
        base64: z.string(),
    })
    .strict();
