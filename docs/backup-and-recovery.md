# Backup and recovery procedure (staging/production)

Status: documented procedure only. No real backup or restore drill has been executed by this repository
(X-OPS-01 / M16-T10 / N-DEF-06). Do not mark backup readiness complete until the verification checklist
below has a dated result from a scratch database restore.

Owner-approved baseline (X-OPS-01, 2026-12-15): managed MongoDB Atlas contract (region Singapore candidate
only per N-OPS-03 until provider selection is final), app server region Singapore, RPO 24 h, RTO 4 h,
two environments (production + staging) with separate databases and secrets, backups kept 30 days and
encrypted with a separately held key. Object storage is Cloudinary (private project assets; public
avatars/review files are not the recovery priority).

## 1. Required external configuration (owner/ops)

| Item                         | Required value/action                                                                                                                                                                                         | Owner     |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------- |
| MongoDB topology             | Replica set or sharded cluster (transactions required); production boot fails closed on standalone                                                                                                            | Owner/Ops |
| Atlas backup                 | Continuous/cloud backup enabled in the same provider/region; retention **30 days**; encryption key held separately from the DB account                                                                        | Owner/Ops |
| Environment separation       | Separate `MONGODB_URI`, BFF secrets, 2FA/audit keys, Cloudinary folder, SMTP, Turnstile/Google credentials for staging vs production                                                                          | Owner/Ops |
| Secret storage               | Railway environment variables/secret store (or approved encrypted CI variables); never `.env` committed                                                                                                       | Owner/Ops |
| Restore target               | A scratch database/Atlas project with no production traffic; never restore over the live production database                                                                                                  | Ops       |
| Cloudinary                   | Keep the Cloudinary account/API credentials recoverable; note that private project assets are held in Cloudinary (no local copy). Confirm provider backup/export terms with Cloudinary before relying on them | Owner/Ops |
| Monitoring/alert destination | Chosen provider/vendor (error tracker and alert delivery are blocked on vendor approval, X-OPS-01/INF-09/M16-T12)                                                                                             | Owner/Ops |

## 2. Database backup procedure

1. Confirm Atlas cloud backup/continuous backup is enabled for the production cluster and retention is
   at least 30 days. Record the backup schedule and encryption-key custodian in the operations log.
2. Confirm the separately held encryption key is stored outside the database account and is available
   to the owner/ops on-call (never commit it or paste it into an issue).
3. Before any schema/index release, take a manual snapshot or confirm the latest scheduled snapshot is
   within the RPO window. Write the snapshot timestamp/ID in the release record.
4. Verify application secrets are stored in Railway (production and staging separate), not in the
   repository or a shared document.
5. Keep `MONGODB_URI` credentials for the application (`scopewise_app`) and deploy (`scopewise_deploy`)
   roles separate; see `mongodb-production-setup.md`. Do not grant `atlasAdmin`/`readWrite` to the app
   user.

## 3. Restore procedure (scratch database only)

Use this for the quarterly drill or a real recovery into a **new** scratch Atlas cluster/database. Do not
run destructive operations against production.

1. Create/identify an isolated scratch database (separate cluster/project recommended) with a fresh
   deploy user and app user following `mongodb-production-setup.md`.
2. Restore the latest snapshot from Atlas into the scratch target using the Atlas console/CLI/API
   according to the provider's documented procedure. Record restore start/end time.
3. Point a scratch API instance's `MONGODB_URI` at the restored database, with its own non-production
   secrets and `NODE_ENV=production` (or document any temporary guard overrides). Do **not** point
   staging/production at the same database concurrently.
4. Run:
   ```bash
   pnpm indexes:check
   pnpm audit:verify-role
   pnpm smoke:health https://<scratch-api-host>
   ```
   `audit:verify-role` performs write attempts on random IDs only; it must fail closed when the app
   role has too much privilege.
5. Verify:
   - recent writes up to the snapshot timestamp are present (test rows or known IDs supplied by product);
   - `audit_events` are present and no update/delete is allowed with the app role;
   - a known project document/file record loads through the API (signed link works if Cloudinary
     credentials for the same folder/account are supplied);
   - `GET /health/ready` is 200 and reports `database: up`, `scheduler: healthy`;
   - no secrets/connection strings appear in logs.
6. Record in the drill log: snapshot ID/time, restore duration, RPO/RTO result, audit-role result,
   follow-up actions, operator name/date. Tear down the scratch environment after recording evidence.

## 4. Cloudinary object-storage considerations

- Project files are stored as Cloudinary `private` assets; the database only holds metadata/public IDs.
  A database restore without Cloudinary access is not a full file recovery.
- Never delete Cloudinary assets during a database restore test. Use a separate Cloudinary folder for
  staging if file tests could create/delete assets (`CLOUDINARY_FOLDER` is enforced as the delete fence).
- Before launch, owner/ops should confirm Cloudinary account-level backup/retention terms and keep the
  API credentials recoverable. Legacy public assets must be converted with `pnpm media:privatize`
  (dry-run then `--apply`) as part of staging validation.

## 5. Recovery verification checklist

- [ ] Backup enabled, retention >= 30 days, encrypted with separately held key.
- [ ] Restore performed into an isolated scratch database, not production.
- [ ] Restore completed within RTO 4 h (target) and snapshot age within RPO 24 h (or actual result recorded).
- [ ] `pnpm indexes:check` passes after restore (or deploy user runs `pnpm indexes:sync` then check).
- [ ] `pnpm audit:verify-role` passes with the app role.
- [ ] `GET /health/live` = 200, `GET /health/ready` = 200 with database/scheduler healthy.
- [ ] Application smoke: sign-in, project read, quote/agreement read, file metadata/signed link.
- [ ] Audit chain rows intact; no secret printed in logs or drill record.
- [ ] Drill result, duration, snapshot ID and operator recorded; production untouched.

## 6. What is not claimed

- No backup restore has been executed against real infrastructure by this repository.
- No exact Atlas backup schedule, pricing, vendor region or DPA is invented here; those are owner/ops
  actions tracked in `PRODUCTION_READINESS_REGISTER.md` (#8) and N-OPS-03.
- No RPO/RTO is redefined: the approved baseline is RPO 24 h / RTO 4 h (X-OPS-01).
