import { Hono } from 'hono';
import { CATALOG_COLS, MARKET_EXT_JOIN, attachCatalogValuationState } from './sets-sql';
import { enrichSetRecord } from '../lib/market-sources';
import type { Env, Variables } from '../types';

const app = new Hono<{ Bindings: Env; Variables: Variables }>();

// Compact seed catalog for OFFLINE use. The native app bundles public/, so a
// snapshot of this endpoint (public/data/seed-catalog.json, generated at build
// time by scripts/gen-seed-catalog.mjs) ships INSIDE the app — a fresh install
// with no network can still browse/search the top sets. Public: no user data,
// just catalog rows the /search endpoint already exposes to guests.
//
// Only the fields the catalog card + basic offline detail render are kept, so
// the payload stays small (~200 bytes/set gzipped). Everything else still
// resolves online and caches per-view as it does today.
const SEED_FIELDS = [
  'set_num', 'name', 'year', 'theme', 'subtheme', 'pieces', 'minifigs',
  'image_url', 'retired', 'retirement_risk_score', 'lego_retiring_soon',
  'market_value', 'market_value_confidence', 'retail_price', 'value_withheld',
  'forecast_2y', 'forecast_5y', 'deal_signal', 'deal_strong', 'deal_discount_pct',
] as const;
// Plus `barcodes` (string[]) when the set has any; see seedBarcodes().

const DEFAULT_LIMIT = 2000;
const MAX_PAGE = 5000; // per-request cap; the generator pages through with offset for the full catalog.
const KV_TTL = 86_400; // 24h — the catalog head moves slowly; the build snapshot is the real cache.
// v5 adds `barcodes` so the scanner can resolve a barcode offline.
const SEED_MODEL_VERSION = 'v5';
let generationMemo: { value: string; expiresAt: number } | null = null;

async function valuationGeneration(db: D1Database): Promise<string> {
  if (generationMemo && generationMemo.expiresAt > Date.now()) return generationMemo.value;
  const row = await db.prepare(`
    SELECT COALESCE(MAX(updated_at), 'empty') AS updated_at,
           CAST(COUNT(*) AS INTEGER) AS row_count
    FROM set_valuation_state
  `).first<{ updated_at: string; row_count: number }>();
  const value = `${String(row?.updated_at || 'empty').replace(/[^0-9A-Za-z_-]/g, '')}-${Number(row?.row_count || 0)}`;
  generationMemo = { value, expiresAt: Date.now() + 60_000 };
  return value;
}

function pick(row: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const k of SEED_FIELDS) {
    const v = row[k];
    // Drop null/0/empty to shrink the payload; the client treats missing as absent.
    if (v !== null && v !== undefined && v !== 0 && v !== '') out[k] = v;
  }
  // Guarantee a display value offline: the blend can return null when a row has
  // no live price signals, so fall back to the persisted blended/current value.
  if (row.value_withheld) return out;
  if (out.market_value == null) {
    const fallback = Number(row.blended_value) || Number(row.current_value) || 0;
    if (fallback > 0) out.market_value = fallback;
  }
  return out;
}

const SEED_ORDER = 'ORDER BY COALESCE(NULLIF(s.blended_value, 0), s.current_value, 0) DESC, s.set_num';

// Every barcode a seed set is sold under (its catalog UPC plus the EU/UK/US
// codes in set_barcodes), for the same page as the main query. Kept out of
// CATALOG_COLS, which is at the wishlist's 100-column limit. Non-fatal: a
// failure only means this page ships without offline barcodes.
async function seedBarcodes(db: D1Database, limit: number, offset: number): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  const page = (codes: string) => db.prepare(
    `SELECT s.set_num, s.upc, ${codes} AS codes
     FROM lego_sets s
     WHERE s.image_url IS NOT NULL
     ${SEED_ORDER}
     LIMIT ? OFFSET ?`,
  ).bind(limit, offset).all<{ set_num: string; upc: string | null; codes: string | null }>();
  let rows: { set_num: string; upc: string | null; codes: string | null }[] = [];
  try {
    rows = (await page('(SELECT group_concat(b.code) FROM set_barcodes b WHERE b.set_num = s.set_num)')).results || [];
  } catch {
    // No set_barcodes table (older or test databases): the catalog UPC alone.
    try { rows = (await page('NULL')).results || []; }
    catch (e) { console.warn('[catalog-seed] barcodes skipped:', (e as Error).message); }
  }
  for (const row of rows) {
    const list = [...new Set([row.upc, ...String(row.codes || '').split(',')]
      .map((code) => String(code || '').replace(/\D/g, ''))
      .filter((code) => code.length >= 8 && code.length <= 14))];
    if (list.length) out.set(String(row.set_num), list);
  }
  return out;
}

