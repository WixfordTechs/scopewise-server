import { z } from "zod";

const iso = z.iso.datetime();

export const fileViewSchema = z
    .object({
        id: z.string(),
        filename: z.string(),
        contentType: z.string(),
        bytes: z.number().int(),
        /** A short-lived signed download link, minted after authorization (X-FILE-02 private delivery). */
        url: z.string(),
        /** When that link stops working. */
        urlExpiresAt: iso,
        mine: z.boolean(),
        /** `unscanned` until a malware scanner is chosen (X-FILE-01). */
        scan: z.enum(["unscanned", "clean", "quarantined"]),
        createdAt: iso,
    })
    .strict();

export const fileListSchema = z.object({ files: z.array(fileViewSchema) }).strict();
