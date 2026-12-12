#!/usr/bin/env tsx
/**
 * Creates the two database roles and users for a self-hosted MongoDB (AUDIT-07).
 *
 *   MONGODB_ADMIN_URI=...  MONGODB_DB_NAME=scopewise \
 *   APP_DB_USER=scopewise_app APP_DB_PASSWORD=...  \
 *   DEPLOY_DB_USER=scopewise_deploy DEPLOY_DB_PASSWORD=...  pnpm db:provision-roles
 *
 * The admin URI needs the right to create roles and users. Safe to run again: roles and
 * passwords are updated in place. Managed services such as Atlas do not allow this command;
 * create the same custom roles there (docs/mongodb-production-setup.md).
 */
const required = (name: string): string => {
    const value = process.env[name]?.trim();
    if (!value) throw new Error(`${name} is required`);
    return value;
};

const main = async (): Promise<number> => {
    const { default: mongoose } = await import("mongoose");
    const roles = await import("@shared/database/db-roles.js");

    try {
        const db = required("MONGODB_DB_NAME");
        const users = [
            {
                user: required("APP_DB_USER"),
                pwd: required("APP_DB_PASSWORD"),
                role: roles.app_role,
            },
            {
                user: required("DEPLOY_DB_USER"),
                pwd: required("DEPLOY_DB_PASSWORD"),
                role: roles.deploy_role,
            },
        ];
        const connection = await mongoose
            .createConnection(required("MONGODB_ADMIN_URI"), { dbName: db })
            .asPromise();
        const target = connection.useDb(db).db;
        if (!target) throw new Error("No database handle");

        const definitions = [
            {
                role: roles.app_role,
                privileges: roles.appPrivileges(db, roles.collectionNames()),
            },
            { role: roles.deploy_role, privileges: roles.deployPrivileges(db) },
        ];
        for (const { role, privileges } of definitions) {
            const known = await target.command({ rolesInfo: role });
            const command = (known.roles as unknown[]).length > 0 ? "updateRole" : "createRole";
            await target.command({ [command]: role, privileges, roles: [] });
            console.log(`${command === "createRole" ? "Created" : "Updated"} role ${role}`);
        }
        for (const { user, pwd, role } of users) {
            const known = await target.command({ usersInfo: user });
            const command = (known.users as unknown[]).length > 0 ? "updateUser" : "createUser";
            await target.command({ [command]: user, pwd, roles: [{ role, db }] });
            console.log(
                `${command === "createUser" ? "Created" : "Updated"} user ${user} (${role})`,
            );
        }
        await connection.close();
        return 0;
    } catch (err) {
        console.error(err instanceof Error ? err.message : err);
        return 1;
    }
};

process.exit(await main());