app.get('/seed', async (c) => {
  const requested = Number(c.req.query('limit'));
  const limit = Number.isFinite(requested) && requested > 0
    ? Math.min(Math.floor(requested), MAX_PAGE)
    : DEFAULT_LIMIT;
  const requestedOffset = Number(c.req.query('offset'));
  const offset = Number.isFinite(requestedOffset) && requestedOffset > 0 ? Math.floor(requestedOffset) : 0;

  // v3 invalidates seed pages cached before PriceCharting quarantine became a
  // mandatory read-path override. Android builds must never bundle those
  // legacy values for offline use.
  const generation = await valuationGeneration(c.env.DB);
  const kvKey = `catalog:seed:guarded:${SEED_MODEL_VERSION}:${generation}:${limit}:${offset}`;
  // Only the page shapes the build generator and the app request are cached.
  // The endpoint is public, so caching every limit/offset pair let anyone mint
  // unbounded KV writes; other shapes are still served, just not stored.
  const standardPage = (limit === DEFAULT_LIMIT || limit === MAX_PAGE) && offset % limit === 0;
  const kv = standardPage ? c.env.CACHE_KV : undefined;
  if (kv) {
    const cached = await kv.get(kvKey);
    if (cached) {
      const etag = `"seed-${limit}-${offset}-${cached.length}"`;
      if (c.req.header('if-none-match') === etag) return c.body(null, 304);
      c.header('ETag', etag);
      c.header('Cache-Control', 'public, max-age=3600, s-maxage=86400, stale-while-revalidate=604800');
      c.header('Content-Type', 'application/json');
      return c.body(cached);
    }
  }

  // Sets by market value, image-backed — value DESC so the "head" (the sets
  // people actually browse) comes first; set_num tiebreak makes the ordering
  // deterministic so offset pagination is stable across pages during a build.
  // enrichSetRecord derives market_value etc. exactly as /search does, so seed
  // rows are drop-in for the catalog card.
  const { results } = await c.env.DB.prepare(
    `SELECT ${CATALOG_COLS} FROM lego_sets s ${MARKET_EXT_JOIN}
     WHERE s.image_url IS NOT NULL
     ${SEED_ORDER}
     LIMIT ? OFFSET ?`,
  ).bind(limit, offset).all<Record<string, unknown>>();

  const codes = await seedBarcodes(c.env.DB, limit, offset);
  const sets = (results || []).map((r) => {
    const row = pick(enrichSetRecord(attachCatalogValuationState({ ...r, retired: !!r.retired })));
    const list = codes.get(String(r.set_num));
    if (list?.length) row.barcodes = list;
    return row;
  });
  const body = JSON.stringify({ model_version: SEED_MODEL_VERSION, valuation_generation: generation, generated_at: new Date().toISOString(), count: sets.length, offset, sets });

  if (kv) c.executionCtx.waitUntil(kv.put(kvKey, body, { expirationTtl: KV_TTL }));
  const etag = `"seed-${limit}-${offset}-${body.length}"`;
  c.header('ETag', etag);
  c.header('Cache-Control', 'public, max-age=3600, s-maxage=86400, stale-while-revalidate=604800');
  c.header('Content-Type', 'application/json');
  return c.body(body);
});

export { app as catalogSeedRoute };
