import { Hono } from 'hono';
import { optionalMember, requireMember } from '../auth';
import { fetchMinifigDetail } from '../lib/rebrickable';
import { logEvent } from '../lib/analytics';
import { minifigCsvField, parseMinifigHoldingBody } from '../lib/minifig-holding';
import { displayMinifig, minifigPriceFresh, roundedEstimate } from '../lib/minifig-display';
import { findSetByBarcodeLocal } from '../lib/barcodes';
import type { Env, Variables } from '../types';

const app = new Hono<{ Bindings: Env; Variables: Variables }>();

app.use('*', optionalMember);

// GET /api/minifigs
app.get('/', async (c) => {
  const userId = c.get('userId') || '';
  const series = c.req.query('series') || '';
  const q      = c.req.query('q')      || '';
  const rarity = c.req.query('rarity') || '';
  const owned  = c.req.query('owned')  || ''; // 'yes' | 'no'
  const sort   = c.req.query('sort')   || 'rarity_desc';
  const lim    = Math.min(parseInt(c.req.query('limit')  || '30', 10), 100);
  const offset = Math.max(parseInt(c.req.query('offset') || '0',  10), 0);

  const buildWhere = (extraParams: unknown[]) => {
    const where: string[] = [];
    if (series) { where.push(`m.series = ?`);               extraParams.push(series); }
    if (q)      { where.push(`LOWER(m.name) LIKE LOWER(?)`); extraParams.push(`%${q}%`); }
    if (rarity) { where.push(`m.rarity = ?`);               extraParams.push(rarity); }
    if (owned === 'yes') where.push(`COALESCE(um.quantity, 0) > 0`);
    if (owned === 'no')  where.push(`COALESCE(um.quantity, 0) = 0`);
    return where.length ? `WHERE ${where.join(' AND ')}` : '';
  };

  const pageParams: unknown[] = [userId];
  const pageWhereSQL = buildWhere(pageParams);
  pageParams.push(lim, offset);

  const countParams: unknown[] = [userId];
  const countWhereSQL = buildWhere(countParams);

  const rarityFallbackExpr = `CASE m.rarity
    WHEN 'common' THEN 3.50
    WHEN 'uncommon' THEN 7.50
    WHEN 'rare' THEN 18.00
    WHEN 'legendary' THEN 50.00
    ELSE 3.50
  END`;
  const valExpr = `COALESCE(m.current_value, ${rarityFallbackExpr})`;

  let orderBy = `ORDER BY CASE m.rarity WHEN 'legendary' THEN 4 WHEN 'rare' THEN 3 WHEN 'uncommon' THEN 2 ELSE 1 END DESC, m.name ASC`;
  if (sort === 'value_desc') {
    orderBy = `ORDER BY ${valExpr} DESC, m.name ASC`;
  } else if (sort === 'value_asc') {
    orderBy = `ORDER BY ${valExpr} ASC, m.name ASC`;
  } else if (sort === 'name_asc') {
    orderBy = `ORDER BY m.name ASC`;
  } else if (sort === 'scarcity') {
    // Rarest first = fewest set appearances; unknown (NULL/0) sorts to the end.
    orderBy = `ORDER BY (m.appears_in_sets IS NULL OR m.appears_in_sets = 0) ASC, m.appears_in_sets ASC, m.name ASC`;
  } else if (sort === 'year_desc') {
    orderBy = `ORDER BY (m.year IS NULL) ASC, m.year DESC, m.name ASC`;
  } else if (sort === 'year_asc') {
    orderBy = `ORDER BY (m.year IS NULL) ASC, m.year ASC, m.name ASC`;
  } else if (sort === 'rarity_asc') {
    // Common first (inverse of the default legendary-first rarity tier sort).
    orderBy = `ORDER BY CASE m.rarity WHEN 'legendary' THEN 4 WHEN 'rare' THEN 3 WHEN 'uncommon' THEN 2 ELSE 1 END ASC, m.name ASC`;
  } else if (sort === 'name_desc') {
    orderBy = `ORDER BY m.name DESC`;
  } else if (sort === 'scarcity_asc') {
    // Inverse of "rarest": most-common first (most set appearances); unknown last.
    orderBy = `ORDER BY (m.appears_in_sets IS NULL OR m.appears_in_sets = 0) ASC, m.appears_in_sets DESC, m.name ASC`;
  }

  const [pageRes, countRes, aggregateRes] = await Promise.all([
    c.env.DB.prepare(
      `SELECT m.fig_num, m.name, m.series, m.rarity, m.image_url, m.added_at, m.source,
              m.current_value, m.ebay_value, m.cached_at, m.year, m.num_parts, m.appears_in_sets,
              COALESCE(um.quantity, 0) as owned_qty,
              um.purchase_price -- the caller's own holding (NULL when signed out); signed requests are no-store
       FROM minifigs m
       LEFT JOIN user_minifigs um ON um.fig_num = m.fig_num AND um.user_id = ?
       ${pageWhereSQL}
       ${orderBy}
       LIMIT ? OFFSET ?`
    ).bind(...pageParams).all<Record<string, unknown>>(),
    c.env.DB.prepare(
      `SELECT CAST(COUNT(*) AS INTEGER) AS total
       FROM minifigs m
       LEFT JOIN user_minifigs um ON um.fig_num = m.fig_num AND um.user_id = ?
       ${countWhereSQL}`
    ).bind(...countParams).first<{ total: number }>(),
    userId
      ? c.env.DB.prepare(
          `SELECT
             CAST(COALESCE(SUM(um.quantity), 0) AS INTEGER) AS owned_count,
             COALESCE(SUM(COALESCE(m.current_value, ${rarityFallbackExpr}) * um.quantity), 0) AS owned_value
           FROM user_minifigs um
           JOIN minifigs m ON m.fig_num = um.fig_num
           WHERE um.user_id = ? AND um.quantity > 0`
        ).bind(userId).first<{ owned_count: number; owned_value: number }>()
      : Promise.resolve({ owned_count: 0, owned_value: 0 }),
  ]);

  const total = countRes?.total ?? 0;
  const results = pageRes.results;

  // Background: enrich up to 5 minifigs missing metadata (year, num_parts, appears_in_sets)
  if (c.env.REBRICKABLE_API_KEY) {
    const stale = results
      .filter(r => r.year == null)
      .slice(0, 5)
      .map(r => r.fig_num as string);
    if (stale.length > 0) {
      c.executionCtx.waitUntil((async () => {
        for (const figNum of stale) {
          try {
            const detail = await fetchMinifigDetail(figNum, c.env);
            if (!detail) continue;
            await c.env.DB.prepare(
              `UPDATE minifigs SET year=?, num_parts=?, appears_in_sets=? WHERE fig_num=? AND year IS NULL`
            ).bind(detail.year, detail.num_parts, detail.set_count, figNum).run();
          } catch { /* non-fatal */ }
        }
      })());
    }
  }

  return c.json({
    minifigs: results.map((r) => displayMinifig(r)),
    total,
    hasMore: offset + results.length < total,
    aggregates: {
      owned_count: Number(aggregateRes?.owned_count) || 0,
      owned_value: Number(aggregateRes?.owned_value) || 0,
    },
  });
});

