import type { NextFunction, Request, RequestHandler, Response } from "express";
import {
    ConflictError,
    IdempotencyKeyRequiredError,
    IdempotencyKeyReusedError,
    UnauthorizedError,
} from "@shared/errors/app.error.js";
import {
    idempotencyService,
    type IdempotencyService,
} from "@shared/idempotency/idempotency.service.js";

/**
 * Opt-in idempotency middleware (M2-T05 infrastructure).
 *
 * Apply per route only: `idempotency("operation.id")` after the authn/
 * authz middleware for that route — authorization therefore re-runs
 * before any replay, and a role change between original and retry is
 * honored. This factory is intentionally NOT mounted globally: which
 * operations require a key is the N-DATA-01c scope decision, still open.
 *
 * Behavior:
 * - key from `Idempotency-Key` header (1–64 chars, strict); missing or
 *   malformed → 400 `IDEMPOTENCY_KEY_REQUIRED`;
 * - actor from server context only (`req.staff` → staff,
 *   `req.customer` → user); unauthenticated → 401 (never client-supplied);
 * - fingerprint covers method + path params + JSON body (canonical);
 *   headers excluded (volatile and secret-bearing);
 * - completed record + same fingerprint → replay stored status/body
 *   with `Idempotent-Replayed: true`;
 * - same key + different fingerprint → 422 `IDEMPOTENCY_KEY_REUSED`;
 * - same key still processing → 409 `CONFLICT`;
 * - on handler success (2xx) the response is stored for replay; on
 *   error the record is marked failed so the key can be retried.
 *
 * Replay safety: only the stored JSON body is replayed. `Set-Cookie`
 * and any credential headers are never stored or replayed — the
 * interceptor captures status+body only. Operations that mint one-time
 * secrets must not be declared required-key operations (see
 * docs/idempotency.md) — their responses would be replayable by design.
 *
 * Transaction note: the claim happens before the handler. Handlers that
 * need claim+business-write atomicity should use
 * `IdempotencyService.claimInTransaction` explicitly instead; this
 * middleware never runs external side effects inside a transaction.
 */
export const idempotency =
    (
        operationId: string,
        service: IdempotencyService = idempotencyService,
        apiVersion = "v1",
    ): RequestHandler =>
    async (req: Request, res: Response, next: NextFunction): Promise<void> => {
        try {
            const key = req.header("idempotency-key");
            if (!key || key.length < 1 || key.length > 64 || /\s/.test(key)) {
                throw new IdempotencyKeyRequiredError();
            }

            const actor = req.staff
                ? { actorType: "staff" as const, actorId: req.staff.id }
                : req.customer
                  ? { actorType: "user" as const, actorId: req.customer.id }
                  : null;
            if (!actor) throw new UnauthorizedError("Authentication required");

            const fingerprintSource = {
                method: req.method,
                params: req.params ?? {},
                body: (req.body as unknown) ?? null,
            };

            // The service fingerprints the payload itself; passing a pre-hash
            // here would hash the *hash* and make stored fingerprints
            // inconsistent with direct `claim()` callers.
            const claim = await service.claim(
                {
                    actorType: actor.actorType,
                    actorId: actor.actorId,
                    operationId,
                    apiVersion,
                    key,
                },
                fingerprintSource,
            );

            if (claim.kind === "replay") {
                res.setHeader("Idempotent-Replayed", "true");
                res.status(claim.status);
                if (claim.body !== undefined) {
                    res.setHeader("Content-Type", "application/json");
                    res.send(claim.body);
                } else {
                    res.end();
                }
                return;
            }
            if (claim.kind === "in_progress") {
                throw new ConflictError("A request with this Idempotency-Key is still in progress");
            }
            if (claim.kind === "payload_mismatch") {
                throw new IdempotencyKeyReusedError();
            }

            const { recordId, claimId } = claim;
            const originalJson = res.json.bind(res);
            let settled = false;

            const settle = (status: number, body: string | undefined): void => {
                if (settled) return;
                settled = true;
                void (async () => {
                    try {
                        if (status >= 200 && status < 300) {
                            await service.complete(
                                recordId,
                                { status, ...(body !== undefined && { body }) },
                                claimId,
                            );
                        } else {
                            await service.fail(recordId, claimId);
                        }
                    } catch {
                        // Recording must never break the response path.
                    }
                })();
            };

            res.json = ((body: unknown) => {
                settle(res.statusCode, JSON.stringify(body));
                return originalJson(body);
            }) as Response["json"];

            // Success responses that do not go through `res.json` (204, 304,
            // redirects, streams) must still be recorded as completed —
            // otherwise the key stays retryable and a client retry would
            // repeat an operation that already succeeded.
            res.once("finish", () => {
                // Non-2xx is recorded as failed by `settle`, so a retry can
                // execute again; 2xx becomes a replayable completion.
                if (!settled) settle(res.statusCode, undefined);
            });

            // Aborted request (client went away mid-handler): release the key
            // so the caller may retry.
            res.once("close", () => {
                if (!settled) settle(499, undefined);
            });

            next();
        } catch (err) {
            next(err);
        }
    };
