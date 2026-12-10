import type { Model, QueryFilter, QueryOptions, Types, UpdateQuery } from "mongoose";
import { InvalidIdError } from "@shared/errors/app.error.js";

/**
 * A thin, typed data-access layer over a Mongoose model.
 *
 * Why it exists: services depend on this abstraction rather than on Mongoose
 * directly, so query construction, id validation and "not found" semantics live
 * in exactly one place and are unit-testable with a fake model.
 *
 * Deliberately **not** included: `populate` and `lean` helpers. Consumers pick
 * those explicitly so each call site documents whether it returns documents or
 * plain objects.
 */
export abstract class BaseRepository<TDoc> {
    protected constructor(protected readonly model: Model<TDoc>) {}

    /** Persists a new document. */
    public async create(data: Partial<TDoc>): Promise<TDoc> {
        const [created] = await this.model.create([data] as never[]);
        if (!created) throw new Error("create() returned no document");
        return created;
    }

    /** Inserts many documents in one round-trip. */
    public async createMany(data: readonly Partial<TDoc>[]): Promise<TDoc[]> {
        return (await this.model.insertMany(data as never[])) as TDoc[];
    }

    /** Finds by `_id`; `null` when absent. Throws for a malformed id. */
    public async findById(id: string | Types.ObjectId, projection?: string): Promise<TDoc | null> {
        return this.model
            .findById(this.assertObjectId(id))
            .select(projection ?? "")
            .exec();
    }

    /** Finds one document matching `filter`. */
    public async findOne(filter: QueryFilter<TDoc>, projection?: string): Promise<TDoc | null> {
        return this.model
            .findOne(filter)
            .select(projection ?? "")
            .exec();
    }

    /** Finds all documents matching `filter`. Bounded by `limit` to avoid full scans. */
    public async findMany(
        filter: QueryFilter<TDoc> = {},
        options: { readonly limit?: number; readonly skip?: number; readonly sort?: string } = {},
    ): Promise<TDoc[]> {
        const query = this.model.find(filter);
        if (options.sort) query.sort(options.sort);
        if (options.skip) query.skip(options.skip);
        query.limit(Math.min(options.limit ?? 100, 1_000));
        return query.exec();
    }

    /** Returns the updated document (`returnDocument: "after"`) with schema validators applied. */
    public async updateById(
        id: string | Types.ObjectId,
        update: UpdateQuery<TDoc>,
        options: QueryOptions = {},
    ): Promise<TDoc | null> {
        return this.model
            .findByIdAndUpdate(this.assertObjectId(id), update, {
                returnDocument: "after",
                runValidators: true,
                ...options,
            })
            .exec();
    }

    /** Bulk update; returns the driver result with `modifiedCount`. */
    public async updateMany(
        filter: QueryFilter<TDoc>,
        update: UpdateQuery<TDoc>,
    ): Promise<{ readonly modifiedCount: number }> {
        const result = await this.model.updateMany(filter, update, { runValidators: true }).exec();
        return { modifiedCount: result.modifiedCount };
    }

    /** Hard delete by id; returns the removed document or `null`. */
    public async deleteById(id: string | Types.ObjectId): Promise<TDoc | null> {
        return this.model.findByIdAndDelete(this.assertObjectId(id)).exec();
    }

    /** Bulk delete; returns number removed. */
    public async deleteMany(filter: QueryFilter<TDoc>): Promise<number> {
        const result = await this.model.deleteMany(filter).exec();
        return result.deletedCount ?? 0;
    }

    /** Counts documents matching `filter`. */
    public async count(filter: QueryFilter<TDoc> = {}): Promise<number> {
        return this.model.countDocuments(filter).exec();
    }

    /** True when at least one document matches. */
    public async exists(filter: QueryFilter<TDoc>): Promise<boolean> {
        const found = await this.model.exists(filter);
        return found !== null;
    }

    /**
     * Guards against Mongoose's otherwise silent "cast failed" behaviour, which
     * turns a typo in a URL into a 500 instead of a 400.
     */
    protected assertObjectId(id: string | Types.ObjectId): string | Types.ObjectId {
        if (typeof id === "string" && !this.model.base.Types.ObjectId.isValid(id)) {
            throw new InvalidIdError();
        }
        return id;
    }
}
