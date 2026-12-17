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
  // Migrate an existing table that still has the old (account_id, day, kind) composite PK.
  // Only needed on installs created before this change; safe to skip on fresh tables.
  const [pkCols] = await db.query(`
    SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.KEY_COLUMN_USAGE
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'automation_bookings'
      AND CONSTRAINT_NAME = 'PRIMARY' AND COLUMN_NAME = 'account_id'`);
  if (pkCols.length) {
    await db.query(`ALTER TABLE automation_bookings
      DROP PRIMARY KEY,
      ADD COLUMN id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY FIRST`);
    await db.query(`ALTER TABLE automation_bookings ADD INDEX account_day (account_id, day)`)
      .catch(() => {});
  }
}