// GET /api/minifigs/series — distinct series with counts, for the filter UI.
// Most-populated first; only real (non-empty) series. Cheap, cacheable.
app.get('/series', async (c) => {
  const res = await c.env.DB.prepare(
    `SELECT series, CAST(COUNT(*) AS INTEGER) AS n
     FROM minifigs
     WHERE series IS NOT NULL AND series <> ''
     GROUP BY series
     ORDER BY n DESC, series ASC
     LIMIT 40`
  ).all<{ series: string; n: number }>();
  return c.json({ series: res.results });
});

// GET /api/minifigs/blindbox?code=<upc-or-setnum> — identify a Collectible
// Minifigures SERIES from a sealed bag/box barcode and list its candidate figs.
// A blind bag's barcode identifies the series, not the specific sealed fig
// (that needs the printed bump code), so we return the whole series roster for
// the user to pick from.
app.get('/blindbox', async (c) => {
  const code = (c.req.query('code') || '').trim().replace(/\s+/g, '');
  if (!code) return c.json({ error: 'Scan or enter a barcode.' }, 400);

  // Resolve the scanned code to a catalog set: by UPC, the set number, or the
  // first individual-fig set number (some bags carry a fig-level barcode).
  // A series is sold under several barcodes (US and EU, box and bag).
  const byBarcode = await findSetByBarcodeLocal(c.env, code, c.get('userId'));
  const set = await c.env.DB.prepare(
    `SELECT set_num, name, theme FROM lego_sets WHERE set_num = ?1 OR (?1 IS NULL AND set_num IN (?2, ?3)) LIMIT 1`
  ).bind(byBarcode?.setNum ?? null, code, code + '-1').first<{ set_num: string; name: string; theme: string }>();
  if (!set) return c.json({ error: "That barcode isn't in the catalog. Try the series number (e.g. 71045)." }, 404);
  if (String(set.theme) !== 'Collectible Minifigures') {
    return c.json({ error: `That's "${set.name}" — not a Collectible Minifigures series.` }, 404);
  }

  const prefix = String(set.set_num).split('-')[0];
  const figsRes = await c.env.DB.prepare(
    `SELECT DISTINCT m.fig_num, m.name, m.series, m.rarity, m.image_url, m.current_value, m.cached_at, m.year, m.appears_in_sets
     FROM lego_sets ls
     JOIN set_minifigs sm ON sm.set_num = ls.set_num
     JOIN minifigs m ON m.fig_num = sm.fig_num
     WHERE ls.set_num LIKE ? AND ls.theme = 'Collectible Minifigures'
       AND ls.name NOT LIKE '%Complete%' AND ls.name NOT LIKE '%Random%'
       AND ls.name NOT LIKE '%Sealed Box%' AND ls.name NOT LIKE '% Pack%'
     ORDER BY m.name`
  ).bind(prefix + '-%').all<Record<string, unknown>>();

  // Clean series label from the box/random entry (which carries "Series N").
  const seriesRow = await c.env.DB.prepare(
    `SELECT name FROM lego_sets WHERE set_num LIKE ? AND (name LIKE '%Random%' OR name LIKE '%Complete%' OR name LIKE '%Sealed Box%') ORDER BY set_num LIMIT 1`
  ).bind(prefix + '-%').first<{ name: string }>();
  const series = String(seriesRow?.name || set.name)
    .replace(/\s*-\s*(Random Box|Random Bag|Complete.*|Sealed Box).*$/i, '')
    .trim();

  return c.json({ series, set_num: set.set_num, figs: figsRes.results.map((r) => displayMinifig(r)) });
});

