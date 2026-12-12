# MongoDB production setup

Covers three things that production needs and development does not: **indexes** (the app never builds
them), **database users** (the app user cannot change audit history, AUDIT-07) and the **deploy order**.
Everything here is verified by `tests/db/db-roles.db.test.ts` and `tests/db/indexes.db.test.ts`, which run
against a real authenticated MongoDB replica set.

## Deploy order

1. Provision the roles and users (once, and again whenever a collection is added).
2. `pnpm indexes:sync` as the **deploy user**: creates missing collections and indexes. It never drops
   or alters an index; indexes the schema no longer declares are listed and left alone.
3. Start the app as the **app user**. In production it refuses to start while a declared index is
   missing (`INDEX_CHECK_ON_START`, default on), so a forgotten step fails loudly instead of silently
   losing a uniqueness rule (`users.email`, token hashes, `googleSubject`, …).
4. `pnpm audit:verify-role` with the app's `MONGODB_URI`. It tries to update, replace and delete an
   audit event (random id, nothing is ever changed) and fails if any is allowed.

`pnpm indexes:check` does step 2 without changing anything (exit 1 when something is missing); use it in CI
or a release check.

## Two users, two roles

| User (role)                 | Used for                        | Allowed                                                                                                                                                              |
| --------------------------- | ------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| app (`scopewise_app`)       | the API process (`MONGODB_URI`) | `find`, `insert`, `update`, `remove`, `listIndexes` on each collection; `listCollections` on the database. **`audit_events`: `find`, `insert`, `listIndexes` only.** |
| deploy (`scopewise_deploy`) | `indexes:sync` at deploy time   | `listCollections`, `createCollection`, `createIndex`, `listIndexes`. No access to application data.                                                                  |

Privileges only add up, so `audit_events` is listed on its own and the app role never receives a
database-wide data privilege. Consequences worth knowing:

- Adding a collection means re-running the provisioning step so the app role learns about it.
- The app user cannot create indexes or collections. That is intended: schema changes go through the deploy user.
- Retention (SA-23) is "never delete automatically". Any future purge must run as a separate, audited, privileged job.

### Self-hosted MongoDB

```sh
MONGODB_ADMIN_URI='mongodb://admin:…@host/?authSource=admin' \
MONGODB_DB_NAME=scopewise \
APP_DB_USER=scopewise_app       APP_DB_PASSWORD='…' \
DEPLOY_DB_USER=scopewise_deploy DEPLOY_DB_PASSWORD='…' \
pnpm db:provision-roles
```

Run it again to rotate a password or pick up a new collection (roles and users are updated in place).
Passwords come only from the environment and are never printed.

### MongoDB Atlas (custom roles)

Atlas does not allow `createRole`, so create the same roles in the Atlas UI (Database Access → Custom Roles)
and attach them to two database users. In the UI use **Collection Actions**:

- Role `scopewise_app`: for every collection **except** `audit_events` add `find`, `insert`, `update`,
  `remove`, `listIndexes`; for `audit_events` add only `find`, `insert`, `listIndexes`; plus
  `listCollections` on the database (leave the collection empty).
- Role `scopewise_deploy`: on the database (collection empty) add `listCollections`, `createCollection`,
  `createIndex`, `listIndexes`.

The collection names are listed by `pnpm indexes:check` and in `src/shared/database/db-roles.ts`.
Do not grant the built-in `readWrite` or `atlasAdmin` roles to the app user: they include
update and remove on `audit_events`.

## What this does not claim

The database user restriction stops the application, and anyone who steals the application's credentials,
from rewriting audit history through the database. It does not stop someone with deploy or administrator
credentials, and there is no cryptographic chaining of events (AUDIT-07 asks for "append-only plus
restricted DB role; no crypto claim"). Keep administrator credentials out of the running application and
ship audit events to an external log if tamper evidence beyond this is ever required.
