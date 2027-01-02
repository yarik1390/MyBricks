import type { Env } from '../types';
import { recomputeBlendedValues } from '../lib/market-sources';
import { recordIntegrationAttempt } from '../lib/integration-health';
import { sourceEnabled } from '../lib/source-config';
import { reportStep } from '../lib/job-progress';

// ---------------------------------------------------------------------------
// Brick Owl daily price import.
//
// Permission (Brick Owl email, 2026-12-28): granted on condition that Swaps is
// removed from BricksVault (done, PR #268). Pricing methods need no extra
// approval; prices may be stored with no time limit and used as an input to our
// own estimates; Brick Owl must be credited with a link wherever its prices, or
// estimates based on them, are shown (partner-attribution.js). Their images are
// NOT licensed: never fetch or store them.
//
// Two calls a day cover the whole catalogue (quotas: id_list 100/day,
// price_history_bulk 6/day):
//   1. catalog/id_list type=Set id_type=set_number -> { boids: { <boid>: [set numbers] } }
//   2. catalog/price_history_bulk type=set -> CSV keyed by boid, GBP, refreshed
//      by Brick Owl once every 24h.
//
// What we store: one `brickowl_history` signal per set and condition in
// pricing_signals (new_sealed from the `_new` columns, used_complete from the
// `_used` columns).
// Brick Owl confirmed (email 2026-12-30) that the 6-month and 2-year averages
// are completed sales on Brick Owl, cancelled orders excluded, and that the API
// has no count of sales (current_* = listings now; *_qty_average = quantity-
// weighted price). So the 6-month average is a `sold` signal that valuation-v3
// weighs down as an uncounted sale average (UNCOUNTED_SALE_SOURCES); the 2-year
// average, used only when there is no 6-month one, stays `modeled` (old sales).
// Used (added 2027-01-02, Iaroslav "Так, додаємо"): Brick Owl's "used" bucket
// does not say whether incomplete lots count, so we checked it against
// PriceCharting on 2,663 sets with both complete-in-box and loose prices: the
// used 6-month average is ~0.84x PriceCharting complete (p25 0.64, p75 1.04)
// and ~1.8x loose, closer to complete on 73% of sets; used/new on Brick Owl is
// 0.70 vs 0.59 for PriceCharting complete/new. So it feeds used_complete, with
// the same uncounted-sale weighting as new.
// ---------------------------------------------------------------------------

const BASE = 'https://api.brickowl.com/v1';
const USER_AGENT = 'BricksVault/1.0 (+https://bricksvault.app)';
const PROGRESS_KEY = 'brickowl_last_result';
export const BRICKOWL_SOURCE = 'brickowl_history';
// Used when the cached FX feed is unavailable (ECB rate on 2026-12-28: 1.278).
const FALLBACK_GBP_USD = 1.27;
// Re-stamp an unchanged price at most this often (freshness without daily writes).
const RECONFIRM_DAYS = 5;
// Values outside these multiples of a real retail price are held back for review.
// Used copies of cheap current sets can sell well under retail, hence the lower floor.
const MIN_RETAIL_RATIO: Record<BrickOwlCondition, number> = { new_sealed: 0.2, used_complete: 0.1 };
const MAX_RETAIL_RATIO = 12;

export type BrickOwlCondition = 'new_sealed' | 'used_complete';

export interface BrickOwlResult {
  at: string;
  ok: boolean;
  csvRows?: number;
  mapped?: number;
  staged?: number;
  stagedUsed?: number;
  written?: number;
  ambiguous?: number;
  gbpUsd?: number;
  skipped?: string;
  error?: string;
}

type Fetcher = typeof fetch;

async function call(key: string, path: string, params: Record<string, string>, fetcher: Fetcher): Promise<string> {
  const qs = new URLSearchParams({ key, ...params });
  const res = await fetcher(`${BASE}/${path}?${qs}`, { headers: { 'User-Agent': USER_AGENT } });
  const body = await res.text();
  if (!res.ok) throw new Error(`Brick Owl ${path} HTTP ${res.status}: ${body.slice(0, 160).split(key).join('***')}`);
  return body;
}

