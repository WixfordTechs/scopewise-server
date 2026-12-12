import mongoose from "mongoose";
import "@shared/database/models.js";

/** AUDIT-07: the application user can add audit events and read them, never change or remove them. */
export const audit_collection = "audit_events";
export const app_role = "scopewise_app";
export const deploy_role = "scopewise_deploy";

export interface Privilege {
    readonly resource: { readonly db: string; readonly collection: string };
    readonly actions: readonly string[];
}

export const collectionNames = (): string[] =>
    mongoose
        .modelNames()
        .map((name) => mongoose.model(name).collection.collectionName)
        .sort();

const data_actions = ["find", "insert", "update", "remove", "listIndexes"];
const audit_actions = ["find", "insert", "listIndexes"];

/** One privilege per collection: privileges only add up, so audit_events must not be covered by a wildcard. */
export const appPrivileges = (db: string, collections: readonly string[]): Privilege[] => [
    { resource: { db, collection: "" }, actions: ["listCollections"] },
    ...collections.map((collection) => ({
        resource: { db, collection },
        actions: collection === audit_collection ? audit_actions : data_actions,
    })),
];

/** Used by the deploy step (`pnpm indexes:sync`): structure only, no application data access. */
export const deployPrivileges = (db: string): Privilege[] => [
    {
        resource: { db, collection: "" },
        actions: ["listCollections", "createCollection", "createIndex", "listIndexes"],
    },
];
