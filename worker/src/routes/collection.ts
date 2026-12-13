import { isProxyBasis } from '../../../public/js/lib/condition-pricing.js';
import { Hono, type Context } from 'hono';
import { requireMember } from '../auth';
import { formulaValuation } from '../lib/valuation';
import { fetchTracked } from '../lib/http';
import { enrichSetRecord, holdingQuoteForRollout, holdingValueForRollout, type HoldingValuationRow } from '../lib/market-sources';
import { logEvent } from '../lib/analytics';
import type { Env, Variables } from '../types';
import { runSyncProcess } from './google-sync';

// Max length for user free-text fields (notes, storage location, acquisition
// source) — persisted unbounded before, letting a client store multi-MB blobs.
const FREE_TEXT_MAX = 500;
import { awardXpForAdd } from '../lib/kids-xp';
import { scheduleBuildCacheRecompute } from '../lib/build-matcher';
import { activeCopies, applyHoldingFieldsToCopies, closeCopies, syncCopiesToQuantity, syncHoldingFromCopies } from '../lib/holding-copies';
import { parseSaleBody, saleStatement, preserveLegacySale } from '../lib/realized-sales';
import { hasProAccess } from '../lib/early-access';
import { purchasePriceError, isFuturePurchaseDate } from '../lib/purchase-validate';

const app = new Hono<{ Bindings: Env; Variables: Variables }>();

async function triggerGoogleSync(userId: string, c: Context<{ Bindings: Env; Variables: Variables }>) {
  try {
    const prefs = await c.env.DB.prepare('SELECT google_refresh_token, google_spreadsheet_id FROM user_prefs WHERE user_id=?')
      .bind(userId).first() as { google_refresh_token?: string; google_spreadsheet_id?: string } | null;
    if (prefs?.google_refresh_token) {
      c.executionCtx.waitUntil(
        runSyncProcess(userId, prefs.google_refresh_token, prefs.google_spreadsheet_id || null, c.env)
      );
    }
  } catch (err) {
    console.error('[sync-trigger] Failed to trigger Google Sheets sync:', err);
  }
}

app.use('*', requireMember);

