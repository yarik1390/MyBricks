// Key/value rows in app_settings: job cursors, progress snapshots and admin
// switches.

export async function readSetting(db: D1Database, key: string): Promise<string | null> {
  const row = await db.prepare('SELECT value FROM app_settings WHERE key=?').bind(key).first<{ value: string | null }>();
  return row?.value ?? null;
}

/** The upsert as a statement, for db.batch(). */
export function settingUpsert(db: D1Database, key: string, value: string): D1PreparedStatement {
  return db.prepare(`INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, datetime('now'))
    ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`).bind(key, value);
}

export async function writeSetting(db: D1Database, key: string, value: string): Promise<void> {
  await settingUpsert(db, key, value).run();
}
