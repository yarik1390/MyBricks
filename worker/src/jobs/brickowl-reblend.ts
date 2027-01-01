import type { Env } from '../types';
import { recomputeBlendedValues } from '../lib/market-sources';
import { pricingWritesAllowed } from '../lib/pricing-budget';
import { BRICKOWL_SOURCE } from './brickowl-prices';

// Priority lane for sets whose Brick Owl price is new or changed. The daily
// import only re-blends owned and wishlisted sets; the catalogue-wide rotation
// in recompute-blends takes ~3 days to reach the rest. This lane walks the
// brickowl_history rows updated since its last completed pass, in set order,
// so a new Brick Owl price shows on every set page within hours.
//
// No watermark yet means "everything": the first passes re-blend every set
// with a Brick Owl signal (the one-off catch-up Iaroslav asked for 2026-12-30).
// A pass records the time it started; once it reaches the end, that start time
// becomes the watermark, so rows the 20:30 import touches mid-pass are picked
// up by the next pass rather than skipped.
//
// v2 (2027-01-01): a fresh full pass, because sets with both Brick Owl and
// PriceCharting sales now take the geometric mean of the two instead of the
// heavier one (lib/valuation-v3.ts soldFamiliesBlend).
export const BO_REBLEND_SINCE_KEY = 'brickowl_reblend_since_v2';
export const BO_REBLEND_CURSOR_KEY = 'brickowl_reblend_cursor_v2';
export const BO_REBLEND_PASS_KEY = 'brickowl_reblend_pass_started_v2';
const MAX_LIMIT = 800;

const sqliteNow = () => new Date().toISOString().replace('T', ' ').slice(0, 19);

async function readSetting(db: D1Database, key: string): Promise<string> {
  const row = await db.prepare('SELECT value FROM app_settings WHERE key=?').bind(key).first<{ value: string | null }>();
  return row?.value || '';
}

function writeSetting(db: D1Database, key: string, value: string) {
  return db.prepare(`INSERT INTO app_settings (key, value, updated_at)
    VALUES (?, ?, datetime('now'))
    ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`).bind(key, value);
}

export async function runBrickOwlReblend(
  env: Env,
  options: { limit?: number } = {},
): Promise<{ candidates: number; recomputed: number; passComplete: boolean; paused?: boolean }> {
  const requested = Number(options.limit);
  const limit = Number.isFinite(requested) && requested > 0 ? Math.min(Math.floor(requested), MAX_LIMIT) : MAX_LIMIT;
  const db = env.DB;
  if (!(await pricingWritesAllowed(db))) return { candidates: 0, recomputed: 0, passComplete: false, paused: true };

  const [since, cursor, passStartedStored] = await Promise.all([
    readSetting(db, BO_REBLEND_SINCE_KEY),
    readSetting(db, BO_REBLEND_CURSOR_KEY),
    readSetting(db, BO_REBLEND_PASS_KEY),
  ]);
  // A fresh pass (no cursor) starts now; a pass in progress keeps its start.
  const passStarted = cursor && passStartedStored ? passStartedStored : sqliteNow();

  const { results } = await db.prepare(`
    SELECT set_num FROM pricing_signals
    WHERE source = ? AND updated_at >= ? AND set_num > ?
    GROUP BY set_num ORDER BY set_num LIMIT ?
  `).bind(BRICKOWL_SOURCE, since, cursor, limit).all<{ set_num: string }>();
  const setNums = results.map(row => row.set_num);

  // strict: a failed read throws before the cursor moves, so the page retries.
  const recomputed = setNums.length ? await recomputeBlendedValues(db, setNums, { strict: true }) : 0;

  const passComplete = setNums.length < limit;
  await db.batch(passComplete
    ? [
      writeSetting(db, BO_REBLEND_SINCE_KEY, passStarted),
      writeSetting(db, BO_REBLEND_CURSOR_KEY, ''),
      writeSetting(db, BO_REBLEND_PASS_KEY, ''),
    ]
    : [
      writeSetting(db, BO_REBLEND_CURSOR_KEY, setNums[setNums.length - 1]),
      writeSetting(db, BO_REBLEND_PASS_KEY, passStarted),
    ]);
  return { candidates: setNums.length, recomputed, passComplete };
}