/** Minimal RFC 4180 CSV parser (quoted fields, doubled quotes, CRLF). */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; } else quoted = false;
      } else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ',') { row.push(field); field = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(field); rows.push(row); row = []; field = '';
    } else field += c;
  }
  if (field !== '' || row.length) { row.push(field); rows.push(row); }
  return rows;
}

const normaliseSetNo = (raw: string): string | null => {
  const s = raw.trim();
  if (!/^[0-9A-Za-z]+(-\d+)?$/.test(s)) return null;
  return s.includes('-') ? s : `${s}-1`;
};

function collectIds(v: unknown, out: string[]): void {
  if (v == null) return;
  if (typeof v === 'string' || typeof v === 'number') { out.push(String(v)); return; }
  if (Array.isArray(v)) { for (const x of v) collectIds(x, out); return; }
  if (typeof v === 'object') {
    const o = v as Record<string, unknown>;
    if ('id' in o) { collectIds(o.id, out); return; }
    for (const x of Object.values(o)) collectIds(x, out);
  }
}

/**
 * BOID -> set number, keeping only one-to-one pairs: a BOID naming several sets,
 * or a set claimed by several BOIDs, is left out rather than guessed.
 */
export function mapBoidsToSets(idListJson: string): { map: Map<string, string>; ambiguous: number } {
  let parsed: unknown;
  try { parsed = JSON.parse(idListJson); } catch { throw new Error('Brick Owl id_list: not JSON'); }
  const root = parsed && typeof parsed === 'object' && !Array.isArray(parsed) && 'boids' in (parsed as object)
    ? (parsed as { boids: unknown }).boids : parsed;
  if (!root || typeof root !== 'object') throw new Error('Brick Owl id_list: unexpected shape');
  const pairs: Array<[string, string[]]> = Array.isArray(root)
    ? root.map((e: Record<string, unknown>) => {
      const ids: string[] = []; collectIds(e.ids ?? e.id ?? e.set_number, ids);
      return [String(e.boid), ids];
    })
    : Object.entries(root as Record<string, unknown>).map(([boid, v]) => {
      const ids: string[] = []; collectIds(v, ids); return [boid, ids];
    });
  const bySet = new Map<string, Set<string>>();
  const byBoid = new Map<string, string>();
  let ambiguous = 0;
  for (const [boid, ids] of pairs) {
    const sets = [...new Set(ids.map(normaliseSetNo).filter((s): s is string => !!s))];
    if (sets.length !== 1) { if (sets.length > 1) ambiguous++; continue; }
    byBoid.set(boid, sets[0]);
    if (!bySet.has(sets[0])) bySet.set(sets[0], new Set());
    bySet.get(sets[0])!.add(boid);
  }
  const map = new Map<string, string>();
  for (const [boid, setNo] of byBoid) {
    if (bySet.get(setNo)!.size === 1) map.set(boid, setNo);
    else ambiguous++;
  }
  return { map, ambiguous };
}

export interface BrickOwlPrice {
  setNum: string;
  boid: string;
  condition: BrickOwlCondition;
  gbp: number;
  window: 'six_month' | 'two_year';
  lots: number | null;
}

const CSV_SUFFIX: Record<BrickOwlCondition, string> = { new_sealed: 'new', used_complete: 'used' };

/**
 * New and used price per set from the bulk CSV (columns read by header name):
 * the 6-month average, else the 2-year one. A missing used column is not an
 * error (new is the one we cannot do without).
 */
