for (const name of ['DB_HOST', 'DB_PORT', 'DB_NAME', 'DB_USER', 'DB_PASSWORD']) {
  if (!process.env[name]) throw new Error('Missing database configuration: ' + name);
}
await import('./database-setup.js');
if (!process.exitCode) await import('./index.js');
