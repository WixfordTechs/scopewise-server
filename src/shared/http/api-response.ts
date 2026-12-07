import type { Response } from "express";
import type { PaginationMeta, SuccessEnvelope } from "@shared/http/envelope.js";

/** Options for {@link ApiResponse.ok} and friends. */
export interface RespondOptions {
    readonly statusCode?: number;
    readonly message?: string;
    readonly meta?: PaginationMeta;
    readonly requestId?: string;
}

/**
 * Serialises a typed payload into the standard success envelope and writes it.
 *
 * Controllers never call `res.json` directly — going through this class
 * guarantees every success response has an identical shape.
 *
 * @example
 * ApiResponse.ok(res, user, { statusCode: 201, message: "User created" });
 */
export class ApiResponse {
    public static ok<T>(res: Response, data: T, options: RespondOptions = {}): Response {
        return ApiResponse.send(res, data, options);
    }

    public static created<T>(res: Response, data: T, message = "Resource created"): Response {
        return ApiResponse.send(res, data, { statusCode: 201, message });
    }

    public static noContent(res: Response): Response {
        return res.status(204).end();
    }

    public static paginated<T>(
        res: Response,
        data: readonly T[],
        meta: PaginationMeta,
        message = "Success",
    ): Response {
        return ApiResponse.send(res, data, { message, meta });
    }

    private static send<T>(res: Response, data: T, options: RespondOptions): Response {
        const envelope: SuccessEnvelope<T> = {
            success: true,
            statusCode: options.statusCode ?? 200,
            message: options.message ?? "Success",
            data,
            ...(options.meta && { meta: options.meta }),
            ...(options.requestId && { requestId: options.requestId }),
        };
        return res.status(envelope.statusCode).json(envelope);
    }
}
