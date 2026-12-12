import type { ClientRateLimitInfo, IncrementResponse, Options, Store } from "express-rate-limit";
import { RateLimitModel } from "@shared/rate-limit/rate-limit.model.js";

const duplicate_key_code = 11_000;

export class MongoRateLimitStore implements Store {
    public readonly localKeys = false;
    public prefix: string;
    private windowMs = 60_000;

    constructor(prefix: string) {
        this.prefix = `${prefix}:`;
    }

    public init(options: Options): void {
        this.windowMs = options.windowMs;
    }

    public async get(key: string): Promise<ClientRateLimitInfo | undefined> {
        const doc = await RateLimitModel.findOne({
            _id: this.prefixed(key),
            resetAt: { $gt: new Date() },
        })
            .lean()
            .exec();
        return doc ? { totalHits: doc.hits, resetTime: doc.resetAt } : undefined;
    }

    public async increment(key: string): Promise<IncrementResponse> {
        try {
            return await this.upsertHit(key);
        } catch (err) {
            if ((err as { code?: number }).code !== duplicate_key_code) throw err;
            return this.upsertHit(key);
        }
    }

    public async decrement(key: string): Promise<void> {
        await RateLimitModel.updateOne(
            { _id: this.prefixed(key), hits: { $gt: 0 } },
            { $inc: { hits: -1 } },
        ).exec();
    }

    public async resetKey(key: string): Promise<void> {
        await RateLimitModel.deleteOne({ _id: this.prefixed(key) }).exec();
    }

    public async resetAll(): Promise<void> {
        await RateLimitModel.deleteMany({
            _id: { $regex: `^${escapeRegExp(this.prefix)}` },
        }).exec();
    }

    private async upsertHit(key: string): Promise<IncrementResponse> {
        const now = new Date();
        const nextReset = new Date(now.getTime() + this.windowMs);
        const active = { $gt: ["$resetAt", now] };

        const doc = await RateLimitModel.findOneAndUpdate(
            { _id: this.prefixed(key) },
            [
                {
                    $set: {
                        hits: { $cond: [active, { $add: ["$hits", 1] }, 1] },
                        resetAt: { $cond: [active, "$resetAt", nextReset] },
                    },
                },
            ],
            { upsert: true, returnDocument: "after", updatePipeline: true },
        )
            .lean()
            .exec();

        return { totalHits: doc.hits, resetTime: doc.resetAt };
    }

    private prefixed(key: string): string {
        return `${this.prefix}${key}`;
    }
}

const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