// GET /api/minifigs/rare-finds — the signed-in user's OWNED rare/legendary figs
// (value desc) for the collection highlight. Empty for guests (owned figs are
// local-only without an account).
app.get('/rare-finds', async (c) => {
  const userId = c.get('userId') || '';
  if (!userId) return c.json({ figs: [] });
  const { results } = await c.env.DB.prepare(`
    SELECT m.fig_num, m.name, m.series, m.rarity, m.image_url, m.current_value, m.cached_at,
           m.year, m.num_parts, m.appears_in_sets, um.quantity
    FROM user_minifigs um
    JOIN minifigs m ON m.fig_num = um.fig_num
    WHERE um.user_id = ? AND um.quantity > 0 AND m.rarity IN ('rare', 'legendary')
    ORDER BY CASE m.rarity WHEN 'legendary' THEN 2 ELSE 1 END DESC, COALESCE(m.current_value, 0) DESC
    LIMIT 24
  `).bind(userId).all<Record<string, unknown>>();
  return c.json({ figs: (results || []).map((r) => displayMinifig(r)) });
});

// GET /api/minifigs/export — private, owner-scoped loose-minifigure holdings.
// Keep this static route above /:fignum so "export" is never treated as a fig id.
app.get('/export', requireMember, async (c) => {
  const userId = c.get('userId');
  const { results } = await c.env.DB.prepare(`
    SELECT m.fig_num, m.name, m.series, um.quantity, um.condition,
           um.purchase_price AS purchase_price_usd, um.purchased_at, um.notes
    FROM user_minifigs um
    JOIN minifigs m ON m.fig_num = um.fig_num
    WHERE um.user_id = ?
    ORDER BY m.name COLLATE NOCASE ASC, m.fig_num ASC
  `).bind(userId).all<Record<string, unknown>>();
  const fields = ['fig_num', 'name', 'series', 'quantity', 'condition', 'purchase_price_usd', 'purchased_at', 'notes'];
  const csv = [
    fields.join(','),
    ...results.map((row) => fields.map((field) => minifigCsvField(row[field])).join(',')),
  ].join('\r\n');
  return new Response(csv, {
    headers: {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': 'attachment; filename="brickvault-minifigs.csv"',
      'Cache-Control': 'private, no-store',
    },
  });
});

