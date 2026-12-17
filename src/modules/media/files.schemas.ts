import { z } from "zod";

const iso = z.iso.datetime();

export const fileViewSchema = z
    .object({
        id: z.string(),
        filename: z.string(),
        contentType: z.string(),
        bytes: z.number().int(),
        /** The storage address. Public today (X-FILE-02); reaching this row is what authorizes the file. */
        url: z.string(),
        mine: z.boolean(),
        /** `unscanned` until a malware scanner is chosen (X-FILE-01). */
        scan: z.enum(["unscanned", "clean", "quarantined"]),
        createdAt: iso,
    })
    .strict();

export const fileListSchema = z.object({ files: z.array(fileViewSchema) }).strict();
