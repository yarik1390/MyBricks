import type { ValuationBasis } from './valuation-v3';

type Grade = 'new_sealed' | 'used_complete';
export type ReviewInput = {
  condition: Grade;
  fair_value: number;
  completeness: string;
  basis_json: string;
  as_of: string | null;
  previous?: number | null;
  previous_date?: string | null;
  sealed?: number | null;
  annual?: number | null;
  sales?: number | null;
  regional?: number;
  // Dates from matched signals or legacy provider columns, never today's scan time.
  pc_value?: number | null;
  dates?: Record<string, string | null>;
};

function days(date: string | null | undefined, now: number) {
  const ms = Date.parse(date || '');
  return Number.isFinite(ms) && ms <= now ? Math.floor((now - ms) / 86400000) : null;
}

function readBasis(json: string): ValuationBasis[] {
  try {
    const data = JSON.parse(json);
    return Array.isArray(data) ? data.filter(b => b && typeof b.provider_family === 'string' &&
      b.provider_family && Array.isArray(b.sources) && b.sources.length &&
      b.sources.every((s: unknown) => typeof s === 'string' && !/^(brickowl|brickpicker|stockx|bo_)/i.test(s)) &&
      Number.isFinite(b.value) && b.value > 0) : [];
  } catch { return []; }
}

// Read-only triage. The points measure support, never the probability of a sale.
export function reviewQuote(q: ReviewInput, now: number) {
  const isNew = q.condition === 'new_sealed';
  const grade = isNew ? 'sealed' : 'complete';
  const age = days(q.as_of, now);
  const families = new Map<string, { family: string; verified: boolean; exact: boolean; fresh: boolean; value: number }>();
  for (const b of readBasis(q.basis_json)) {
    if (b.signal_type !== 'sold') continue;
    const family = b.sources.some(s => /^(ebay|pricecharting)/i.test(s)) ? 'ebay_market' : b.provider_family;
    const verified = b.identity_verified === true;
    const exact = b.completeness === grade && q.completeness === grade;
    // A guide can share the family with a stale, outvoted eBay observation.
    // Attribute the winning value when the verified guide still matches it.
    const guide = b.sources.includes('pricecharting') && q.pc_value === b.value;
    const winners = guide ? ['pricecharting'] : b.sources;
    const fresh = b.fresh === true && age != null && age <= 30 && winners.every(s => {
      const d = days(q.dates ? q.dates[s] : q.as_of, now);
      return d != null && d <= 30;
    });
    const old = families.get(family);
    if (!old) families.set(family, { family, verified, exact, fresh, value: b.value });
    else {
      old.verified &&= verified;
      old.exact &&= exact;
      old.fresh &&= fresh;
      if (old.value !== b.value) old.verified = false;
    }
  }
  const sources = [...families.values()];
  const matched = sources.filter(f => f.verified && f.exact);
  const current = matched.filter(f => f.fresh);
  const prices = current.map(f => f.value);
  const spread = prices.length >= 2 ? Math.max(...prices) / Math.min(...prices) : null;
  const regional = isNew && q.regional === 1;
  const sales = isNew && q.sales && q.sales >= 5 ? q.sales : 0;
  const annual = q.annual && q.annual > 0 && (!q.dates || (days(q.dates.pricecharting, now) ?? 31) <= 30) && current.some(f => f.family === 'ebay_market') ? q.annual : 0;
  // Only consented, exact-grade sales count at full weight. A set-wide guide
  // volume is a weaker proxy and never added to those observations.
  const factors = {
    volume: sales ? (sales >= 100 ? 25 : sales >= 20 ? 18 : 8) : annual >= 100 ? 12 : annual >= 20 ? 8 : annual ? 3 : 0,
    freshness: current.length && current.length === matched.length ? 20 : current.length ? 10 : 0,
    agreement: spread == null ? 0 : spread <= 1.15 ? 20 : spread < 1.5 ? 10 : 0,
    identity: sources.length && sources.every(f => f.verified) ? 15 : 0,
    condition: matched.length ? 10 : 0,
    region: regional ? 10 : 0,
  };
  const flags: string[] = [];
  if (q.previous && q.previous > 0 && Math.max(q.previous / q.fair_value, q.fair_value / q.previous) >= 2)
    flags.push(q.fair_value > q.previous ? 'jump' : 'drop');
  if (!isNew && q.sealed && q.sealed > 0 && q.fair_value > q.sealed) flags.push('inversion');
  if (q.fair_value >= 500 && (sales || annual) < 20) flags.push('thin');
  if (spread != null && spread >= 1.5) flags.push('disagreement');
  const stale = age == null || age > 30 || sources.some(f => !f.fresh);
  const points = Object.values(factors).reduce((a, b) => a + b, 0);
  const cap = !current.length ? 39 : flags.length || stale || !factors.identity ? 49 : current.length < 2 ? 69 : 100;
  const score = Math.min(points, cap);
  return {
    score, factors, age, stale, flags, sources, spread,
    volume: sales || annual || null, proxy: !sales && !!annual,
    previous: q.previous ?? null, previous_date: q.previous_date ?? null,
    sealed: !isNew ? q.sealed ?? null : null,
  };
}

