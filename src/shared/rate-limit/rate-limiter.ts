import type { Request, RequestHandler } from "express";
import rateLimit, { ipKeyGenerator, type Store } from "express-rate-limit";
import { env } from "@config/env.js";
import { TooManyRequestsError } from "@shared/errors/app.error.js";
import { MongoRateLimitStore } from "@shared/rate-limit/mongo-rate-limit.store.js";

export interface RateLimiterOptions {
    readonly name: string;
    readonly windowMs: number;
    readonly limit: number;
    readonly shared?: boolean;
    readonly skipSuccessfulRequests?: boolean;
    readonly keyGenerator?: (req: Request) => string;
    readonly skip?: (req: Request) => boolean;
}

export const clientIpKey = (req: Request): string => ipKeyGenerator(req.ip ?? "unknown");

const createStore = (name: string, shared: boolean): Store | undefined =>
    shared && env.RATE_LIMIT_STORE === "mongo" ? new MongoRateLimitStore(name) : undefined;

export const createRateLimiter = (options: RateLimiterOptions): RequestHandler => {
    const store = createStore(options.name, options.shared ?? false);
    return rateLimit({
        windowMs: options.windowMs,
        limit: options.limit,
        standardHeaders: "draft-8",
        legacyHeaders: false,
        skipSuccessfulRequests: options.skipSuccessfulRequests ?? false,
        keyGenerator: options.keyGenerator ?? clientIpKey,
        ...(options.skip && { skip: options.skip }),
        ...(store && { store }),
        handler: (_req, _res, next) => {
            next(new TooManyRequestsError());
        },
    });
};

export const isHealthRequest = (req: Request): boolean => req.path.startsWith("/health");

/** A request that only reads: allowed a bigger budget than a mutation, still bounded. */
export const isReadOnlyRequest = (req: Request): boolean =>
    req.method === "GET" || req.method === "HEAD";