// GET /api/collection — list user's collection
app.get('/', async (c) => {
  const userId = c.get('userId');

  // Hash the final representation: metadata, confidence and minifig changes
  // must invalidate the validator, not just a partial sum of prices.

  const { results } = await c.env.DB.prepare(`
    SELECT
      uc.id, uc.set_num, uc.quantity, uc.condition, uc.purchase_price,
      (SELECT json_group_array(json_object('condition', grade, 'quantity', units, 'known', known, 'paid', paid))
       FROM (
         SELECT hc.condition AS grade, count(*) AS units, count(hc.purchase_price) AS known,
                coalesce(sum(hc.purchase_price), 0) AS paid
           FROM holding_copies hc
          WHERE hc.user_id=uc.user_id AND hc.set_num=uc.set_num AND hc.deleted_at IS NULL AND hc.sold_at IS NULL
          GROUP BY hc.condition ORDER BY hc.condition
       )) AS copy_groups_json,
      uc.notes, uc.added_at, uc.purchased_at, uc.last_modified,
      uc.storage_location, uc.acquisition_source, uc.is_complete, uc.missing_pieces, uc.custom_image_url, uc.sell_target,
      s.name, s.theme, s.year, s.pieces, s.minifigs,
      s.brickset_dimensions, s.packaging_type, s.brickset_image_urls,
      s.retail_price, s.current_value, s.forecast_2y, s.forecast_5y,
      s.image_url, s.retired, s.retirement_risk_score, s.used_value, s.ebay_value,
      s.ebay_new_value, s.ebay_used_value, s.ebay_new_qty, s.ebay_used_qty,
      s.ebay_new_cached_at, s.ebay_used_cached_at, s.ebay_cached_at, s.cached_at,
      s.valuation_method, s.valuation_expires_at, s.source,
      s.bl_new_value, s.bl_new_qty, s.bl_new_min, s.bl_new_max,
      s.bl_used_qty, s.bl_used_min, s.bl_used_max,
      s.ebay_new_last_sold, s.ebay_used_last_sold,
      s.ebay_ask_value, s.ebay_ask_qty, s.ebay_ask_cached_at,
      s.pc_new_value, s.pc_complete_value, s.pc_cached_at,
      s.lego_in_stock, s.lego_retiring_soon,
      s.bl_cached_at, s.be_cached_at, s.blended_value,
      s.blended_confidence, s.blended_low, s.blended_high,
      ext.pc_loose_value, ext.pc_sales_volume,
      ext.pa_retail_value, ext.pa_lowest_offer, ext.pa_in_stock,
      ext.pa_best_merchant, ext.pa_offer_count,
      svn.fair_value AS v3_new_fair, svn.low AS v3_new_low, svn.high AS v3_new_high,
      svn.liquidation_value AS v3_new_liquidation, svn.confidence AS v3_new_confidence,
      svn.confidence_score AS v3_new_score, svn.sample_count AS v3_new_samples,
      svn.independent_family_count AS v3_new_families, svn.basis_json AS v3_new_basis,
      svn.flags_json AS v3_new_flags, svn.as_of AS v3_new_as_of,
      svu.fair_value AS v3_used_fair, svu.low AS v3_used_low, svu.high AS v3_used_high,
      svu.liquidation_value AS v3_used_liquidation, svu.confidence AS v3_used_confidence,
      svu.confidence_score AS v3_used_score, svu.sample_count AS v3_used_samples,
      svu.independent_family_count AS v3_used_families, svu.basis_json AS v3_used_basis,
      svu.flags_json AS v3_used_flags, svu.as_of AS v3_used_as_of
    FROM user_collection uc
    JOIN lego_sets s ON s.set_num = uc.set_num
    LEFT JOIN set_market_ext ext ON ext.set_num = s.set_num
    LEFT JOIN set_valuation_state svn ON svn.set_num=s.set_num AND svn.condition='new_sealed'
    LEFT JOIN set_valuation_state svu ON svu.set_num=s.set_num AND svu.condition='used_complete'
    WHERE uc.user_id = ? AND uc.deleted_at IS NULL
    ORDER BY uc.added_at DESC
  `).bind(userId).all<Record<string, unknown>>();

  // Fetch past 90 days history for sets in collection to calculate slopes on-the-fly
  const historyRows = await c.env.DB.prepare(`
    SELECT set_num, snapshot_date, current_value
    FROM set_value_history
    WHERE set_num IN (SELECT set_num FROM user_collection WHERE user_id = ? AND deleted_at IS NULL)
      AND snapshot_date >= DATE('now', '-90 days')
    ORDER BY set_num, snapshot_date ASC
  `).bind(userId).all<{ set_num: string; snapshot_date: string; current_value: number }>();

  const historyBySet: Record<string, Array<{ x: number; y: number }>> = {};
  if (historyRows.results) {
    const tempGroup: Record<string, Array<{ date: string; val: number }>> = {};
    for (const r of historyRows.results) {
      if (!tempGroup[r.set_num]) tempGroup[r.set_num] = [];
      tempGroup[r.set_num].push({ date: r.snapshot_date, val: r.current_value });
    }
    for (const [setNum, list] of Object.entries(tempGroup)) {
      if (list.length >= 14) {
        const firstTime = new Date(list[0].date).getTime();
        historyBySet[setNum] = list.map(item => ({
          x: (new Date(item.date).getTime() - firstTime) / (24 * 3600 * 1000),
          y: item.val
        }));
      }
    }
  }

  const trends: Record<string, { trend: 'rising' | 'stable' | 'falling'; slope: number }> = {};
  for (const [setNum, data] of Object.entries(historyBySet)) {
    const n = data.length;
    let sumX = 0, sumY = 0, sumXY = 0, sumXX = 0;
    for (const p of data) {
      sumX += p.x;
      sumY += p.y;
      sumXY += p.x * p.y;
      sumXX += p.x * p.x;
    }
    const denominator = n * sumXX - sumX * sumX;
    if (denominator === 0) {
      trends[setNum] = { trend: 'stable', slope: 0 };
      continue;
    }
    const slopeDaily = (n * sumXY - sumX * sumY) / denominator;
    const avgY = sumY / n;
    if (avgY === 0) {
      trends[setNum] = { trend: 'stable', slope: 0 };
      continue;
    }
    const slopePctPerWeek = (slopeDaily * 7 / avgY) * 100;
    let trend: 'rising' | 'stable' | 'falling' = 'stable';
    if (slopePctPerWeek > 0.5) trend = 'rising';
    else if (slopePctPerWeek < -0.5) trend = 'falling';
    trends[setNum] = { trend, slope: slopePctPerWeek };
  }

  const stateFromColumns = (row: Record<string, unknown>, prefix: 'v3_new' | 'v3_used', condition: 'new_sealed' | 'used_complete') => {
    if (row[`${prefix}_fair`] == null) return undefined;
    const parse = (value: unknown) => { try { return JSON.parse(String(value || '[]')); } catch { return []; } };
    return {
      condition,
      fair_value: row[`${prefix}_fair`], low: row[`${prefix}_low`], high: row[`${prefix}_high`],
      liquidation_value: row[`${prefix}_liquidation`], confidence: row[`${prefix}_confidence`],
      confidence_score: row[`${prefix}_score`], sample_count: row[`${prefix}_samples`],
      independent_family_count: row[`${prefix}_families`], basis: parse(row[`${prefix}_basis`]),
      flags: parse(row[`${prefix}_flags`]), as_of: row[`${prefix}_as_of`], model_version: 'v3',
    };
  };

  const items: Record<string, unknown>[] = results.map(row => {
    // Never apply the average of priced copies to missing costs. Only return
    // per-condition sums, with the same private quote logic as the holding.
    const groups = JSON.parse(String(row.copy_groups_json)) as Array<{
      condition: string; quantity: number; known: number; paid: number;
    }>;
    delete row.copy_groups_json;
    if (groups.length) row.copy_groups = groups.map(group => ({
      ...group, ...holdingQuoteForRollout({ ...row, condition: group.condition }, Number(c.env.PRICING_V3_READ_PERCENT || 0)),
    }));
    const t = trends[row.set_num as string] || { trend: 'stable', slope: 0 };
    const newState = stateFromColumns(row, 'v3_new', 'new_sealed');
    const usedState = stateFromColumns(row, 'v3_used', 'used_complete');
    const enriched = enrichSetRecord({
      ...row,
      __valuation_new: newState,
      __valuation_used: usedState,
      retired: !!row.retired,
      is_complete: !!row.is_complete,
      trend: t.trend,
      slope_90d: t.slope
    } as Record<string, unknown>);
    // The payload's 24h BrickLink display gate strips bl_new_value / used_value
    // from `enriched`; the holding's worth must not change with that display
    // window (the daily snapshot reads the raw columns), so value it on them.
    const { value: marketVal, basis } = holdingQuoteForRollout(row, Number(c.env.PRICING_V3_READ_PERCENT || 0));
    let annualizedRoi = null;
    if (row.purchased_at && Number(row.purchase_price) > 0 && marketVal > 0) {
      const years = (Date.now() - new Date(row.purchased_at as string).getTime()) / (365.25 * 24 * 3600 * 1000);
      if (years >= 0.08) {
        annualizedRoi = Math.pow(marketVal / Number(row.purchase_price), 1 / years) - 1;
      }
    }
    return { ...enriched, holding_market_value: marketVal, holding_basis: basis, annualized_roi: annualizedRoi } as Record<string, unknown>;
  });

  const holdingValue = (r: Record<string, unknown>): number => Number(r.holding_market_value) || 0;
  const totalValue = items.reduce((s, r) => s + holdingValue(r) * Number(r.quantity), 0);
  const totalPaid  = items.reduce((s, r) => s + (Number(r.purchase_price) || 0) * Number(r.quantity), 0);
  const minifigCount = items.reduce((s, r) => s + (Number(r.minifigs) || 0) * Number(r.quantity), 0);
  const count = items.length;
  const minifigsStats = await c.env.DB.prepare(`
    SELECT
      COALESCE(SUM(COALESCE(m.current_value, CASE m.rarity
        WHEN 'common' THEN 3.50
        WHEN 'uncommon' THEN 7.50
        WHEN 'rare' THEN 18.00
        WHEN 'legendary' THEN 50.00
        ELSE 3.50
      END) * um.quantity), 0) as fig_value,
      CAST(COUNT(um.fig_num) AS INTEGER) as fig_count
    FROM user_minifigs um
    JOIN minifigs m ON m.fig_num = um.fig_num
    WHERE um.user_id = ?
  `).bind(userId).first<{ fig_value: number; fig_count: number }>();

  const figValue = minifigsStats?.fig_value || 0;
  const figCount = minifigsStats?.fig_count || 0;

  // Portfolio-level pricing trust: what share of priced holdings rests on a
  // high/medium-confidence market value (vs. a thin/estimated one). Uses the
  // anomaly-aware blend confidence, falling back to the trust-panel confidence.
  const priced = items.filter(r => holdingValue(r) > 0);
  const confOf = (r: Record<string, unknown>) => String(r.market_value_confidence || r.confidence || '');
  const copyConfidence = (r: Record<string, unknown>) => {
    if (isProxyBasis(r.holding_basis)) return 'estimated';
    const valuation = r.valuation as any;
    const used = String(r.condition || '').startsWith('used');
    const state = valuation?.read_enabled ? (used ? valuation.used : valuation.new) : null;
    return String(state?.confidence || (used ? 'low' : confOf(r)));
  };
  const highMed = priced.filter(r => ['high', 'medium'].includes(copyConfidence(r))).length;
  const confidenceWeight = (r: Record<string, unknown>): number => {
    const confidence = copyConfidence(r);
    return confidence === 'high' ? 1 : confidence === 'medium' ? 0.75 : confidence === 'low' ? 0.25 : 0;
  };
  const quantityDenom = priced.reduce((sum, r) => sum + Number(r.quantity || 1), 0);
  const quantityNumer = priced.reduce((sum, r) => sum + Number(r.quantity || 1) * confidenceWeight(r), 0);
  const valueDenom = priced.reduce((sum, r) => sum + holdingValue(r) * Number(r.quantity || 1), 0);
  const valueNumer = priced.reduce((sum, r) => sum + holdingValue(r) * Number(r.quantity || 1) * confidenceWeight(r), 0);
  const pricingConfidence = {
    priced: priced.length,
    high_medium: highMed,
    pct: valueDenom ? Math.round((valueNumer / valueDenom) * 100) : 0,
    value_weighted_pct: valueDenom ? Math.round((valueNumer / valueDenom) * 100) : 0,
    quantity_weighted_pct: quantityDenom ? Math.round((quantityNumer / quantityDenom) * 100) : 0,
  };

  const payload = {
    items,
    total_value: totalValue,
    total_paid: totalPaid,
    count,
    minifig_count: minifigCount,
    fig_value: figValue,
    fig_count: figCount,
    total_value_with_figs: totalValue + figValue,
    pricing_confidence: pricingConfidence
  };
  const serialized = JSON.stringify(payload);
  // Read-time valuation as_of clocks are not semantic changes (weak validator).
  const validatorBody = JSON.stringify(payload, (key, value) => key === 'as_of' ? undefined : value);
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(validatorBody));
  const etag = `W/"${Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('')}"`;
  c.header('ETag', etag);
  c.header('Cache-Control', 'private, no-cache, must-revalidate');
  c.header('Vary', 'Authorization');
  if (c.req.header('if-none-match') === etag) return c.body(null, 304);
  c.header('Content-Type', 'application/json');
  return c.body(serialized);
});

