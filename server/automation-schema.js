export async function createAutomationTables(db) {
  await db.query(`CREATE TABLE IF NOT EXISTS automation_settings (
    account_id CHAR(36) PRIMARY KEY, phone VARCHAR(16) NOT NULL DEFAULT '',
    enabled BOOLEAN NOT NULL DEFAULT FALSE, revision INT NOT NULL DEFAULT 1,
    checked_at DATETIME(3), status VARCHAR(255),
    FOREIGN KEY (account_id) REFERENCES auth_users(id) ON DELETE CASCADE
  ) ENGINE=InnoDB`);
  await db.query(`CREATE TABLE IF NOT EXISTS automation_bookings (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    account_id CHAR(36) NOT NULL, day DATE NOT NULL, kind VARCHAR(10) NOT NULL,
    code VARCHAR(16) NOT NULL, stake BIGINT UNSIGNED NOT NULL, selection JSON NOT NULL,
    created_at DATETIME(3) NOT NULL, expires_at DATETIME(3) NOT NULL,
    UNIQUE (account_id, code), INDEX account_day (account_id, day),
    FOREIGN KEY (account_id) REFERENCES auth_users(id) ON DELETE CASCADE
  ) ENGINE=InnoDB`);
  // Migrate an existing table that used (account_id, day, kind) as the primary key.
  await db.query(`
    ALTER TABLE automation_bookings
      DROP PRIMARY KEY,
      ADD COLUMN id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY FIRST
  `).catch(() => {/* already migrated or column already exists – ignore */});
}
