import { databaseConfig } from './database.js';

// Validate DB_* or TIDB_* configuration before creating tables / starting.
// databaseConfig throws a descriptive error naming any missing variables.
databaseConfig();

await import('./database-setup.js');
if (!process.exitCode) await import('./index.js');