export function extractPrices(csvText: string, boidToSet: Map<string, string>): { prices: BrickOwlPrice[]; rows: number } {
  const csv = parseCsv(csvText);
  const header = (csv.shift() || []).map((h) => h.trim());
  const col = (name: string) => header.indexOf(name);
  const iBoid = col('boid');
  const cols = (Object.keys(CSV_SUFFIX) as BrickOwlCondition[]).map((condition) => ({
    condition,
    i6m: col(`6months_average_${CSV_SUFFIX[condition]}`),
    i2y: col(`2year_average_${CSV_SUFFIX[condition]}`),
    iLots: col(`current_total_lots_${CSV_SUFFIX[condition]}`),
  }));
  if (iBoid < 0 || (cols[0].i6m < 0 && cols[0].i2y < 0)) throw new Error(`Brick Owl price CSV: missing columns (got ${header.slice(0, 6).join(',')})`);
  const num = (row: string[], i: number): number | null => {
    if (i < 0 || row[i] == null || row[i] === '') return null;
    const n = Number(String(row[i]).replace(/,/g, ''));
    return Number.isFinite(n) && n > 0 ? n : null;
  };
  const prices: BrickOwlPrice[] = [];
  for (const row of csv) {
    const setNum = boidToSet.get(String(row[iBoid]));
    if (!setNum) continue;
    for (const { condition, i6m, i2y, iLots } of cols) {
      const six = num(row, i6m);
      const gbp = six ?? num(row, i2y);
      if (!gbp) continue;
      prices.push({ setNum, boid: String(row[iBoid]), condition, gbp, window: six ? 'six_month' : 'two_year', lots: num(row, iLots) });
    }
  }
  return { prices, rows: csv.length };
}

async function gbpToUsd(env: Env): Promise<number> {
  // /api/rates caches units-per-USD in KV.
  try {
    const rates = (await env.CACHE_KV?.get<Record<string, number>>('fx:usd', 'json'))
      ?? (await env.CACHE_KV?.get<Record<string, number>>('fx:usd:last_good', 'json'));
    const perUsd = Number(rates?.GBP);
    if (Number.isFinite(perUsd) && perUsd > 0.3 && perUsd < 2) return 1 / perUsd;
  } catch { /* fall back */ }
  return FALLBACK_GBP_USD;
}

async function persist(env: Env, result: BrickOwlResult): Promise<BrickOwlResult> {
  try {
    await env.DB.prepare(
      `INSERT INTO app_settings (key, value) VALUES (?1, ?2)
       ON CONFLICT(key) DO UPDATE SET value=excluded.value`,
    ).bind(PROGRESS_KEY, JSON.stringify(result)).run();
  } catch (e) {
    console.warn('[brickowl] progress write failed:', (e as Error).message);
  }
  return result;
}

