import 'dotenv/config';
import mysql from 'mysql2/promise';

// The app historically used DB_* variables for a local MySQL/MariaDB server.
// Vercel/TiDB deployments commonly provide TIDB_* variables instead, so accept
// either set. DB_* wins when both are present, which keeps local setups and
// existing deployments working unchanged.
const FIELDS = [
  ['host', 'DB_HOST', 'TIDB_HOST'],
  ['database', 'DB_NAME', 'TIDB_DATABASE'],
  ['user', 'DB_USER', 'TIDB_USER'],
  ['password', 'DB_PASSWORD', 'TIDB_PASSWORD'],
];

function parseBoolean(value, name) {
  if (value === undefined || value === '') return undefined;
  const normalized = String(value).trim().toLowerCase();
  if (['1', 'true', 'yes', 'on', 'required'].includes(normalized)) return true;
  if (['0', 'false', 'no', 'off', 'disabled'].includes(normalized)) return false;
  throw new Error(`${name} must be true or false.`);
}

export function databaseConfig(env = process.env) {
  const values = {};
  const sources = {};
  const missing = [];

  for (const [field, dbName, tidbName] of FIELDS) {
    values[field] = env[dbName] || env[tidbName];
    sources[field] = env[dbName] ? dbName : tidbName;
    if (!values[field]) missing.push(`${dbName} (or ${tidbName})`);
  }
  if (missing.length) {
    throw new Error(
      `Missing required environment variables: ${missing.join(', ')}. ` +
      'Copy .env.example to .env and fill in all values.'
    );
  }

  const usingTidb = Object.values(sources).includes('TIDB_HOST') ||
    /\.tidbcloud\.com$/i.test(values.host);
  const rawPort = env.DB_PORT || env.TIDB_PORT;
  const port = Number(rawPort || (usingTidb ? 4000 : 3306));
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('DB_PORT (or TIDB_PORT) must be a valid TCP port.');
  }

  // TiDB Cloud requires TLS. Enable it automatically for TiDB connections,
  // while still allowing DB_SSL/TIDB_SSL to override for local testing.
  const sslSetting = parseBoolean(
    env.DB_SSL ?? env.TIDB_SSL,
    env.DB_SSL !== undefined ? 'DB_SSL' : 'TIDB_SSL'
  );
  const useSsl = sslSetting ?? usingTidb;

  return {
    host: values.host,
    port,
    user: values.user,
    password: values.password,
    database: values.database,
    charset: 'utf8mb4',
    timezone: 'Z',
    connectTimeout: 5000,
    connectionLimit: 5,
    maxIdle: 5, idleTimeout: 60000, enableKeepAlive: true, keepAliveInitialDelay: 10000,
    multipleStatements: false,
    // mysql2 uses the system CA bundle when ssl is an object without a CA.
    // minVersion avoids negotiating obsolete TLS versions with TiDB Cloud.
    ...(useSsl ? { ssl: { minVersion: 'TLSv1.2', rejectUnauthorized: true } } : {}),
  };
}

export function createDatabasePool() {
  return mysql.createPool(databaseConfig());
}
