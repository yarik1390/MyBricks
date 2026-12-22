import { Hono } from 'hono';
import { requireMember } from '../auth';
import type { Env, Variables } from '../types';
import { SALES_CTE } from '../lib/realized-sales';
import { COPY_CONDITIONS } from '../lib/holding-copies';
import { RETAIL_MARKETS } from '../lib/edge-cache';
import { hasProAccess } from '../lib/early-access';

// Sales & taxes (mounted at /api/sales).
//
// GET    /api/sales?year=YYYY   the year's realized sales: summary for everyone,
//                               the per-sale report (for a tax return or an
//                               accountant) for Pro
// DELETE /api/sales/:id         drop a mistaken ledger entry
// GET    /api/sales/value-check public: how close our displayed value was to
//                               the prices collectors actually sold for
//
// Holding period: a sale more than 365 days after purchase is long-term, as in
// most capital-gains regimes; without a purchase date the term is unknown. We
// report numbers, not tax advice — the screen says so.
const app = new Hono<{ Bindings: Env; Variables: Variables }>();

const LONG_TERM_DAYS = 365;
const DAY_MS = 86_400_000;
const round2 = (n: number) => Math.round(n * 100) / 100;

export interface SaleRow {
  id: number;
  set_num: string;
  name: string | null;
  quantity: number;
  condition: string | null;
  purchased_at: string | null;
  sold_at: string;
  cost_basis: number | null;
  sold_price: number;
  sold_fees: number | null;
  origin: string;
}

/** Pure: per-sale gain/term plus the year's totals. */
export function summarizeSales(rows: SaleRow[]) {
  const sum = { sales: 0, units: 0, proceeds: 0, fees: 0, cost: 0, gain: 0, short_term_gain: 0, long_term_gain: 0, unknown_term_gain: 0, missing_cost: 0 };
  const out = rows.map((r) => {
    const fees = Number(r.sold_fees) || 0;
    const net = Number(r.sold_price) - fees;
    const cost = r.cost_basis == null ? null : Number(r.cost_basis);
    const gain = cost == null ? null : round2(net - cost);
    const held = r.purchased_at ? Math.floor((Date.parse(r.sold_at) - Date.parse(r.purchased_at)) / DAY_MS) : null;
    const term = held == null || !Number.isFinite(held) ? null : held > LONG_TERM_DAYS ? 'long' : 'short';
    sum.sales += 1;
    sum.units += Number(r.quantity) || 1;
    sum.proceeds += Number(r.sold_price);
    sum.fees += fees;
    if (cost == null || gain == null) sum.missing_cost += 1;
    else {
      sum.cost += cost;
      sum.gain += gain;
      if (term === 'long') sum.long_term_gain += gain;
      else if (term === 'short') sum.short_term_gain += gain;
      else sum.unknown_term_gain += gain;
    }
    return { ...r, net_proceeds: round2(net), gain, held_days: held != null && Number.isFinite(held) ? held : null, term };
  });
  for (const k of ['proceeds', 'fees', 'cost', 'gain', 'short_term_gain', 'long_term_gain', 'unknown_term_gain'] as const) sum[k] = round2(sum[k]);
  return { rows: out, summary: sum };
}

/** Pure: accuracy of value_at_sale against the per-unit price actually paid. */
export function valueCheck(pairs: { value: number; price: number }[], minSales = 20) {
  // Never discard a miss based on the forecast being evaluated.
  const errs = pairs
    .filter((p) => Number.isFinite(p.value) && Number.isFinite(p.price) && p.value > 0 && p.price > 0)
    .map((p) => (p.value - p.price) / p.price);
  const n = errs.length;
  if (n < minSales) return { ready: false, sales: n, min_sales: minSales };
  const abs = errs.map(Math.abs).sort((a, b) => a - b);
  const signed = [...errs].sort((a, b) => a - b);
  const median = (xs: number[]) => (xs.length % 2 ? xs[(xs.length - 1) / 2] : (xs[xs.length / 2 - 1] + xs[xs.length / 2]) / 2);
  const pct = (x: number) => Math.round(x * 1000) / 10;
  return {
    ready: true,
    sales: n,
    min_sales: minSales,
    median_abs_error_pct: pct(median(abs)),
    median_bias_pct: pct(median(signed)),
    within_10_pct: pct(abs.filter((e) => e <= 0.1).length / n),
    within_20_pct: pct(abs.filter((e) => e <= 0.2).length / n),
  };
}

// Keep the opt-in check live. Legacy rows may contain a fallback from the
// day of data entry. Only the dated snapshots prove a pre-sale comparison.
app.get('/value-check', async (c) => {
  c.header('Cache-Control', 'no-store');
  const { results } = await c.env.DB.prepare(`
    SELECT r.value_at_sale AS value, r.sold_price * 1.0 / r.quantity AS price, r.user_id
      FROM realized_sales r JOIN user_prefs p ON p.user_id = r.user_id
     WHERE p.contribute_community_comps = 1 AND r.deleted_at IS NULL
       AND r.value_at_sale > 0 AND r.sold_price > 0 AND r.quantity > 0 AND r.condition = 'sealed'
       AND r.value_snapshot_date BETWEEN DATE(r.sold_at, '-14 days') AND DATE(r.sold_at, '-1 day')
       AND r.sold_at BETWEEN DATE('now', '-364 days') AND DATE('now')
     ORDER BY r.sold_at DESC, r.id DESC LIMIT 20000
  `).all<{ value: number; price: number; user_id: string }>();
  return c.json(valueCheck(new Set(results.map(r => r.user_id)).size >= 5 ? results : []));
});

