export async function createAutomationTables(db) {
  await db.query(`CREATE TABLE IF NOT EXISTS automation_settings (
    account_id CHAR(36) PRIMARY KEY, phone VARCHAR(16) NOT NULL DEFAULT '',
    telegram_chat_id BIGINT DEFAULT NULL,
    enabled BOOLEAN NOT NULL DEFAULT FALSE, revision INT NOT NULL DEFAULT 1,
    stake_mode ENUM('off','booking','dry-run','confirm','auto') NOT NULL DEFAULT 'booking',
    kill_switch BOOLEAN NOT NULL DEFAULT FALSE,
    auto_kill_until DATETIME(3) DEFAULT NULL,
    checked_at DATETIME(3), status VARCHAR(255),
    FOREIGN KEY (account_id) REFERENCES auth_users(id) ON DELETE CASCADE
  ) ENGINE=InnoDB`);
  await db.query(`CREATE TABLE IF NOT EXISTS automation_bookings (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    account_id CHAR(36) NOT NULL, day DATE NOT NULL, kind VARCHAR(10) NOT NULL,
    code VARCHAR(16) NOT NULL, stake BIGINT UNSIGNED NOT NULL, selection JSON NOT NULL,
    result ENUM('won','lost') DEFAULT NULL, settled_at DATETIME(3) DEFAULT NULL,
    deleted_at DATETIME(3) DEFAULT NULL,
    created_at DATETIME(3) NOT NULL, expires_at DATETIME(3) NOT NULL,
    UNIQUE (account_id, code), INDEX account_day (account_id, day),
    FOREIGN KEY (account_id) REFERENCES auth_users(id) ON DELETE CASCADE
  ) ENGINE=InnoDB`);
  // Migrate an existing table that still has the old (account_id, day, kind) composite PK.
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
  // Add new columns to existing installs.
  for (const [col, def] of [
    ['result',          "ENUM('won','lost') DEFAULT NULL"],
    ['deleted_at',      'DATETIME(3) DEFAULT NULL'],
    ['settled_at',      'DATETIME(3) DEFAULT NULL'],
  ]) {
    const [cols] = await db.query(
      `SELECT 1 FROM INFORMATION_SCHEMA.COLUMNS
       WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='automation_bookings' AND COLUMN_NAME=?`, [col]);
    if (!cols.length) await db.query(`ALTER TABLE automation_bookings ADD COLUMN ${col} ${def}`);
  }
  for (const [col, def] of [
    ['telegram_chat_id', 'BIGINT DEFAULT NULL'],
    ['stake_mode', "ENUM('off','booking','dry-run','confirm','auto') NOT NULL DEFAULT 'booking'"],
    ['kill_switch', 'BOOLEAN NOT NULL DEFAULT FALSE'],
    ['auto_kill_until', 'DATETIME(3) DEFAULT NULL'],
  ]) {
    const [cols] = await db.query(
      `SELECT 1 FROM INFORMATION_SCHEMA.COLUMNS
       WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='automation_settings' AND COLUMN_NAME=?`, [col]);
    if (!cols.length) await db.query(`ALTER TABLE automation_settings ADD COLUMN ${col} ${def}`);
  }
  await db.query(`CREATE TABLE IF NOT EXISTS stake_attempts (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    account_id CHAR(36) NOT NULL, code VARCHAR(16) NOT NULL,
    mode VARCHAR(16) NOT NULL,
    state ENUM('dry_run','awaiting_confirmation','confirmed','placed','failed','unknown','blocked') NOT NULL,
    stake BIGINT UNSIGNED NOT NULL DEFAULT 0,
    combined_odds DECIMAL(10,4) DEFAULT NULL,
    checks JSON DEFAULT NULL,
    created_at DATETIME(3) NOT NULL, updated_at DATETIME(3) NOT NULL,
    UNIQUE (account_id, code), INDEX account_created (account_id, created_at),
    FOREIGN KEY (account_id) REFERENCES auth_users(id) ON DELETE CASCADE
  ) ENGINE=InnoDB`);
  await db.query(`CREATE TABLE IF NOT EXISTS stake_audit_log (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    account_id CHAR(36) NOT NULL, code VARCHAR(16) DEFAULT NULL,
    event VARCHAR(64) NOT NULL, detail JSON DEFAULT NULL,
    created_at DATETIME(3) NOT NULL,
    INDEX account_created (account_id, created_at),
    FOREIGN KEY (account_id) REFERENCES auth_users(id) ON DELETE CASCADE
  ) ENGINE=InnoDB`);
}
