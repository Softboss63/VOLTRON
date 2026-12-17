import 'dotenv/config';
import mysql from 'mysql2/promise';
import { randomBytes } from 'node:crypto';
import { readFile, writeFile, chmod } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { databaseConfig } from './database.js';
import { createAutomationTables } from './automation-schema.js';

async function createTables(connection) {
  await connection.query(`CREATE TABLE IF NOT EXISTS fixtures (
    provider VARCHAR(40) NOT NULL, provider_id VARCHAR(100) NOT NULL,
    sport VARCHAR(24) NOT NULL, kickoff DATETIME NOT NULL,
    payload JSON NOT NULL, fetched_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (provider, provider_id), INDEX fixture_date (sport, kickoff)
  ) ENGINE=InnoDB`);
  await connection.query(`CREATE TABLE IF NOT EXISTS historical_games (
    provider VARCHAR(40) NOT NULL, provider_id VARCHAR(100) NOT NULL,
    league_id VARCHAR(100) NOT NULL, sport VARCHAR(24) NOT NULL,
    kickoff DATETIME NOT NULL, payload JSON NOT NULL,
    fetched_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (provider, provider_id), INDEX league_history (sport, league_id, kickoff)
  ) ENGINE=InnoDB`);
  await connection.query(`CREATE TABLE IF NOT EXISTS slips (
    id CHAR(36) NOT NULL PRIMARY KEY, payload JSON NOT NULL,
    updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
  ) ENGINE=InnoDB`);
  await connection.query(`CREATE TABLE IF NOT EXISTS daily_predictions (
    prediction_date DATE NOT NULL, fixture_id VARCHAR(100) NOT NULL,
    model_version VARCHAR(40) NOT NULL, payload JSON NOT NULL,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (prediction_date, fixture_id, model_version)
  ) ENGINE=InnoDB`);
  await connection.query(`CREATE TABLE IF NOT EXISTS live_predictions (
    fixture_id VARCHAR(100) NOT NULL PRIMARY KEY,
    snapshot_at DATETIME(3) NOT NULL, payload JSON NOT NULL
  ) ENGINE=InnoDB`);
  await connection.query(`CREATE TABLE IF NOT EXISTS algorithm_versions (
    version_id CHAR(64) NOT NULL PRIMARY KEY, created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    manifest JSON NOT NULL, source_files LONGTEXT NOT NULL
  ) ENGINE=InnoDB`);
  await connection.query(`CREATE TABLE IF NOT EXISTS forecast_records (
    id CHAR(64) NOT NULL PRIMARY KEY, fixture_id VARCHAR(100) NOT NULL,
    algorithm_version VARCHAR(64) NOT NULL, kind VARCHAR(16) NOT NULL,
    snapshot_at DATETIME(3) NOT NULL, payload JSON NOT NULL,
    outcome JSON NULL, settled_at DATETIME NULL,
    INDEX unsettled (settled_at, fixture_id), INDEX forecast_time (snapshot_at)
  ) ENGINE=InnoDB`);
  await connection.query(`CREATE TABLE IF NOT EXISTS calibration_runs (
    id CHAR(36) NOT NULL PRIMARY KEY, created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    payload JSON NOT NULL
  ) ENGINE=InnoDB`);
  await connection.query(`CREATE TABLE IF NOT EXISTS accounting_settings (
    account_id CHAR(36) NOT NULL PRIMARY KEY, payload JSON NOT NULL,
    updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
  ) ENGINE=InnoDB`);
  await connection.query(`CREATE TABLE IF NOT EXISTS accounting_entries (
    id CHAR(36) NOT NULL PRIMARY KEY, account_id CHAR(36) NOT NULL,
    ticket_date DATE NOT NULL, payload JSON NOT NULL, revision INT NOT NULL DEFAULT 1,
    deleted_at DATETIME NULL, created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    INDEX account_history (account_id, ticket_date)
  ) ENGINE=InnoDB`);
  await connection.query(`CREATE TABLE IF NOT EXISTS accounting_audit (
    id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY, account_id CHAR(36) NOT NULL,
    entry_id CHAR(36) NOT NULL, action VARCHAR(16) NOT NULL, payload JSON NOT NULL,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
  ) ENGINE=InnoDB`);
  await connection.query(`CREATE TABLE IF NOT EXISTS auth_users (
    id CHAR(36) NOT NULL PRIMARY KEY, email VARCHAR(254) NOT NULL UNIQUE,
    password_hash VARCHAR(180) NOT NULL,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
  ) ENGINE=InnoDB`);
  await connection.query(`CREATE TABLE IF NOT EXISTS auth_sessions (
    token_hash CHAR(64) NOT NULL PRIMARY KEY, user_id CHAR(36) NOT NULL,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    INDEX user_sessions (user_id),
    CONSTRAINT auth_sessions_user FOREIGN KEY (user_id) REFERENCES auth_users(id) ON DELETE CASCADE
  ) ENGINE=InnoDB`);
  await createAutomationTables(connection);
}