// Public, fixed-window comparison only. No account data or sub-threshold
// counts leave the query. A prolific seller has one vote like everyone else.
app.get('/regional/:setNum', async (c) => {
  c.header('Cache-Control', 'no-store');
  const market = c.req.query('market') || '';
  const condition = c.req.query('condition') || '';
  const setNum = c.req.param('setNum');
  if (!RETAIL_MARKETS.includes(market) || !COPY_CONDITIONS.some(v => v === condition) || setNum.length > 64) {
    return c.json({ error: 'Invalid set, market or condition' }, 400);
  }
  const comparison = await c.env.DB.prepare(`
    WITH sales AS (
      SELECT r.user_id, r.sold_price * 1.0 / r.quantity AS price
        FROM realized_sales r JOIN user_prefs p ON p.user_id = r.user_id
       WHERE r.set_num = ? AND r.condition = ? AND r.sale_market = ?
         AND p.contribute_community_comps = 1 AND r.deleted_at IS NULL
         AND r.quantity > 0 AND r.sold_price > 0
         AND r.sold_at BETWEEN date('now','-364 days') AND date('now')
    ), ranked AS (
      SELECT user_id, price, row_number() OVER (PARTITION BY user_id ORDER BY price) AS pos,
             count(*) OVER (PARTITION BY user_id) AS n FROM sales
    ), sellers AS (
      SELECT user_id, avg(price) AS price, max(n) AS sales FROM ranked
       WHERE pos BETWEEN (n+1)/2 AND (n+2)/2 GROUP BY user_id
    ), ordered AS (
      SELECT price, row_number() OVER (ORDER BY price) AS pos, count(*) OVER () AS n,
             sum(sales) OVER () AS sales FROM sellers
    )
    SELECT round(avg(price), 2) AS median_usd, max(sales) AS sales
      FROM ordered WHERE pos BETWEEN (n+1)/2 AND (n+2)/2 HAVING max(n) >= 5
  `).bind(setNum, condition, market).first<{ median_usd: number; sales: number }>();
  return c.json({ market, condition, window_days: 365, comparison });
});

app.use('/', requireMember);
app.use('/:id', requireMember);

async function isSupporter(env: Env, userId: string): Promise<boolean> {
  const db = env.DB;
  if (hasProAccess(env, false)) return true;
  const pref = await db.prepare('SELECT is_supporter FROM user_prefs WHERE user_id = ?')
    .bind(userId).first<{ is_supporter: number }>().catch(() => null);
  return !!pref?.is_supporter;
}

app.get('/', async (c) => {
  c.header('Cache-Control', 'private, no-store');
  const userId = c.get('userId');
  const yearsRes = await c.env.DB.prepare(
    `WITH ${SALES_CTE} SELECT DISTINCT substr(sold_at, 1, 4) AS y FROM sales ORDER BY y DESC`,
  ).bind(userId, userId).all<{ y: string }>();
  const years = (yearsRes.results || []).map((r) => Number(r.y)).filter((y) => Number.isInteger(y));
  const thisYear = new Date().getUTCFullYear();
  const asked = Number(c.req.query('year'));
  const year = Number.isInteger(asked) && asked > 1990 && asked < 3000 ? asked : (years[0] ?? thisYear);

  const { results } = await c.env.DB.prepare(
    `WITH ${SALES_CTE}
     SELECT x.id, x.set_num, s.name, x.quantity, x.condition, x.purchased_at, x.sold_at,
            x.cost_basis, x.sold_price, x.sold_fees, x.origin
       FROM sales x
       LEFT JOIN lego_sets s ON s.set_num = x.set_num
      WHERE x.sold_at >= ? AND x.sold_at < ?
      ORDER BY x.sold_at ASC, x.id ASC`,
  ).bind(userId, userId, `${year}-01-01`, `${year + 1}-01-01`).all<SaleRow>();
  const { rows, summary } = summarizeSales(results || []);
  const pro = await isSupporter(c.env, userId);
  return c.json({ year, years: years.length ? years : [thisYear], pro, summary, rows: pro ? rows : null });
});

app.delete('/:id', async (c) => {
  const userId = c.get('userId');
  const id = Number(c.req.param('id'));
  if (!Number.isInteger(id) || id === 0) return c.json({ error: 'Invalid id' }, 400);
  if (id < 0) {
    // A legacy sale lives on its sold holding: clear the sale, keep the row deleted.
    const res = await c.env.DB.prepare(
      `UPDATE user_collection SET sold_price = NULL, sold_at = NULL, sold_fees = NULL, last_modified = datetime('now')
        WHERE id = ? AND user_id = ? AND deleted_at IS NOT NULL AND sold_at IS NOT NULL`,
    ).bind(-id, userId).run();
    if (!res.meta.changes) return c.json({ error: 'Not found' }, 404);
    return c.json({ ok: true });
  }
  const db = c.env.DB;
  const [res] = await db.batch([
    db.prepare(`UPDATE realized_sales SET deleted_at = datetime('now') WHERE id = ? AND user_id = ? AND deleted_at IS NULL`).bind(id, userId),
    db.prepare('DELETE FROM sale_receipts WHERE sale_id = ? AND user_id = ?').bind(id, userId),
  ]);
  if (!res.meta.changes) return c.json({ error: 'Not found' }, 404);
  return c.json({ ok: true });
});

export { app as salesRoute };
