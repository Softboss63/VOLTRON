# TiDB migration

Voltron originally ran against a local MariaDB/MySQL database using `DB_*`
environment variables. Production on Vercel provides TiDB Cloud settings as
`TIDB_*` variables. This change makes the app accept either set so the same
code runs locally and on Vercel/TiDB.

## What changed

- `server/database.js` accepts `DB_HOST`/`DB_NAME`/`DB_USER`/`DB_PASSWORD`
  **or** `TIDB_HOST`/`TIDB_DATABASE`/`TIDB_USER`/`TIDB_PASSWORD`.
  `DB_*` wins when both are present, so existing local setups are unchanged.
- TiDB connections default to port `4000` and TLS 1.2+ with certificate
  verification, which TiDB Cloud requires. `DB_SSL`/`TIDB_SSL` can override
  this for local testing; do not disable TLS against TiDB Cloud.
- `server/start-production.js` validates either variable set instead of
  requiring `DB_*` only.
- `npm run db:setup` without flags still provisions a **local** MySQL/MariaDB
  database and user. Against TiDB it now stops with instructions instead of
  trying to create a `localhost` user. Use `--schema` for TiDB (below).
- `.env.example` documents both options. Never commit a real `.env`, a
  database dump, or TiDB credentials — this repository is public.

## Source database audit (2026-12-17)

Source: MariaDB 10.4 phpMyAdmin dump supplied by the owner (6.0 MB).

| Table | Rows in dump |
| --- | ---: |
| historical_games | 1,567 |
| fixtures | 810 |
| daily_predictions | 659 |
| live_predictions | 314 |
| automation_bookings | 66 |
| auth_sessions | 6 (not migrated) |
| accounting_audit | 1 |
| accounting_entries | 1 |
| accounting_settings | 1 |
| auth_users | 1 |
| automation_settings | 1 |
| algorithm_versions | 0 |
| calibration_runs | 0 |
| forecast_records | 0 |
| slips | 0 |

15 InnoDB `utf8mb4` tables in total. MariaDB stores `JSON` columns as
`LONGTEXT` with a `json_valid` check, so the dump's `CREATE TABLE`
statements are **not** imported verbatim. The schema is created by the app
(`server/database-setup.js`), which defines real `JSON` columns, and only
the data (`INSERT` statements) is imported.

`auth_sessions` rows are intentionally excluded: session token hashes should
not be carried into a new database, and users simply log in again.
`auth_users` is migrated so existing accounts and passwords keep working.

## Migration steps

1. In TiDB Cloud, create/select the database (for example `voltron`) and note
   the host, port (`4000`), user (for example `<prefix>.root`) and password.
2. Set `TIDB_HOST`, `TIDB_PORT`, `TIDB_DATABASE`, `TIDB_USER` and
   `TIDB_PASSWORD` in Vercel (Production, and Preview if previews should use
   the same database) and in your local `.env` for the import. Keep the
   password out of git and chat.
3. Create the schema in TiDB:

   ```sh
   npm run db:setup -- --schema
   npm run db:check
   ```

4. Import the private data file generated from the dump (data-only
   `INSERT`s, `auth_sessions` excluded). It contains account data, so treat
   it like a credential: do not commit it. Example with the MySQL client:

   ```sh
   mysql --host="$TIDB_HOST" --port=4000 --user="$TIDB_USER" -p \
     --ssl-mode=VERIFY_IDENTITY "$TIDB_DATABASE" < voltron-tidb-import.sql
   ```

   If the target tables already contain rows, stop and reconcile first —
   re-running the import will fail on duplicate primary keys, by design.
5. Verify row counts in TiDB against the audit table above, for example:

   ```sql
   SELECT 'fixtures', COUNT(*) FROM fixtures
   UNION ALL SELECT 'historical_games', COUNT(*) FROM historical_games
   UNION ALL SELECT 'daily_predictions', COUNT(*) FROM daily_predictions
   UNION ALL SELECT 'live_predictions', COUNT(*) FROM live_predictions
   UNION ALL SELECT 'auth_users', COUNT(*) FROM auth_users
   UNION ALL SELECT 'auth_sessions', COUNT(*) FROM auth_sessions;
   ```

   Expected: 810 / 1,567 / 659 / 314 / 1 / 0 for the 2026-12-17 dump.
6. Deploy to Vercel and check `/api` routes and runtime logs. The previous
   production errors (`ECONNREFUSED`, then `/api` 502s) were consistent with
   the app looking for `DB_*` variables that Vercel did not provide.

## Rollback

The MariaDB dump is the rollback source. To roll back, point `DB_*` back at
a MariaDB/MySQL instance restored from the dump and redeploy the previous
commit. No data is deleted from the source by this migration.

## Tests

`server/database.test.js` covers: local `DB_*` without TLS, `TIDB_*` with
port 4000 + TLS defaults, `DB_*` precedence, explicit port/SSL overrides,
missing-variable errors naming both options, and invalid port/SSL values.
Run `npm test` and `npm run build` before deploying.
