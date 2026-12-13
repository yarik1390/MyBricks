// Private, read-only replay. Neither the candidate nor a winning result is
// exported to any valuation writer. Keep row-level data inside the Worker.
import { RETAIL_MARKETS } from './edge-cache';

const dayMs = 86400000;
const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const validDay = (s: string) => /^\d{4}-\d{2}-\d{2}$/.test(s) && Number.isFinite(Date.parse(s)) && day(Date.parse(s)) === s;
const positive = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n > 0;
const cap = 3000;
const firstProspectiveDay = '2026-12-14';
const fxUrl = 'https://www.ecb.europa.eu/stats/eurofxref/eurofxref-hist-90d.xml';
type Rates = Map<string, Map<string, number>>;

// ECB daily Cube feed, currency units per EUR. Read a strict subset and
// discard ambiguous, partial or duplicate days. No XML entity expansion.
export function parseReferenceRates(xml: string): Rates {
  const rates: Rates = new Map();
  if (xml.length > 512000 || !/<\/gesmes:Envelope>\s*$/.test(xml) || /<!DOCTYPE|<!ENTITY/.test(xml)) return rates;
  for (const [,date,body] of xml.matchAll(/<Cube\s+time=['"]([\d-]+)['"]\s*>([\s\S]*?)<\/Cube>/g)) {
    if (!validDay(date) || rates.has(date)) return new Map();
    const row = new Map([['EUR', 1]]);
    for (const [,code,amount] of body.matchAll(/<Cube\s+currency=['"]([A-Z]{3})['"]\s+rate=['"]([\d.]+)['"]\s*\/>/g)) {
      if (row.has(code) || !positive(Number(amount))) return new Map();
      row.set(code, Number(amount));
    }
    if (!['USD','GBP','CAD','AUD'].every(code => row.has(code))) return new Map();
    rates.set(date, row);
  }
  return rates;
}

async function referenceRates(): Promise<Rates> {
  try {
    // One fixed URL. Never send a sale date, market, currency or identifier.
    const response = await fetch(fxUrl, { redirect: 'error', signal: AbortSignal.timeout(4500) });
    if (!response.ok || !response.body || Number(response.headers.get('content-length')) > 512000) return new Map();
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let xml = '', bytes = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > 512000) { await reader.cancel(); return new Map(); }
      xml += decoder.decode(value, { stream: true });
    }
    return parseReferenceRates(xml + decoder.decode());
  } catch { return new Map(); }
}

function toUsd(currency: string, sale: string, rates: Rates) {
  if (currency === 'USD') return 1;
  for (let offset = 0; offset <= 7; offset++) {
    const row = rates.get(day(Date.parse(sale) - offset * dayMs));
    if (row) return Number(row.get('USD')) / Number(row.get(currency));
  }
  return NaN;
}

export type ReceiptInput = {
  seller: string; set_num: string; theme: string | null; condition: string; sold_at: string;
  quantity: number; market: string; currency: string; subtotal_cents: number;
  quote: number | null; quoted: string | null; anchor: number | null;
};

type Pair = {
  seller: string; family: string; theme: string; condition: string;
  market: string; band: string; period: string; baseline: number; shadow: number;
};

const minimum = { sales: 20, sellers: 5, families: 5 };
function support(rows: Pair[]) {
  const sellers = new Set(rows.map(r => r.seller)).size;
  const families = new Set(rows.map(r => r.family)).size;
  return rows.length >= minimum.sales && sellers >= minimum.sellers && families >= minimum.families;
}

// Fixed challenger, with no fitting against the sales being scored. Retain the
// baseline when history is missing so difficult cases cannot disappear.
export function shadowQuote(quote: number, anchor: number | null) {
  if (!positive(anchor)) return quote;
  const step = Math.max(-0.1 * quote, Math.min(0.1 * quote, (anchor - quote) / 4));
  return quote + step;
}

function metrics(rows: Pair[], key: 'baseline' | 'shadow') {
  const errors = rows.map(r => r[key]).sort((a,b) => a-b);
  const absolute = errors.map(Math.abs).sort((a,b) => a-b);
  const n = rows.length;
  const median = (s: number[]) => (s[Math.floor((n-1)/2)] + s[Math.floor(n/2)]) / 2;
  const bias = median(errors);
  const direction = errors.filter(x => Math.sign(x) === Math.sign(bias)).length;
  return {
    median: median(absolute), p90: absolute[Math.ceil(n * 0.9) - 1], bias,
    within10: 100 * absolute.filter(x => x <= 10 + 1e-9).length / n,
    flag: Math.abs(bias) >= 10 - 1e-9 && direction * 3 >= 2 * n ? (bias > 0 ? 'high' : 'low') : null,
  };
}

function compare(rows: Pair[]) {
  return { sales: rows.length, baseline: metrics(rows, 'baseline'), shadow: metrics(rows, 'shadow') };
}

function breakdown(rows: Pair[], key: 'period' | 'condition' | 'market' | 'band' | 'theme') {
  const groups = new Map<string, Pair[]>();
  for (const r of rows) {
    if (!groups.has(r[key])) groups.set(r[key], []);
    groups.get(r[key])!.push(r);
  }
  const visible = [...groups].filter(([,items]) => support(items))
    .map(([label, items]) => ({ label, ...compare(items) }))
    .sort((a,b) => a.label.localeCompare(b.label));
  return { visible, suppressed: groups.size - visible.length };
}

type Comparison = ReturnType<typeof compare>;
const improves = ({baseline: a, shadow: b}: Comparison) =>
  a.median - b.median >= 2 - 1e-9 && b.p90 < a.p90 - 1e-9 && b.within10 >= a.within10;
const regression = ({baseline: a, shadow: b}: Comparison) =>
  b.median > a.median + 2 || b.p90 > a.p90 + 2 || b.within10 < a.within10 - 2 || (!!b.flag && b.flag !== a.flag);

function concentrated(rows: Pair[], key: 'seller' | 'family') {
  const counts = new Map<string, number>();
  for (const row of rows) counts.set(row[key], (counts.get(row[key]) || 0) + 1);
  return [...counts.values()].some(n => n * 5 > rows.length);
}

// Use two adjacent 35-day windows of completed UTC sale dates. The earlier
// window is a replication check, never a source of fitted parameters.
export function receiptReport(input: ReceiptInput[], today: string, rates: Rates) {
  const start = day(Date.parse(today) - 70 * dayMs);
  const split = day(Date.parse(today) - 35 * dayMs);
  const end = day(Date.parse(today) - dayMs);
  const excluded = { invalid: 0, quote: 0, fx: 0 };
  const pairs: Pair[] = [];
  let anchored = 0, verified = 0;
  for (const r of input) {
    if (r.sold_at < start || r.sold_at >= today) continue;
    verified++;
    if (!validDay(r.sold_at) || !r.seller || !/^[A-Za-z0-9._-]{1,60}-\d+$/.test(r.set_num) ||
        !['sealed','used_good'].includes(r.condition) || !RETAIL_MARKETS.includes(r.market) ||
        !['EUR','USD','CAD','GBP','AUD'].includes(r.currency) ||
        !Number.isSafeInteger(r.quantity) || r.quantity <= 0 ||
        !Number.isSafeInteger(r.subtotal_cents) || r.subtotal_cents <= 0) {
      excluded.invalid++; continue;
    }
    if (!r.quoted || !validDay(r.quoted) || r.quoted >= r.sold_at ||
        Date.parse(r.sold_at) - Date.parse(r.quoted) > 14 * dayMs || !positive(r.quote)) {
      excluded.quote++; continue;
    }
    const candidate = shadowQuote(r.quote, r.anchor);
    const actual = r.subtotal_cents * toUsd(r.currency, r.sold_at, rates) / 100 / r.quantity;
    if (!positive(actual)) { excluded.fx++; continue; }
    const error = (value: number) => 100 * (value - actual) / actual;
    if (![error(candidate), error(r.quote)].every(Number.isFinite)) { excluded.invalid++; continue; }
    if (positive(r.anchor)) anchored++;
    pairs.push({
      seller: r.seller, family: r.set_num.replace(/-\d+$/, ''), market: r.market,
      theme: r.theme?.trim() || 'Unknown', condition: r.condition === 'sealed' ? 'Sealed' : 'Used complete',
      period: r.sold_at < split ? 'Earlier' : 'Recent',
      band: r.quote < 50 ? 'Under $50' : r.quote < 150 ? '$50–149.99' : r.quote < 500 ? '$150–499.99' : '$500+',
      baseline: error(r.quote), shadow: error(candidate),
    });
  }
  const overall = support(pairs) ? compare(pairs) : null;
  const groups = { period: breakdown(pairs, 'period'), condition: breakdown(pairs, 'condition'),
    market: breakdown(pairs, 'market'), theme: breakdown(pairs, 'theme'), band: breakdown(pairs, 'band') };
  const blockers: string[] = [];
  if (!overall || pairs.length < 200) blockers.push('sample');
  if (start < firstProspectiveDay) blockers.push('prospective');
  if (excluded.fx) blockers.push('fx');
  if (!verified || pairs.length < 0.8 * verified || !pairs.length || anchored < 0.5 * pairs.length) blockers.push('coverage');
  if (groups.condition.visible.length < 2 || groups.market.suppressed) blockers.push('breadth');
  if (concentrated(pairs, 'seller') || concentrated(pairs, 'family')) blockers.push('concentration');
  if (groups.period.visible.length < 2 || groups.period.visible.some(g => g.sales < 50 || !improves(g))) blockers.push('repeat');
  if (overall && !improves(overall)) blockers.push('gain');
  if (Object.values(groups).some(group => group.visible.some(regression))) blockers.push('regression');
  return {
    version: 'damped-v1', start, split, end, verified, matched: pairs.length, anchored, excluded,
    overall, groups, minimum, blockers, decision: blockers.length ? 'hold' : 'independent_review',
    promotion_allowed: false,
  };
}

export async function runReceiptCalibration(db: D1Database) {
  const today = day(Date.now());
  const start = day(Date.parse(today) - 70 * dayMs);
  // One bounded D1 read. Recheck the ledger's saved baseline against the
  // exact variant, grade, date and value. Never substitute today's valuation.
  const { results } = await db.prepare(`
    SELECT s.user_id AS seller,s.set_num,s.condition,s.quantity,s.sold_at,r.market,r.currency,r.subtotal_cents,
           l.theme,h.fair_value AS quote,h.snapshot_date AS quoted,
           (SELECT p.fair_value FROM set_valuation_history_v2 p
             WHERE p.set_num=h.set_num AND p.condition=h.condition AND p.model_version=h.model_version
               AND p.snapshot_date BETWEEN date(h.snapshot_date,'-28 days') AND date(h.snapshot_date,'-7 days')
               AND p.fair_value > 0 ORDER BY p.snapshot_date DESC LIMIT 1) AS anchor
      FROM sale_receipts r JOIN realized_sales s ON s.id=r.sale_id AND s.user_id=r.user_id
      LEFT JOIN lego_sets l ON l.set_num=s.set_num
      LEFT JOIN set_valuation_history_v2 h ON h.set_num=s.set_num AND h.model_version='v3'
        AND h.condition=CASE s.condition WHEN 'sealed' THEN 'new_sealed' WHEN 'used_good' THEN 'used_complete' END
        AND h.snapshot_date=s.value_snapshot_date AND h.fair_value=s.value_at_sale
     WHERE r.status='verified' AND r.consent_version='receipt-v1' AND r.reviewed_at IS NOT NULL
       AND r.reviewed_at<=datetime('now') AND r.expires_at>datetime('now') AND r.image IS NULL
       AND s.deleted_at IS NULL AND s.source IN ('holding','copy') AND s.sold_price>0
       AND (s.sale_market IS NULL OR s.sale_market=r.market)
       AND (r.currency!='USD' OR round(s.sold_price*100)=r.subtotal_cents)
       AND s.sold_at>=? AND s.sold_at<? LIMIT ?
  `).bind(start,today,cap + 1).all<ReceiptInput>();
  if (results.length > cap) return { decision: 'hold', promotion_allowed: false, overflow: true, cap };
  const rates = results.some(r => r.currency !== 'USD' && positive(r.quote)) ? await referenceRates() : new Map();
  return receiptReport(results, today, rates);
}