export async function runBrickOwlPrices(env: Env, fetcher: Fetcher = fetch): Promise<BrickOwlResult> {
  const at = new Date().toISOString();
  const key = env.BRICKOWL_API_KEY?.trim();
  if (!key) return persist(env, { at, ok: false, skipped: 'BRICKOWL_API_KEY not set' });
  if (!(await sourceEnabled(env, 'brickowl'))) return persist(env, { at, ok: false, skipped: 'switched off in source tuning' });

  const STAGE = `_bo_stage_${Date.now()}_${crypto.randomUUID().replace(/-/g, '')}`;
  try {
    reportStep('Downloading Brick Owl set list', 1, 5);
    const { map, ambiguous } = mapBoidsToSets(await call(key, 'catalog/id_list', { type: 'Set', id_type: 'set_number' }, fetcher));
    reportStep('Downloading Brick Owl prices', 2, 5);
    const { prices, rows } = extractPrices(await call(key, 'catalog/price_history_bulk', { type: 'set' }, fetcher), map);
    const rate = await gbpToUsd(env);

    reportStep(`Loading ${prices.length.toLocaleString('en-US')} prices`, 3, 5);
    await env.DB.prepare(`CREATE TABLE ${STAGE} (set_num TEXT NOT NULL, cond TEXT NOT NULL, boid TEXT, usd REAL, win TEXT, lots INTEGER, PRIMARY KEY (set_num, cond))`).run();
    // One JSON array per statement keeps us under D1's bind-parameter limit.
    const CHUNK = 800;
    for (let i = 0; i < prices.length; i += CHUNK) {
      const chunk = prices.slice(i, i + CHUNK).map((p) => [p.setNum, p.condition, p.boid, Math.round(p.gbp * rate * 100) / 100, p.window, p.lots]);
      await env.DB.prepare(`
        INSERT OR IGNORE INTO ${STAGE} (set_num, cond, boid, usd, win, lots)
        SELECT json_extract(value,'$[0]'), json_extract(value,'$[1]'), json_extract(value,'$[2]'),
               json_extract(value,'$[3]'), json_extract(value,'$[4]'), json_extract(value,'$[5]')
        FROM json_each(?1)
      `).bind(JSON.stringify(chunk)).run();
    }

    reportStep('Writing price signals', 4, 5);
    // Held back (quarantined) when a real retail price says the figure is absurd.
    const MSRP = `NULLIF(ls.brickset_msrp, 0)`;
    const write = await env.DB.prepare(`
      INSERT INTO pricing_signals (
        set_num, source, source_item_id, provider_family, condition, signal_type,
        currency, value, sample_count, sales_volume, source_observed_at, checked_at,
        match_status, flags_json, updated_at
      )
      SELECT ls.set_num, '${BRICKOWL_SOURCE}', s.boid, 'brickowl', s.cond,
             CASE WHEN s.win = 'six_month' THEN 'sold' ELSE 'modeled' END,
             'USD', s.usd, NULL, NULL, datetime('now'), datetime('now'),
             CASE WHEN ${MSRP} IS NOT NULL AND (s.usd < ${MSRP} * (CASE s.cond WHEN 'used_complete' THEN ${MIN_RETAIL_RATIO.used_complete} ELSE ${MIN_RETAIL_RATIO.new_sealed} END) OR s.usd > ${MSRP} * ${MAX_RETAIL_RATIO})
                  THEN 'quarantined' ELSE 'verified' END,
             json_array(s.win), datetime('now')
      FROM ${STAGE} s JOIN lego_sets ls ON ls.set_num = s.set_num
      WHERE s.usd >= 1 AND s.cond IN ('new_sealed', 'used_complete')
      ON CONFLICT(set_num, source, condition) DO UPDATE SET
        source_item_id=excluded.source_item_id, signal_type=excluded.signal_type, value=excluded.value, sales_volume=excluded.sales_volume,
        source_observed_at=CASE WHEN pricing_signals.value IS NOT excluded.value THEN excluded.source_observed_at ELSE pricing_signals.source_observed_at END,
        checked_at=excluded.checked_at, match_status=excluded.match_status,
        flags_json=excluded.flags_json, updated_at=datetime('now')
      WHERE pricing_signals.value IS NOT excluded.value
         OR pricing_signals.signal_type IS NOT excluded.signal_type
         OR pricing_signals.match_status IS NOT excluded.match_status
         OR pricing_signals.flags_json IS NOT excluded.flags_json
         OR pricing_signals.checked_at < datetime('now', '-${RECONFIRM_DAYS} days')
    `).run();
    const written = Number(write.meta?.changes || 0);
    // A set Brick Owl no longer prices must not keep an old figure forever.
    await env.DB.prepare(`
      DELETE FROM pricing_signals WHERE source='${BRICKOWL_SOURCE}'
        AND NOT EXISTS (SELECT 1 FROM ${STAGE} s WHERE s.set_num = pricing_signals.set_num AND s.cond = pricing_signals.condition)
    `).run();

    reportStep('Refreshing owned and wishlisted values', 5, 5);
    const { results } = await env.DB.prepare(`
      SELECT DISTINCT s.set_num FROM ${STAGE} s
      WHERE s.set_num IN (SELECT set_num FROM user_collection WHERE deleted_at IS NULL UNION SELECT set_num FROM user_wishlist)
    `).all<{ set_num: string }>();
    const priority = results.map((r) => r.set_num);
    if (priority.length) await recomputeBlendedValues(env.DB, priority, { strict: true });

    await recordIntegrationAttempt(env, 'brickowl', true);
    return persist(env, { at, ok: true, csvRows: rows, mapped: map.size, staged: prices.length, stagedUsed: prices.filter((p) => p.condition === 'used_complete').length, written, ambiguous, gbpUsd: Math.round(rate * 10000) / 10000 });
  } catch (e) {
    const msg = (e as Error)?.message || String(e);
    try { await recordIntegrationAttempt(env, 'brickowl', false, msg); } catch { /* ignore */ }
    await persist(env, { at, ok: false, error: msg });
    throw e;
  } finally {
    await env.DB.prepare(`DROP TABLE IF EXISTS ${STAGE}`).run().catch(() => {});
  }
}