const config = databaseConfig();
const checkOnly = process.argv.includes('--check');
let connection;
try {
  if (process.argv.includes('--schema') || process.env.NODE_ENV === 'production' && !checkOnly) {
    connection = await mysql.createConnection(config);
    await createTables(connection);
    console.log('Voltron tables ready.');
  } else if (checkOnly) {
    connection = await mysql.createConnection(config);
    const [rows] = await connection.query('SELECT VERSION() AS version, DATABASE() AS database_name');
    const [tables] = await connection.query('SHOW TABLES');
    console.log(`Connected to ${rows[0].database_name} (${rows[0].version}); ${tables.length} tables.`);
  } else {
    // The no-flag path provisions a local MySQL/MariaDB database and user.
    // TiDB Cloud databases/users are created in the TiDB console, so only
    // create the tables there: npm run db:setup -- --schema
    if (config.ssl || /\.tidbcloud\.com$/i.test(config.host) || process.env.TIDB_HOST) {
      throw new Error('TiDB detected. Create the database in TiDB Cloud, then run: npm run db:setup -- --schema');
    }
    if (!/^[a-zA-Z0-9_]+$/.test(config.database) || !/^[a-zA-Z0-9_]+$/.test(config.user)) {
      throw new Error('DB_NAME and DB_USER must contain only letters, digits or underscores.');
    }
    if (config.user === 'root') throw new Error('Use a dedicated DB_USER, not root.');
    const envPath = fileURLToPath(new URL('../.env', import.meta.url));
    const existing = await readFile(envPath, 'utf8').catch(e => { if (e.code === 'ENOENT') return ''; throw e; });
    const password = config.password || randomBytes(24).toString('hex');
    connection = await mysql.createConnection({ ...config, database: undefined,
      user: process.env.DB_ADMIN_USER || 'root', password: process.env.DB_ADMIN_PASSWORD || '' });
    await connection.query(`CREATE DATABASE IF NOT EXISTS \`${config.database}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
    // Never reset an existing user's password. A conflicting account fails the check below.
    const account = `${mysql.escape(config.user)}@'localhost'`;
    await connection.query(`CREATE USER IF NOT EXISTS ${account} IDENTIFIED BY ${mysql.escape(password)}`);
    await connection.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON \`${config.database}\`.* TO ${account}`);
    await connection.query(`USE \`${config.database}\``);
    await createTables(connection);
    const appConnection = await mysql.createConnection({ ...config, password });
    await appConnection.query('SELECT 1');
    await appConnection.end();
    const settings = { DB_HOST: config.host, DB_PORT: String(config.port), DB_NAME: config.database,
      DB_USER: config.user, DB_PASSWORD: password };
    let updated = existing;
    for (const [key, value] of Object.entries(settings)) {
      const line = `${key}=${JSON.stringify(value)}`;
      const pattern = new RegExp(`^${key}=.*$`, 'm');
      updated = pattern.test(updated) ? updated.replace(pattern, () => line) : `${updated.trimEnd()}\n${line}\n`;
    }
    await writeFile(envPath, updated, { mode: 0o600 });
    await chmod(envPath, 0o600);
    console.log('MySQL setup complete: tables and dedicated local app account verified. Existing data preserved.');
  }
} catch (error) {
  console.error(`Database ${checkOnly ? 'check' : 'setup'} failed: ${error.code || error.message}`);
  process.exitCode = 1;
} finally {
  await connection?.end();
}