// GET /api/minifigs/:fignum/sets — the sets a minifig appears in (turns the
// fig detail into a navigable hub). Public. image_url is proxied by the global
// image-rewrite middleware. Newest first.
app.get('/:fignum/sets', async (c) => {
  const figNum = c.req.param('fignum');
  const { results } = await c.env.DB.prepare(`
    SELECT ls.set_num, ls.name, ls.year, ls.image_url,
           COALESCE(NULLIF(ls.blended_value, 0), ls.current_value) AS value,
           sm.quantity
    FROM set_minifigs sm
    JOIN lego_sets ls ON ls.set_num = sm.set_num
    WHERE sm.fig_num = ?
    ORDER BY COALESCE(ls.year, 0) DESC, ls.set_num ASC
    LIMIT 50
  `).bind(figNum).all<Record<string, unknown>>();
  return c.json({ sets: results || [] });
});

// GET /api/minifigs/:fignum/history?days=90 — daily value snapshots powering the
// minifig trend chart (mirrors the set history endpoint). Public.
app.get('/:fignum/history', async (c) => {
  const figNum = c.req.param('fignum');
  const days = Math.min(parseInt(c.req.query('days') || '90', 10), 365);
  const { results } = await c.env.DB.prepare(`
    SELECT snapshot_date, current_value
    FROM minifig_value_history
    WHERE fig_num = ? AND snapshot_date >= DATE('now', ?)
    ORDER BY snapshot_date ASC
  `).bind(figNum, `-${days} days`).all<{ snapshot_date: string; current_value: number | null }>();
  // Same rule as the headline price: past days are our rounded estimates.
  const history = results.map((r) => (Number(r.current_value) > 0 && !minifigPriceFresh(r.snapshot_date)
    ? { ...r, current_value: roundedEstimate(Number(r.current_value)) } : r));
  return c.json({ history, days });
});

