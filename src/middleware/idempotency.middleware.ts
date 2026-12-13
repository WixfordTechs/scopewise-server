import type { NextFunction, Request, RequestHandler, Response } from "express";
import {
    BadRequestError,
    ConflictError,
    IdempotencyKeyRequiredError,
    IdempotencyKeyReusedError,
    UnauthorizedError,
} from "@shared/errors/app.error.js";
import {
    fingerprintPayload,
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
            const payloadHash = fingerprintPayload(fingerprintSource);

            const claim = await service.claim(
                {
                    actorType: actor.actorType,
                    actorId: actor.actorId,
                    operationId,
                    apiVersion,
                    key,
                },
                { __fingerprint: payloadHash },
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

            const recordId = claim.recordId;
            const originalJson = res.json.bind(res);
            let settled = false;
            res.json = ((body: unknown) => {
                if (!settled) {
                    settled = true;
                    const status = res.statusCode;
                    void (async () => {
                        try {
                            if (status >= 200 && status < 300) {
                                await service.complete(recordId, {
                                    status,
                                    body: JSON.stringify(body),
                                });
                            } else {
                                await service.fail(recordId);
                            }
                        } catch {
                            // Recording must never break the response path.
                        }
                    })();
                }
                return originalJson(body);
            }) as Response["json"];

            res.once("close", () => {
                if (!settled) {
                    settled = true;
                    void service.fail(recordId).catch(() => undefined);
                }
            });

            next();
        } catch (err) {
            if (err instanceof BadRequestError && err.code === "IDEMPOTENCY_KEY_REQUIRED") {
                next(err);
                return;
            }
            next(err);
        }
    };