// POST /api/collection — add/upsert a set
app.post('/', async (c) => {
  const userId = c.get('userId');
  const body = await c.req.json<{
    set_num?: string; quantity?: number; condition?: string;
    purchase_price?: number; notes?: string; purchased_at?: string;
  }>();
  // No condition given (a quick add from the catalog or set page) means a
  // sealed box: the value shown is the sealed market, and 'new' reads as
  // "opened" on the set page.
  const { set_num, quantity = 1, condition = 'sealed', purchase_price, purchased_at } = body;
  // Cap free text so a client can't persist multi-MB strings (D1 storage is
  // billed and every read pays for the bloat). 500 chars is generous for notes.
  const notes = body.notes != null ? String(body.notes).slice(0, FREE_TEXT_MAX) : body.notes;
  if (!set_num) return c.json({ error: 'set_num required' }, 400);
  const validConditions = ['new', 'used_good', 'used_acceptable', 'sealed'];
  if (!validConditions.includes(condition)) return c.json({ error: 'Invalid condition' }, 400);

  if (typeof quantity !== 'number' || !Number.isInteger(quantity) || quantity < 1) {
    return c.json({ error: 'Quantity must be an integer >= 1' }, 400);
  }
  const priceErr = purchasePriceError(purchase_price);
  if (priceErr) return c.json({ error: priceErr }, 400);
  if (purchased_at) {
    if (typeof purchased_at !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(purchased_at) || isNaN(Date.parse(purchased_at))) {
      return c.json({ error: 'Purchased at must be a valid YYYY-MM-DD date string' }, 400);
    }
    if (isFuturePurchaseDate(purchased_at)) return c.json({ error: 'Purchase date cannot be in the future' }, 400);
  }

  const existing = await c.env.DB.prepare('SELECT 1 FROM lego_sets WHERE set_num=?').bind(set_num).first();
  if (!existing) return c.json({ error: 'Set not found in catalog' }, 404);

  const prior = await c.env.DB.prepare('SELECT deleted_at FROM user_collection WHERE user_id = ? AND set_num = ?')
    .bind(userId, set_num).first<{ deleted_at: string | null }>();
  if (prior?.deleted_at) await preserveLegacySale(c.env.DB, userId, set_num).catch(() => {});
  await c.env.DB.prepare(`
    INSERT INTO user_collection (user_id, set_num, quantity, condition, purchase_price, notes, purchased_at, last_modified)
    VALUES (?, ?, ?, ?, ?, ?, ?, datetime('now'))
    ON CONFLICT (user_id, set_num) DO UPDATE SET
      quantity = EXCLUDED.quantity,
      condition = EXCLUDED.condition,
      purchase_price = COALESCE(EXCLUDED.purchase_price, user_collection.purchase_price),
      notes = COALESCE(EXCLUDED.notes, user_collection.notes),
      purchased_at = COALESCE(EXCLUDED.purchased_at, user_collection.purchased_at),
      last_modified = datetime('now'),
      deleted_at = NULL
  `).bind(userId, set_num, quantity, condition, purchase_price ?? null, notes ?? null, purchased_at ?? null).run();
  // Adding back a set that was sold starts a fresh holding: the old sale lives
  // on in the realized_sales ledger, not on the active row.
  if (prior?.deleted_at) {
    await c.env.DB.prepare(
      'UPDATE user_collection SET sold_price = NULL, sold_at = NULL, sold_fees = NULL WHERE user_id = ? AND set_num = ? AND deleted_at IS NULL'
    ).bind(userId, set_num).run();
  }
  // Tracked copies follow the new quantity (no-op when the set isn't tracked per copy).
  await syncCopiesToQuantity(c.env.DB, userId, set_num);
  // A set that just joined the vault is no longer wanted: take it off the
  // wishlist so its buy alerts stop (deep-testing BUG-022; same as the
  // wishlist's own "Bought it"). Re-adding to an existing holding leaves it.
  let removedFromWishlist = false;
  if (!prior || prior.deleted_at) {
    const del = await c.env.DB.prepare('DELETE FROM user_wishlist WHERE user_id = ? AND set_num = ?')
      .bind(userId, set_num).run().catch(() => null);
    removedFromWishlist = !!del?.meta?.changes;
  }

  const item = await c.env.DB.prepare(
    'SELECT * FROM user_collection WHERE user_id=? AND set_num=? AND deleted_at IS NULL'
  ).bind(userId, set_num).first();
  logEvent(c.env, 'set_added', userId, { setNum: set_num });
  const kidsResult = await awardXpForAdd(c.env.DB, userId);
  c.executionCtx.waitUntil(triggerGoogleSync(userId, c));
  // Pre-warm the "What can I build?" cache for the NEW collection state so the
  // next Build visit is instant instead of a guaranteed-cold multi-second scan.
  scheduleBuildCacheRecompute(c.env, userId, c.executionCtx);
  return c.json({ item, kids: kidsResult.xp_gained > 0 ? kidsResult : undefined, ...(removedFromWishlist ? { removed_from_wishlist: true } : {}) }, 201);
});

