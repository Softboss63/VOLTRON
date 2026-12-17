import test from 'node:test';
import assert from 'node:assert/strict';
import { databaseConfig } from './database.js';

const localEnv = {
  DB_HOST: 'localhost',
  DB_NAME: 'voltron',
  DB_USER: 'voltron_app',
  DB_PASSWORD: 'local-password',
};

const tidbEnv = {
  TIDB_HOST: 'gateway01.example.tidbcloud.com',
  TIDB_DATABASE: 'voltron',
  TIDB_USER: 'example.root',
  TIDB_PASSWORD: 'tidb-password',
};

test('database config keeps local DB_* settings working without TLS', () => {
  const config = databaseConfig(localEnv);
  assert.equal(config.host, 'localhost');
  assert.equal(config.port, 3306);
  assert.equal(config.database, 'voltron');
  assert.equal(config.ssl, undefined);
  assert.equal(config.multipleStatements, false);
});

test('database config accepts TIDB_* settings with TiDB port and TLS defaults', () => {
  const config = databaseConfig(tidbEnv);
  assert.equal(config.host, tidbEnv.TIDB_HOST);
  assert.equal(config.port, 4000);
  assert.equal(config.user, 'example.root');
  assert.equal(config.database, 'voltron');
  assert.deepEqual(config.ssl, { minVersion: 'TLSv1.2', rejectUnauthorized: true });
});

test('database config prefers DB_* and honours explicit port and SSL settings', () => {
  const config = databaseConfig({
    ...tidbEnv,
    ...localEnv,
    DB_PORT: '3307',
    DB_SSL: 'true',
  });
  assert.equal(config.host, 'localhost');
  assert.equal(config.port, 3307);
  assert.equal(config.ssl.rejectUnauthorized, true);
});

test('database config can explicitly disable TLS for a local TiDB-compatible server', () => {
  const config = databaseConfig({ ...tidbEnv, TIDB_PORT: '4001', TIDB_SSL: 'false' });
  assert.equal(config.port, 4001);
  assert.equal(config.ssl, undefined);
});

test('database config reports both accepted names for missing values', () => {
  assert.throws(
    () => databaseConfig({ TIDB_HOST: tidbEnv.TIDB_HOST }),
    /DB_NAME \(or TIDB_DATABASE\).*DB_USER \(or TIDB_USER\).*DB_PASSWORD \(or TIDB_PASSWORD\)/
  );
});

test('database config rejects invalid ports and SSL values', () => {
  assert.throws(() => databaseConfig({ ...localEnv, DB_PORT: 'not-a-port' }), /valid TCP port/);
  assert.throws(() => databaseConfig({ ...localEnv, DB_SSL: 'sometimes' }), /DB_SSL must be true or false/);
});
