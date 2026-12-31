import type { Env } from '../types';
import { recomputeBlendedValues } from './market-sources';

// One-time removal of the old eBay SOLD prices (Iaroslav, 2026-12-31).
//
// lego_sets.ebay_new_* / ebay_used_* (sold comps) and the legacy ebay_value /
// ebay_cached_at (completed listings) were collected by a scraper that stopped
// on 2026-08-18; nothing has written them since. eBay's terms do not allow
// that collection, so the values are deleted rather than left to fade. The
// asking prices from eBay's official Browse API (ebay_ask_*) are NOT touched.
//
// Runs hourly in bounded pages: each page clears the columns, relabels a set
// whose headline came from eBay sold data, re-blends it so the v3 state and
// blended_value stop using the old figure, then points the legacy
// current_value at the new blend (empty when nothing else prices the set).
// Once no row is left it records DONE_KEY and becomes a single cheap read.

const DONE_KEY = 'ebay_sold_purged_v1';
// History columns and minifig copies: one statement each, done on the first run.
const SIDE_DONE_KEY = 'ebay_sold_history_purged_v1';

async function markDone(env: Env, key: string): Promise<void> {
  await env.DB.prepare(`INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, datetime('now'))
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`)
    .bind(key, new Date().toISOString()).run();
}
const EBAY_METHODS = `('ebay_rss', 'ebay_sold')`;

export const EBAY_SOLD_LEFT_SQL = `(ebay_new_value IS NOT NULL OR ebay_new_qty IS NOT NULL
  OR ebay_new_cached_at IS NOT NULL OR ebay_new_last_sold IS NOT NULL
  OR ebay_used_value IS NOT NULL OR ebay_used_qty IS NOT NULL
  OR ebay_used_cached_at IS NOT NULL OR ebay_used_last_sold IS NOT NULL
  OR ebay_value IS NOT NULL OR ebay_cached_at IS NOT NULL
  OR valuation_method IN ${EBAY_METHODS})`;

export async function purgeScrapedEbaySold(env: Env, options: { limit?: number } = {}): Promise<{ purged: number; done: boolean; history?: number; minifigs?: number }> {
  const limit = Math.min(Math.max(Number(options.limit) || 300, 1), 500);
  const done = await env.DB.prepare('SELECT value FROM app_settings WHERE key = ?')
    .bind(DONE_KEY).first<{ value: string | null }>();
  if (done?.value) return { purged: 0, done: true };

  let history = 0;
  let minifigs = 0;
  if (!(await env.DB.prepare(`SELECT 1 AS x FROM lego_sets WHERE ${EBAY_SOLD_LEFT_SQL} LIMIT 1`).first())) {
    await markDone(env, DONE_KEY);
    return { purged: 0, done: true };
  }
  const sideDone = await env.DB.prepare('SELECT value FROM app_settings WHERE key = ?')
    .bind(SIDE_DONE_KEY).first<{ value: string | null }>();
  if (!sideDone?.value) {
    const h = await env.DB.prepare(`UPDATE set_value_history SET ebay_value = NULL WHERE ebay_value IS NOT NULL`).run();
    history += Number(h.meta?.changes ?? 0);
    const mh = await env.DB.prepare(`UPDATE minifig_value_history SET ebay_value = NULL WHERE ebay_value IS NOT NULL`).run();
    history += Number(mh.meta?.changes ?? 0);
    const mf = await env.DB.prepare(`UPDATE minifigs SET ebay_value = NULL, ebay_cached_at = NULL
      WHERE ebay_value IS NOT NULL OR ebay_cached_at IS NOT NULL`).run();
    minifigs = Number(mf.meta?.changes ?? 0);
    await markDone(env, SIDE_DONE_KEY);
  }

  const { results } = await env.DB.prepare(
    `SELECT set_num, valuation_method FROM lego_sets WHERE ${EBAY_SOLD_LEFT_SQL} ORDER BY set_num LIMIT ?`,
  ).bind(limit).all<{ set_num: string; valuation_method: string | null }>();
  const nums = results.map((r) => r.set_num);
  if (!nums.length) return { purged: 0, done: false, history, minifigs };
  const relabelled = results.filter((r) => r.valuation_method === 'ebay_rss' || r.valuation_method === 'ebay_sold')
    .map((r) => r.set_num);

  const clear = nums.map((n) => env.DB.prepare(`UPDATE lego_sets SET
      ebay_new_value = NULL, ebay_new_qty = NULL, ebay_new_cached_at = NULL, ebay_new_last_sold = NULL,
      ebay_used_value = NULL, ebay_used_qty = NULL, ebay_used_cached_at = NULL, ebay_used_last_sold = NULL,
      ebay_value = NULL, ebay_cached_at = NULL,
      valuation_method = CASE WHEN valuation_method IN ${EBAY_METHODS}
        THEN CASE WHEN bl_new_value > 0 THEN 'market' ELSE 'formula_bulk' END ELSE valuation_method END,
      valuation_expires_at = CASE WHEN valuation_method IN ${EBAY_METHODS}
        THEN datetime('now', '-1 day') ELSE valuation_expires_at END
    WHERE set_num = ?`).bind(n));
  for (let i = 0; i < clear.length; i += 90) await env.DB.batch(clear.slice(i, i + 90));

  await recomputeBlendedValues(env.DB, nums);

  // The headline of a set priced from eBay sold data now follows the new blend.
  const heads = relabelled.map((n) => env.DB.prepare(
    `UPDATE lego_sets SET current_value = CASE WHEN blended_value > 0 THEN blended_value END WHERE set_num = ?`,
  ).bind(n));
  for (let i = 0; i < heads.length; i += 90) await env.DB.batch(heads.slice(i, i + 90));

  return { purged: nums.length, done: false, history, minifigs };
}