// GET /api/collection/export
// Pro (is_supporter) gates the investor toolkit: CSV export and full portfolio
// history depth. The flag comes from Play/Apple/Stripe purchase events and is
// the authoritative entitlement source (same check as scan/revalue limits).
async function isSupporter(c: { env: { DB: D1Database; EARLY_ACCESS_PRO?: string } }, userId: string): Promise<boolean> {
  if (hasProAccess(c.env, false)) return true;
  const pref = await c.env.DB.prepare(
    'SELECT is_supporter FROM user_prefs WHERE user_id=?'
  ).bind(userId).first<{ is_supporter: number }>().catch(() => null);
  return !!pref?.is_supporter;
}

// Export is tiered, never blocked: your own entered data (sets, qty, condition,
// purchase price/date, notes) always exports — data portability is a right, not
// a perk. Pro adds the computed market-intelligence columns (current value,
// retail, ROI), which are the product's derived work.
app.get('/export', async (c) => {
  const userId = c.get('userId');
  const pro = await isSupporter(c, userId);
  const { results } = await c.env.DB.prepare(`
    SELECT
      uc.id, uc.set_num, uc.quantity, uc.condition, uc.purchase_price,
      uc.purchased_at, uc.storage_location, uc.acquisition_source,
      uc.is_complete, uc.missing_pieces, uc.notes, uc.added_at, uc.sell_target,
      s.name, s.theme, s.year, s.pieces, s.minifigs,
      s.brickset_dimensions, s.packaging_type,
      s.retail_price, s.current_value, s.blended_value, s.used_value, s.ebay_used_value,
      s.pc_new_value, s.pc_complete_value,
      svn.fair_value AS v3_new_fair, svu.fair_value AS v3_used_fair, s.bl_new_value, s.bl_new_qty
    FROM user_collection uc
    JOIN lego_sets s ON s.set_num = uc.set_num
    LEFT JOIN set_valuation_state svn ON svn.set_num = s.set_num AND svn.condition = 'new_sealed'
    LEFT JOIN set_valuation_state svu ON svu.set_num = s.set_num AND svu.condition = 'used_complete'
    WHERE uc.user_id = ? AND uc.deleted_at IS NULL
    ORDER BY uc.added_at DESC
  `).bind(userId).all<Record<string, unknown>>();

  const csvCell = (v: unknown) => {
    if (v == null) return '';
    const s = String(v);
    if (s.includes(',') || s.includes('"') || s.includes('\n')) return '"' + s.replace(/"/g, '""') + '"';
    return s;
  };

  const headers = [
    'set_num','name','theme','year','pieces','minifigs',
    'condition','quantity','purchase_price','purchased_at',
    ...(pro ? ['current_value','retail_price','roi_pct'] : []),
    'storage_location','acquisition_source',
    'is_complete','missing_pieces','notes','added_at','sell_target',
  ];

  const rows = results.map(r => {
    const pp = Number(r.purchase_price);
    // Same condition-aware value as the vault total, not the legacy column.
    const cv = holdingValueForRollout(r as HoldingValuationRow, Number(c.env.PRICING_V3_READ_PERCENT || 0));
    const roi = pp > 0 && cv > 0 ? ((cv - pp) / pp * 100).toFixed(2) : '';
    const pa = r.purchased_at ? String(r.purchased_at).slice(0, 10) : '';
    const aa = r.added_at ? String(r.added_at).slice(0, 10) : '';
    return [
      r.set_num, r.name, r.theme, r.year, r.pieces, r.minifigs,
      r.condition, r.quantity, r.purchase_price ?? '', pa,
      ...(pro ? [cv || '', r.retail_price ?? '', roi] : []),
      r.storage_location ?? '', r.acquisition_source ?? '',
      r.is_complete == null ? 'true' : String(!!r.is_complete), r.missing_pieces ?? 0,
      r.notes ?? '', aa, r.sell_target ?? '',
    ].map(csvCell).join(',');
  });

  const csv = [headers.join(','), ...rows].join('\n');
  return new Response(csv, {
    headers: {
      'Content-Type': 'text/csv',
      'Content-Disposition': 'attachment; filename="brickvault-export.csv"',
      'Cache-Control': 'no-store, no-cache, must-revalidate, proxy-revalidate',
    },
  });
});

// GET /api/collection/history
// Free tier sees the last 90 days; Pro unlocks the full retained history (365d).
// The response reports the applied window + tier so the chart can show an
// honest "unlock 1y" affordance instead of silently truncating.
app.get('/history', async (c) => {
  const userId = c.get('userId');
  const requested = Math.min(parseInt(c.req.query('days') || '90', 10), 365);
  const pro = await isSupporter(c, userId);
  const days = pro ? requested : Math.min(requested, 90);
  const { results } = await c.env.DB.prepare(`
    SELECT snapshot_date, total_value, total_paid, set_count
    FROM portfolio_snapshots
    WHERE user_id = ? AND snapshot_date >= DATE('now', ? )
    ORDER BY snapshot_date ASC
  `).bind(userId, `-${days} days`).all();
  return c.json({ snapshots: results, days, pro });
});

// POST /api/collection/import
// POST /api/collection/sell — record what a set actually SOLD for, then
// soft-delete it from the vault. Sale prices feed the first-party community
// comps (anonymized, k-gated aggregates), so this is both a vault action and
// a data contribution.
app.post('/sell', async (c) => {
  const userId = c.get('userId');
  const body = await c.req.json<Record<string, unknown>>().catch(() => ({} as Record<string, unknown>));
  const set_num = body?.set_num;
  if (typeof set_num !== 'string' || !set_num) return c.json({ error: 'set_num required' }, 400);
  const sale = parseSaleBody(body);
  if (!sale.ok) return c.json({ error: sale.error }, 400);
  const { soldPrice: sold_price, soldAt: sold_at, soldFees: sold_fees, saleMarket } = sale;
  // A mixed lot has no single grade, even if the holding has a majority grade.
  const holding = await c.env.DB.prepare(`
    SELECT id, quantity, purchase_price, purchased_at,
      CASE WHEN NOT EXISTS (
        SELECT 1 FROM holding_copies hc WHERE hc.user_id = uc.user_id AND hc.set_num = uc.set_num
          AND hc.deleted_at IS NULL AND hc.sold_at IS NULL AND hc.condition IS NOT uc.condition
      ) THEN condition END AS condition
    FROM user_collection uc WHERE user_id=? AND set_num=? AND deleted_at IS NULL
  `).bind(userId, set_num).first<{ id: number; quantity: number; condition: string | null; purchase_price: number | null; purchased_at: string | null }>();
  if (!holding) return c.json({ error: 'Set not in your vault' }, 404);
  const qty = Math.max(1, Number(holding.quantity) || 1);
  const [, res] = await c.env.DB.batch([
    saleStatement(c.env.DB, {
      userId, setNum: set_num, quantity: qty, condition: holding.condition, saleMarket,
      costBasis: holding.purchase_price != null ? holding.purchase_price * qty : null,
      purchasedAt: holding.purchased_at, soldPrice: sold_price, soldFees: sold_fees, soldAt: sold_at,
      source: 'holding',
    }, holding.id),
    c.env.DB.prepare(`
      UPDATE user_collection
      SET sold_price=?, sold_at=?, sold_fees=?, deleted_at=datetime('now'), last_modified=datetime('now')
      WHERE id=? AND user_id=? AND set_num=? AND deleted_at IS NULL
    `).bind(sold_price, sold_at, sold_fees, holding.id, userId, set_num),
  ]);
  if (!res.meta.changes) return c.json({ error: 'Set not in your vault' }, 404);
  await closeCopies(c.env.DB, userId, set_num, { soldAt: sold_at });
  logEvent(c.env, 'set_sold', userId, { setNum: set_num });
  scheduleBuildCacheRecompute(c.env, userId, c.executionCtx);
  return c.json({ ok: true, set_num, sold_price, sold_at, sold_fees });
});

app.post('/import', async (c) => {
  const userId = c.get('userId');
  const body = await c.req.json<{ rows?: unknown[]; overwrite?: boolean; receipt?: boolean }>();
  const { rows, overwrite = false } = body;
  if (!Array.isArray(rows) || rows.length === 0) return c.json({ error: 'rows array required' }, 400);
  if (rows.length > 500) return c.json({ error: 'max 500 rows per import' }, 400);

  // Pre-load owned sets to avoid per-row duplicate queries when overwrite=false.
  let ownedSets = new Set<string>();
  const setKey = (v: string) => String(v || '').replace(/-1$/, '');
  if (!overwrite) {
    const { results: owned } = await c.env.DB.prepare(
      'SELECT set_num FROM user_collection WHERE user_id=? AND deleted_at IS NULL'
    ).bind(userId).all<{ set_num: string }>();
    ownedSets = new Set(owned.map(r => setKey(r.set_num)));
  }

  let skipped = 0;
  const errors: unknown[] = [];
  const stmts: D1PreparedStatement[] = [];
  const validConds = ['new', 'used_good', 'used_acceptable', 'sealed'];

  // Unknown sets fall back to a Rebrickable lookup, but that's an external
  // subrequest PER ROW: a 500-row import of unknown sets used to fire 500
  // serial fetches — blowing the Workers subrequest cap / 30s limit and
  // failing the whole import opaquely. Cap the lookups per request and dedupe
  // misses so duplicate rows of the same unknown set don't refetch.
  const EXTERNAL_LOOKUP_CAP = 25;
  let externalLookups = 0;
  const externalMisses = new Set<string>();

  // One IN (...) query per 100 distinct set numbers instead of one per row.
  const known = new Set<string>();
  const wanted = [...new Set((rows as Record<string, unknown>[]).map(r => String(r?.set_num || '').trim()).filter(Boolean))];
  for (let i = 0; i < wanted.length; i += 100) {
    const chunk = wanted.slice(i, i + 100);
    const { results } = await c.env.DB.prepare(`SELECT set_num FROM lego_sets WHERE set_num IN (${chunk.map(() => '?').join(',')})`)
      .bind(...chunk).all<{ set_num: string }>();
    for (const r of results) known.add(r.set_num);
  }

  const accepted: number[] = [];
  for (const [index, row] of (rows as Record<string, unknown>[]).entries()) {
    const set_num = String(row.set_num || '').trim();
    if (!set_num) { errors.push({ row, reason: 'missing set_num' }); continue; }

    let catalog = known.has(set_num);
    if (!catalog && externalMisses.has(set_num)) {
      errors.push({ set_num, reason: 'set not in catalog' }); skipped++; continue;
    }
    if (!catalog && c.env.REBRICKABLE_API_KEY && externalLookups >= EXTERNAL_LOOKUP_CAP) {
      errors.push({ set_num, reason: `unknown set — catalog lookup limit (${EXTERNAL_LOOKUP_CAP}) reached for this import; re-import the remaining rows to continue` });
      skipped++; continue;
    }
    if (!catalog && c.env.REBRICKABLE_API_KEY) {
      externalLookups++;
      try {
        const url = `https://rebrickable.com/api/v3/lego/sets/${encodeURIComponent(set_num)}/`;
        const rb = await fetchTracked(c.env, 'rebrickable', url, { headers: { 'Authorization': `key ${c.env.REBRICKABLE_API_KEY}` } });
        if (rb.ok) {
          const s = await rb.json() as { set_num: string; name: string; year: number; num_parts: number; num_minifigs: number; set_img_url: string };
          const vals = formulaValuation({ pieces: s.num_parts, year: s.year, retired: false, minifigs: s.num_minifigs || 0 });
          await c.env.DB.prepare(`
            INSERT INTO lego_sets (set_num,name,year,pieces,minifigs,image_url,retail_price,current_value,forecast_2y,forecast_5y,valuation_method,cached_at,source)
            VALUES (?,?,?,?,?,?,?,?,?,?,'formula_bulk',datetime('now'),'rebrickable')
            ON CONFLICT (set_num) DO UPDATE SET cached_at=datetime('now')
          `).bind(s.set_num, s.name, s.year, s.num_parts, s.num_minifigs || 0, s.set_img_url,
                  vals.retail_price, vals.current_value, vals.forecast_2y, vals.forecast_5y).run();
          catalog = true;
          known.add(set_num);
        } else {
          externalMisses.add(set_num);
        }
      } catch (e) {
        externalMisses.add(set_num);
        console.warn(`[import] Rebrickable fallback failed for ${set_num}:`, (e as Error).message);
      }
    }

    if (!catalog) { errors.push({ set_num, reason: 'set not in catalog' }); skipped++; continue; }

    const key = setKey(set_num);
    if (!overwrite && ownedSets.has(key)) { skipped++; continue; }

    const condition = validConds.includes(String(row.condition)) ? String(row.condition) : 'new';
    const quantity = Math.max(1, parseInt(String(row.quantity)) || 1);
    const rawPrice = row.purchase_price;
    const parsedPrice = rawPrice === undefined || rawPrice === null || String(rawPrice).trim() === ''
      ? null
      : Number(rawPrice);
    const purchase_price = parsedPrice !== null && Number.isFinite(parsedPrice) && parsedPrice >= 0 ? parsedPrice : null;
    const purchased_at = row.purchased_at ? String(row.purchased_at) : null;
    const notes = row.notes ? String(row.notes).slice(0, FREE_TEXT_MAX) : null;
    const storage_location = row.storage_location ? String(row.storage_location).slice(0, FREE_TEXT_MAX) : null;
    const acquisition_source = row.acquisition_source ? String(row.acquisition_source).slice(0, FREE_TEXT_MAX) : null;
    const is_complete = row.is_complete === 'false' || row.is_complete === false ? 0 : 1;
    const missing_pieces = parseInt(String(row.missing_pieces)) || 0;
    // Sell target (USD) round-trips through the CSV export; ignore anything
    // that isn't a sane positive price.
    const rawTarget = Number(row.sell_target);
    const sell_target = Number.isFinite(rawTarget) && rawTarget > 0 && rawTarget <= 10_000_000 ? rawTarget : null;

    stmts.push(c.env.DB.prepare(`
      INSERT INTO user_collection
        (user_id, set_num, quantity, condition, purchase_price, purchased_at,
         notes, storage_location, acquisition_source, is_complete, missing_pieces, sell_target, last_modified)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,datetime('now'))
      ON CONFLICT (user_id, set_num) DO UPDATE SET
        quantity = EXCLUDED.quantity,
        condition = EXCLUDED.condition,
        purchase_price = COALESCE(EXCLUDED.purchase_price, user_collection.purchase_price),
        purchased_at = COALESCE(EXCLUDED.purchased_at, user_collection.purchased_at),
        notes = COALESCE(EXCLUDED.notes, user_collection.notes),
        storage_location = COALESCE(EXCLUDED.storage_location, user_collection.storage_location),
        acquisition_source = COALESCE(EXCLUDED.acquisition_source, user_collection.acquisition_source),
        is_complete = EXCLUDED.is_complete,
        missing_pieces = EXCLUDED.missing_pieces,
        sell_target = COALESCE(EXCLUDED.sell_target, user_collection.sell_target),
        last_modified = datetime('now'),
        deleted_at = NULL
    `).bind(userId, set_num, quantity, condition, purchase_price, purchased_at,
        notes, storage_location, acquisition_source, is_complete, missing_pieces, sell_target));
    accepted.push(index);
    if (!overwrite) ownedSets.add(key);
  }

  // Batch writes conservatively to leave headroom in the invocation query budget.
  for (let i = 0; i < stmts.length; i += 100) {
    await c.env.DB.batch(stmts.slice(i, i + 100));
  }

  const imported = stmts.length;
  const allDuplicates = imported === 0 && skipped === rows.length;
  if (imported > 0) {
    c.executionCtx.waitUntil(triggerGoogleSync(userId, c));
    scheduleBuildCacheRecompute(c.env, userId, c.executionCtx);
  }
  return c.json({ imported, skipped, errors: errors.slice(0, 20), allDuplicates, ...(body.receipt === true ? { accepted } : {}) });
});

// GET /api/collection/:id
app.get('/:id', async (c) => {
  const userId = c.get('userId');
  const id = parseInt(c.req.param('id'), 10);
  if (!id) return c.json({ error: 'Invalid id' }, 400);

  const check = await c.env.DB.prepare(
    'SELECT id FROM user_collection WHERE id=? AND user_id=? AND deleted_at IS NULL'
  ).bind(id, userId).first();
  if (!check) return c.json({ error: 'Not found' }, 404);

  const item = await c.env.DB.prepare(`
    SELECT uc.*, s.name, s.theme, s.year, s.pieces, s.minifigs,
      s.retail_price, COALESCE(NULLIF(s.blended_value, 0), s.current_value) AS current_value,
      s.forecast_2y, s.forecast_5y, s.image_url
    FROM user_collection uc
    JOIN lego_sets s ON s.set_num = uc.set_num
    WHERE uc.id=? AND uc.user_id=? AND uc.deleted_at IS NULL
  `).bind(id, userId).first<Record<string, unknown>>();
  return c.json({ item: item ? { ...item, retired: !!item.retired, is_complete: !!item.is_complete } : null });
});

// PATCH /api/collection/:id
app.patch('/:id', async (c) => {
  const userId = c.get('userId');
  const id = parseInt(c.req.param('id'), 10);
  if (!id) return c.json({ error: 'Invalid id' }, 400);

  const check = await c.env.DB.prepare(
    'SELECT id FROM user_collection WHERE id=? AND user_id=? AND deleted_at IS NULL'
  ).bind(id, userId).first();
  if (!check) return c.json({ error: 'Not found' }, 404);

  const body = await c.req.json<Record<string, unknown>>();

  if ('quantity' in body) {
    const q = body.quantity;
    if (typeof q !== 'number' || !Number.isInteger(q) || q < 1) {
      return c.json({ error: 'Quantity must be an integer >= 1' }, 400);
    }
  }
  if ('condition' in body) {
    const cond = body.condition;
    const validConditions = ['new', 'used_good', 'used_acceptable', 'sealed'];
    if (typeof cond !== 'string' || !validConditions.includes(cond)) {
      return c.json({ error: 'Invalid condition' }, 400);
    }
  }
  if ('purchase_price' in body) {
    const priceErr = purchasePriceError(body.purchase_price);
    if (priceErr) return c.json({ error: priceErr }, 400);
  }
  if ('purchased_at' in body && body.purchased_at) {
    const pa = body.purchased_at;
    if (typeof pa !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(pa) || isNaN(Date.parse(pa))) {
      return c.json({ error: 'Purchased at must be a valid YYYY-MM-DD date string' }, 400);
    }
    if (isFuturePurchaseDate(pa)) return c.json({ error: 'Purchase date cannot be in the future' }, 400);
  }
  if ('sell_target' in body) {
    const st = body.sell_target;
    if (st !== null && (typeof st !== 'number' || !Number.isFinite(st) || st <= 0 || st > 10_000_000)) {
      return c.json({ error: 'Sell target must be a positive number or null' }, 400);
    }
  }
  if ('missing_pieces' in body) {
    const mp = body.missing_pieces;
    if (typeof mp !== 'number' || !Number.isInteger(mp) || mp < 0) {
      return c.json({ error: 'Missing pieces must be an integer >= 0' }, 400);
    }
  }

  const ALLOWED = ['quantity','condition','purchase_price','purchased_at','notes',
                   'storage_location','acquisition_source','is_complete','missing_pieces','sell_target'];
  const FREE_TEXT = new Set(['notes', 'storage_location', 'acquisition_source']);
  const fields: string[] = [];
  const vals: unknown[] = [];
  for (const key of ALLOWED) {
    if (key in body) {
      fields.push(`${key}=?`);
      const v = key === 'is_complete' ? (body[key] ? 1 : 0)
        : (FREE_TEXT.has(key) && body[key] != null ? String(body[key]).slice(0, FREE_TEXT_MAX) : body[key]);
      vals.push(v);
    }
  }
  if (!fields.length) return c.json({ error: 'No fields to update' }, 400);
  // A new (or cleared) sell target re-arms its one-shot alert.
  if ('sell_target' in body) fields.push('sell_target_alerted_at=NULL');
  fields.push(`last_modified=datetime('now')`);
  vals.push(id, userId);

  await c.env.DB.prepare(
    `UPDATE user_collection SET ${fields.join(',')} WHERE id=? AND user_id=?`
  ).bind(...vals).run();
  // Holdings tracked per copy: holding-level edits apply to every copy, and a
  // new quantity adds or removes copies, then the aggregate is recomputed.
  const held = await c.env.DB.prepare('SELECT set_num FROM user_collection WHERE id=? AND user_id=?')
    .bind(id, userId).first<{ set_num: string }>();
  if (held && (await activeCopies(c.env.DB, userId, held.set_num)).length) {
    await applyHoldingFieldsToCopies(c.env.DB, userId, held.set_num, body);
    if ('quantity' in body) await syncCopiesToQuantity(c.env.DB, userId, held.set_num);
    else await syncHoldingFromCopies(c.env.DB, userId, held.set_num);
  }

  const item = await c.env.DB.prepare(
    'SELECT * FROM user_collection WHERE id=? AND user_id=? AND deleted_at IS NULL'
  ).bind(id, userId).first<Record<string, unknown>>();
  c.executionCtx.waitUntil(triggerGoogleSync(userId, c));
  scheduleBuildCacheRecompute(c.env, userId, c.executionCtx);
  return c.json({ item: item ? { ...item, is_complete: !!item.is_complete } : null });
});

// DELETE /api/collection/:id
app.delete('/:id', async (c) => {
  const userId = c.get('userId');
  const id = parseInt(c.req.param('id'), 10);
  if (!id) return c.json({ error: 'Invalid id' }, 400);

  const check = await c.env.DB.prepare(
    'SELECT id FROM user_collection WHERE id=? AND user_id=? AND deleted_at IS NULL'
  ).bind(id, userId).first();
  if (!check) return c.json({ error: 'Not found' }, 404);

  const removed = await c.env.DB.prepare('SELECT set_num FROM user_collection WHERE id=? AND user_id=?')
    .bind(id, userId).first<{ set_num: string }>();
  await c.env.DB.prepare(
    `UPDATE user_collection SET deleted_at=datetime('now') WHERE id=? AND user_id=?`
  ).bind(id, userId).run();
  if (removed) await closeCopies(c.env.DB, userId, removed.set_num);
  logEvent(c.env, 'set_removed', userId);
  scheduleBuildCacheRecompute(c.env, userId, c.executionCtx);
  c.executionCtx.waitUntil(triggerGoogleSync(userId, c));
  return c.body(null, 204);
});

export { app as collectionRoute };
