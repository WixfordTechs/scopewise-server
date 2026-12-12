import mongoose from "mongoose";
import "@shared/database/models.js";

export interface IndexReport {
    readonly collection: string;
    /** Indexes the schema declares that the database lacks. */
    readonly missing: readonly string[];
    /** Indexes in the database that the schema no longer declares. Reported, never dropped. */
    readonly extra: readonly string[];
    readonly collectionMissing: boolean;
}

const indexName = (spec: Record<string, unknown>): string =>
    Object.entries(spec)
        .map(([field, direction]) => `${field}_${String(direction)}`)
        .join("_");

const exists = async (name: string): Promise<boolean> => {
    const found = await mongoose.connection.db
        ?.listCollections({ name }, { nameOnly: true })
        .toArray();
    return (found?.length ?? 0) > 0;
};

/** Compares every model's declared indexes with the database. Changes nothing. */
export const checkIndexes = async (): Promise<IndexReport[]> => {
    const reports: IndexReport[] = [];
    for (const name of mongoose.modelNames().sort()) {
        const model = mongoose.model(name);
        const collection = model.collection.collectionName;
        if (!(await exists(collection))) {
            const declared = model.schema.indexes().map(([spec]) => indexName(spec));
            reports.push({ collection, missing: declared, extra: [], collectionMissing: true });
            continue;
        }
        const diff = await model.diffIndexes();
        reports.push({
            collection,
            missing: diff.toCreate.map((entry) => indexName(entry as Record<string, unknown>)),
            extra: diff.toDrop,
            collectionMissing: false,
        });
    }
    return reports;
};

/** Creates missing collections and indexes. Idempotent; never drops or changes an index. */
export const applyIndexes = async (): Promise<IndexReport[]> => {
    for (const name of mongoose.modelNames().sort()) {
        const model = mongoose.model(name);
        await model.createCollection();
        await model.createIndexes();
    }
    return checkIndexes();
};

export const hasGaps = (reports: readonly IndexReport[]): boolean =>
    reports.some((report) => report.collectionMissing || report.missing.length > 0);