type RecordRow = ReviewInput & {
  set_num: string; name: string; pc: string | null; bl: string | null;
  ebay: string | null; community: string | null;
};

// Bound every read by the catalog primary key. Include sets with neither
// condition priced in the coverage denominator. History is sparse by design.
export async function reliabilityPage(db: D1Database, after: string, market: string, limit = 400) {
  const keys = await db.prepare(`SELECT set_num FROM lego_sets WHERE set_num > ? ORDER BY set_num LIMIT ?`)
    .bind(after, limit + 1).all<{ set_num: string }>();
  const end = keys.results[Math.min(limit, keys.results.length) - 1]?.set_num;
  if (!end) return { sets: 0, next: null, quotes: [] };
  const { results } = await db.prepare(`
    WITH support AS (
      SELECT r.set_num, count(*) AS sales,
             count(DISTINCT CASE WHEN r.sale_market = ? THEN r.user_id END) >= 5 AS regional
        FROM realized_sales r JOIN user_prefs p ON p.user_id = r.user_id
       WHERE r.set_num > ? AND r.set_num <= ? AND r.condition = 'sealed'
         AND r.deleted_at IS NULL AND p.contribute_community_comps = 1
         AND r.quantity > 0 AND r.sold_price > 0
         AND r.sold_at BETWEEN date('now','-364 days') AND date('now')
       GROUP BY r.set_num HAVING count(DISTINCT r.user_id) >= 5
    )
    SELECT s.set_num, s.name, v.condition, v.fair_value, v.completeness, v.as_of, v.basis_json,
           h.fair_value AS previous, h.snapshot_date AS previous_date, n.fair_value AS sealed,
           a.sales, a.regional, pc.sales_volume AS annual, pc.checked_at AS pc, pc.value AS pc_value,
           s.bl_cached_at AS bl, cm.checked_at AS community,
           CASE WHEN v.condition='new_sealed' THEN coalesce(s.ebay_new_last_sold,s.ebay_new_cached_at)
                ELSE coalesce(s.ebay_used_last_sold,s.ebay_used_cached_at) END AS ebay
      FROM lego_sets s JOIN set_valuation_state v ON v.set_num=s.set_num
      LEFT JOIN set_valuation_state n ON n.set_num=s.set_num AND n.condition='new_sealed' AND n.model_version IN ('v3','v3-shadow')
      LEFT JOIN support a ON a.set_num=s.set_num
      LEFT JOIN pricing_signals pc ON pc.set_num=s.set_num AND pc.condition=v.condition
        AND pc.source='pricecharting' AND pc.match_status IN ('verified','manual')
      LEFT JOIN pricing_signals cm ON cm.set_num=s.set_num AND cm.condition=v.condition
        AND cm.source='community_comps' AND cm.match_status IN ('verified','manual')
      LEFT JOIN set_valuation_history_v2 h ON h.set_num=v.set_num AND h.condition=v.condition
        AND h.snapshot_date=(
          SELECT snapshot_date FROM set_valuation_history_v2 t
           WHERE t.set_num=v.set_num AND t.condition=v.condition AND t.model_version='v3'
             AND t.snapshot_date BETWEEN date('now','-30 days') AND date('now','-1 day') AND t.fair_value>0
           ORDER BY snapshot_date DESC LIMIT 1)
     WHERE s.set_num > ? AND s.set_num <= ? AND v.condition IN ('new_sealed','used_complete')
       AND v.model_version IN ('v3','v3-shadow') AND v.fair_value > 0
     ORDER BY s.set_num, v.condition
  `).bind(market, after, end, after, end).all<RecordRow>();
  const now = Date.now();
  const quotes = results.map(row => ({
    set_num: row.set_num, name: row.name, condition: row.condition, price: row.fair_value,
    ...reviewQuote({ ...row, dates: {
      pricecharting: row.pc, bricklink_new: row.bl, bricklink_used: row.bl,
      ebay_sold_new: row.ebay, ebay_sold_used: row.ebay, community_comps: row.community,
    } }, now),
  }));
  return { sets: Math.min(limit, keys.results.length), next: keys.results.length > limit ? end : null, quotes };
}
