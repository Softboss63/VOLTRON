import 'dotenv/config';
import mysql from 'mysql2/promise';

export function databaseConfig(env = process.env) {
  const required = { DB_HOST: env.DB_HOST, DB_NAME: env.DB_NAME, DB_USER: env.DB_USER, DB_PASSWORD: env.DB_PASSWORD };
  const missing = Object.entries(required).filter(([, v]) => !v).map(([k]) => k);
  if (missing.length) throw new Error(`Missing required environment variables: ${missing.join(', ')}. Copy .env.example to .env and fill in all values.`);
  return {
    host: env.DB_HOST,
    port: Number(env.DB_PORT || 3306),
    user: env.DB_USER,
    password: env.DB_PASSWORD,
    database: env.DB_NAME,
    charset: 'utf8mb4', timezone: 'Z',
    connectTimeout: 5000, connectionLimit: 5,
    multipleStatements: false
  };
}

export function createDatabasePool() {
  return mysql.createPool(databaseConfig());
}