// GET /api/minifigs/:fignum — single minifig detail: market value + sources +
// freshness + rarity factors. Public. Falls back to a clearly-flagged rarity
// estimate when the fig hasn't been priced yet. image_url is proxied by the
// global image-rewrite middleware.
app.get('/:fignum', async (c) => {
  const userId = c.get('userId') || '';
  const figNum = c.req.param('fignum');
  const stored = await c.env.DB.prepare(`
    SELECT m.fig_num, m.name, m.series, m.rarity, m.image_url, m.year, m.num_parts,
           m.appears_in_sets, m.current_value, m.ebay_value, m.ebay_qty, m.source,
           m.cached_at, COALESCE(um.quantity, 0) AS owned_qty
    FROM minifigs m
    LEFT JOIN user_minifigs um ON um.fig_num = m.fig_num AND um.user_id = ?
    WHERE m.fig_num = ?
  `).bind(userId, figNum).first<Record<string, unknown>>();
  if (!stored) return c.json({ error: 'Minifig not found' }, 404);
  const fig = displayMinifig(stored);

  // Display value: real market value when priced, else a rarity-keyed estimate.
  const rarityFallback: Record<string, number> = { common: 3.5, uncommon: 7.5, rare: 18, legendary: 50 };
  const priced = fig.current_value != null && Number(fig.current_value) > 0;
  const value = priced ? Number(fig.current_value) : (rarityFallback[String(fig.rarity)] ?? 3.5);

  const holding = userId ? await c.env.DB.prepare(`SELECT quantity, condition, purchase_price, purchased_at, notes FROM user_minifigs WHERE user_id=? AND fig_num=?`).bind(userId, figNum).first() : null;
  if (userId) c.header('Cache-Control', 'private, no-store');
  return c.json({
    holding,
    minifig: { ...fig, value, value_is_estimate: !priced || !!fig.value_is_estimate },
  });
});

// PUT /api/minifigs/:fignum — create or partially update an owned holding.
app.put('/:fignum', requireMember, async (c) => {
  const userId = c.get('userId');
  const figNum = c.req.param('fignum');
  let body;
  try {
    body = parseMinifigHoldingBody(await c.req.text());
  } catch (error) {
    return c.json({ error: (error as Error).message }, 400);
  }

  const supplied = (key: keyof typeof body) => Object.hasOwn(body, key);
  const holding = await c.env.DB.prepare(`
    INSERT INTO user_minifigs
      (user_id, fig_num, quantity, condition, purchase_price, purchased_at, notes)
    SELECT ?, ?, ?, ?, ?, ?, ?
    FROM minifigs WHERE fig_num = ?
    ON CONFLICT (user_id, fig_num) DO UPDATE SET
      quantity = CASE WHEN ? THEN excluded.quantity ELSE user_minifigs.quantity END,
      condition = CASE WHEN ? THEN excluded.condition ELSE user_minifigs.condition END,
      purchase_price = CASE WHEN ? THEN excluded.purchase_price ELSE user_minifigs.purchase_price END,
      purchased_at = CASE WHEN ? THEN excluded.purchased_at ELSE user_minifigs.purchased_at END,
      notes = CASE WHEN ? THEN excluded.notes ELSE user_minifigs.notes END
    RETURNING quantity, condition, purchase_price, purchased_at, notes
  `).bind(
    userId, figNum,
    body.quantity ?? 1,
    body.condition ?? 'unknown',
    body.purchase_price ?? null,
    body.purchased_at ?? null,
    body.notes ?? null,
    figNum,
    supplied('quantity') ? 1 : 0,
    supplied('condition') ? 1 : 0,
    supplied('purchase_price') ? 1 : 0,
    supplied('purchased_at') ? 1 : 0,
    supplied('notes') ? 1 : 0,
  ).first<{
    quantity: number;
    condition: string;
    purchase_price: number | null;
    purchased_at: string | null;
    notes: string | null;
  }>();
  if (!holding) return c.json({ error: 'Minifig not found' }, 404);
  logEvent(c.env, 'minifig_owned', userId, { figNum });
  return c.json({ ok: true, fig_num: figNum, quantity: holding.quantity, holding });
});

// DELETE /api/minifigs/:fignum
app.delete('/:fignum', requireMember, async (c) => {
  const userId = c.get('userId');
  const figNum = c.req.param('fignum');
  const exists = await c.env.DB.prepare('SELECT 1 FROM minifigs WHERE fig_num=?').bind(figNum).first();
  if (!exists) return c.json({ error: 'Minifig not found' }, 404);
  await c.env.DB.prepare('DELETE FROM user_minifigs WHERE user_id=? AND fig_num=?').bind(userId, figNum).run();
  return new Response(null, { status: 204 });
});

export { app as minifigsRoute };
