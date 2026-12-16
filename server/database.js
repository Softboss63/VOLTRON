import 'dotenv/config';
import mysql from 'mysql2/promise';

export function databaseConfig(env = process.env) {
  return {
    host: env.DB_HOST || '127.0.0.1',
    port: Number(env.DB_PORT || 3306),
    user: env.DB_USER || 'voltron_app',
    password: env.DB_PASSWORD || '',
    database: env.DB_NAME || 'voltron',
    charset: 'utf8mb4', timezone: 'Z',
    connectTimeout: 5000, connectionLimit: 5,
    multipleStatements: false
  };
}

export function createDatabasePool() {
  return mysql.createPool(databaseConfig());
}
