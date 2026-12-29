import type { NextFunction, Request, RequestHandler, Response } from "express";
import { env } from "@config/env.js";
import { MetricsRegistry } from "@middleware/metrics.middleware.js";
import { ServiceUnavailableError } from "@shared/errors/app.error.js";

/** Retry hint sent with an overload rejection; slots free as active uploads finish. */
export const upload_retry_after_seconds = 1;

/**
 * Bounded admission for memory-intensive upload requests.
 *
 * Mount this on an upload route **before `express.raw`** so an overloaded server refuses the request without
 * buffering its body. The slot is held from admission until the response finishes or the connection closes,
 * covering body parsing, malware scanning, storage and rollback paths. There is no waiting queue: a queue would
 * retain request/buffer references and make overload behavior timing-dependent, so excess work is rejected
 * immediately with 503 + Retry-After.
 */
export class UploadConcurrencyGate {
    private active = 0;

    constructor(private readonly limit: () => number = () => env.UPLOAD_CONCURRENCY) {}

    public activeCount(): number {
        return this.active;
    }

    public middleware(): RequestHandler {
        return (req: Request, res: Response, next: NextFunction): void => {
            // The connection can close during auth before reaching this middleware; never reserve a slot for it.
            if (req.aborted || req.destroyed || res.destroyed || res.writableEnded) {
                next();
                return;
            }

            const metrics = MetricsRegistry.get();
            if (this.active >= this.limit()) {
                metrics.uploadConcurrencyRejectionsTotal.inc();
                res.setHeader("Retry-After", String(upload_retry_after_seconds));
                next(
                    new ServiceUnavailableError("Upload processing is busy. Try again shortly.", {
                        details: { retryAfterSeconds: upload_retry_after_seconds },
                    }),
                );
                return;
            }

            this.active += 1;
            metrics.uploadActiveOperations.set(this.active);

            let released = false;
            const release = (): void => {
                if (released) return;
                released = true;
                res.off("finish", release);
                res.off("close", release);
                res.off("error", release);
                req.off("aborted", release);
                this.active -= 1;
                MetricsRegistry.get().uploadActiveOperations.set(this.active);
            };

            res.once("finish", release);
            res.once("close", release);
            res.once("error", release);
            req.once("aborted", release);
            next();
        };
    }
}

export const uploadConcurrencyGate = new UploadConcurrencyGate();

/** Per-route upload admission middleware; see {@link UploadConcurrencyGate}. */
export const requireUploadSlot = (): RequestHandler => uploadConcurrencyGate.middleware();
