/**
 * Weekly price-accuracy report.
 *
 * Question it answers: "when we showed a value a month ago, how close was it to
 * what the set actually sold for afterwards, and for which kinds of sets are we
 * off?" It runs every Sunday, stores one JSON report per week (kept a year) and
 * flags problems early: a kind of set we consistently over/under-price, or a
 * week where the overall miss got clearly worse than the week before.
 *
 * Method (time-forward, never today's value against today's evidence):
 *   - "our value" = the fair value we stored for that set+condition on the
 *     snapshot ~30 days ago (set_valuation_history_v2; legacy set_value_history
 *     for sealed when v2 has no row), so nothing that arrived later leaks in;
 *   - "sold" = every verified/manual USD SOLD signal observed AFTER that
 *     snapshot day (PriceCharting, eBay sold, BrickLink sold, community comps).
 *     Asking prices, Brick Owl averages (stored as 'modeled') and estimates
 *     never count as sales;
 *   - one pair per set+condition (the sold signal with the most sales behind
 *     it); the by-source split keeps every source's own pair.
 *   - collector sales: realized_sales (sealed, last 365 days), value we showed
 *     on the sale day vs what the collector actually got.
 *
 * Limits, stated in the report too: sold signals are rolling aggregates whose
 * window can overlap the month before the snapshot, and the snapshot value was
 * partly built from the same sources, so this is agreement over time, not an
 * independent holdout. It is still the right alarm: a kind of set whose value
 * a month ago keeps missing later sales the same way is mispriced.
 *
 * Cost: one pass over pricing_signals (sold rows only) with PK seeks into the
 * two history tables, one realized_sales read and two small app writes. Weekly.
 */
import type { Env } from '../types';

export type AccuracyPair = {
  set_num: string;
  name: string | null;
  condition: string;
  source: string;
  predicted: number;
  observed: number;
  low: number | null;
  high: number | null;
  confidence: string | null;
  sample_count: number | null;
  year: number | null;
  theme: string | null;
  retired: number | null;
};

export type AccuracyMetrics = {
  n: number;
  /** Typical miss: median |our/sold - 1| in percent (log-symmetric). Null under MIN_N. */
  typical_miss_pct: number | null;
  /** Median signed miss in percent: positive = we price too HIGH. Null under MIN_N. */
  bias_pct: number | null;
  /** Share of pairs where our value was within -20%/+25% of the sale. */
  within_band_pct: number | null;
  /** Share of pairs (with a stored range) where the sale fell inside our low-high range. */
  in_range_pct: number | null;
  n_with_range: number;
};

export type AccuracySegment = AccuracyMetrics & { key: string; label: string };

export type AccuracyFlag = {
  kind: 'segment_bias' | 'worse_than_last_week' | 'band_drop' | 'collector_sales';
  segment: string;
  detail: string;
};

export type AccuracyReport = {
  report_date: string;
  as_of: string;
  snapshot_on_or_before: string;
  method: string;
  limitations: string[];
  overall: AccuracyMetrics;
  previous: { report_date: string; overall: AccuracyMetrics } | null;
  segments: Record<string, AccuracySegment[]>;
  flags: AccuracyFlag[];
  biggest_misses: Array<{
    set_num: string; name: string | null; condition: string; source: string;
    our_value: number; sold: number; miss_pct: number; sales: number | null;
  }>;
  collector_sales: AccuracyMetrics;
  counts: { sold_signals: number; pairs: number; no_snapshot: number; sets: number };
};

export const MIN_N = 10;
/** A segment needs this many pairs before a bias in it raises a flag. */
export const FLAG_MIN_N = 30;
/** |median bias| at or above this (percent) flags a segment as consistently off. */
export const FLAG_BIAS_PCT = 20;
/** Overall typical miss rising this many points week-over-week flags the run. */
export const FLAG_WORSE_POINTS = 5;
/** A segment's within-band share dropping this many points flags it. */
export const FLAG_BAND_DROP_POINTS = 10;
const LOOKBACK_DAYS = 30;
const KEEP_WEEKS = 53;

const positive = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x) && x > 0;
const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  return (s[Math.floor((s.length - 1) / 2)] + s[Math.floor(s.length / 2)]) / 2;
};
const round1 = (x: number) => Math.round(x * 10) / 10;
const toPct = (logErr: number) => round1((Math.exp(logErr) - 1) * 100);

export function accuracyMetrics(pairs: Array<Pick<AccuracyPair, 'predicted' | 'observed' | 'low' | 'high'>>): AccuracyMetrics {
  const valid = pairs.filter(p => positive(p.predicted) && positive(p.observed));
  const n = valid.length;
  const ranged = valid.filter(p => positive(p.low) && positive(p.high) && p.low! <= p.high!);
  if (n < MIN_N) {
    return { n, typical_miss_pct: null, bias_pct: null, within_band_pct: null, in_range_pct: null, n_with_range: ranged.length };
  }
  const logs = valid.map(p => Math.log(p.predicted / p.observed));
  const absMed = median(logs.map(Math.abs));
  const signedMed = median(logs);
  const within = valid.filter(p => p.predicted >= p.observed * 0.8 && p.predicted <= p.observed * 1.25).length;
  const inRange = ranged.filter(p => p.observed >= p.low! && p.observed <= p.high!).length;
  return {
    n,
    typical_miss_pct: toPct(absMed),
    // Signed: keep the sign of the log; -0.223 (we are 20% low) reads -20.0.
    bias_pct: toPct(signedMed),
    within_band_pct: round1((within / n) * 100),
    in_range_pct: ranged.length >= MIN_N ? round1((inRange / ranged.length) * 100) : null,
    n_with_range: ranged.length,
  };
}

export function priceBand(value: number): string {
  if (value < 25) return 'Under $25';
  if (value < 50) return '$25-50';
  if (value < 100) return '$50-100';
  if (value < 250) return '$100-250';
  if (value < 500) return '$250-500';
  return '$500+';
}

export function ageBand(year: number | null, now: Date): string {
  if (!year || !Number.isFinite(year)) return 'Unknown year';
  const age = now.getUTCFullYear() - year;
  if (age <= 0) return 'This year';
  if (age <= 2) return '1-2 years old';
  if (age <= 5) return '3-5 years old';
  if (age <= 10) return '6-10 years old';
  return 'Over 10 years old';
}

const CONDITION_LABEL: Record<string, string> = {
  new_sealed: 'Sealed', used_complete: 'Used, complete', loose: 'Loose / no box',
};
const SOURCE_LABEL: Record<string, string> = {
  pricecharting: 'PriceCharting', ebay_sold_new: 'eBay sold (new)', ebay_sold_used: 'eBay sold (used)',
  bricklink_new: 'BrickLink sold (new)', bricklink_used: 'BrickLink sold (used)', community_comps: 'Collector community',
};

type Dim = { key: string; title: string; of: (p: AccuracyPair) => string; label?: (k: string) => string; top?: number };

export function segmentDims(now: Date): Dim[] {
  return [
    { key: 'condition', title: 'Condition', of: p => p.condition, label: k => CONDITION_LABEL[k] ?? k },
    { key: 'price_band', title: 'Our value', of: p => priceBand(p.predicted) },
    { key: 'age', title: 'Set age', of: p => ageBand(p.year, now) },
    { key: 'status', title: 'Status', of: p => (p.retired ? 'Retired' : 'Still sold by LEGO') },
    { key: 'confidence', title: 'Our confidence then', of: p => p.confidence ?? 'unknown' },
    { key: 'source', title: 'Sale source', of: p => p.source, label: k => SOURCE_LABEL[k] ?? k },
    { key: 'theme', title: 'Theme', of: p => p.theme?.trim() || 'Unknown theme', top: 25 },
  ];
}

/** Segment a pair list on every dimension. Theme keeps the busiest `top` themes. */
export function segmentPairs(pairs: AccuracyPair[], now: Date, sourcePairs: AccuracyPair[] = pairs): Record<string, AccuracySegment[]> {
  const out: Record<string, AccuracySegment[]> = {};
  for (const dim of segmentDims(now)) {
    const list = dim.key === 'source' ? sourcePairs : pairs;
    const groups = new Map<string, AccuracyPair[]>();
    for (const p of list) {
      const k = dim.of(p);
      const g = groups.get(k);
      if (g) g.push(p); else groups.set(k, [p]);
    }
    let segs = [...groups.entries()].map(([k, ps]) => ({ key: k, label: dim.label ? dim.label(k) : k, ...accuracyMetrics(ps) }));
    segs.sort((a, b) => b.n - a.n);
    if (dim.top) segs = segs.filter(s => s.n >= MIN_N).slice(0, dim.top);
    out[dim.key] = segs;
  }
  return out;
}

export function accuracyFlags(
  report: Pick<AccuracyReport, 'overall' | 'segments' | 'collector_sales'>,
  previous: Pick<AccuracyReport, 'overall' | 'segments'> | null,
  dimTitles: Record<string, string> = {},
): AccuracyFlag[] {
  const flags: AccuracyFlag[] = [];
  for (const [dim, segs] of Object.entries(report.segments)) {
    for (const s of segs) {
      const name = `${dimTitles[dim] ?? dim}: ${s.label}`;
      if (s.n >= FLAG_MIN_N && s.bias_pct != null && Math.abs(s.bias_pct) >= FLAG_BIAS_PCT) {
        flags.push({
          kind: 'segment_bias', segment: name,
          detail: `we price ${Math.abs(s.bias_pct)}% too ${s.bias_pct > 0 ? 'high' : 'low'} (typical miss ${s.typical_miss_pct}%, ${s.n} sets)`,
        });
      }
      const before = previous?.segments?.[dim]?.find(x => x.key === s.key);
      if (before && before.n >= FLAG_MIN_N && s.n >= FLAG_MIN_N && before.within_band_pct != null && s.within_band_pct != null
        && before.within_band_pct - s.within_band_pct >= FLAG_BAND_DROP_POINTS) {
        flags.push({
          kind: 'band_drop', segment: name,
          detail: `close to the sale price dropped from ${before.within_band_pct}% to ${s.within_band_pct}% of sets in a week`,
        });
      }
    }
  }
  const now = report.overall.typical_miss_pct, was = previous?.overall?.typical_miss_pct;
  if (now != null && was != null && now - was >= FLAG_WORSE_POINTS) {
    flags.push({ kind: 'worse_than_last_week', segment: 'All sets', detail: `typical miss rose from ${was}% to ${now}% in a week` });
  }
  const cs = report.collector_sales;
  if (cs.n >= FLAG_MIN_N && cs.bias_pct != null && Math.abs(cs.bias_pct) >= FLAG_BIAS_PCT) {
    flags.push({
      kind: 'collector_sales', segment: 'Collector sales',
      detail: `collectors sold ${Math.abs(cs.bias_pct)}% ${cs.bias_pct > 0 ? 'below' : 'above'} the value we showed (${cs.n} sales)`,
    });
  }
  return flags;
}

type PairRow = {
  set_num: string; condition: string; source: string; value: number; sample_count: number | null;
  name: string | null; year: number | null; theme: string | null; retired: number | null;
  hist: string | null; legacy: number | null;
};

const isoDay = (d: Date) => d.toISOString().slice(0, 10);

export async function buildAccuracyReport(db: D1Database, options: { asOf?: Date } = {}): Promise<AccuracyReport> {
  const asOf = options.asOf ?? new Date();
  const day = 86_400_000;
  const origin = isoDay(new Date(asOf.getTime() - LOOKBACK_DAYS * day));
  const originFloor = isoDay(new Date(asOf.getTime() - (LOOKBACK_DAYS + 7) * day));
  const afterOrigin = isoDay(new Date(Date.parse(origin + 'T00:00:00Z') + day));
  const nowStamp = asOf.toISOString().replace('T', ' ').slice(0, 19);

  // Sold evidence observed after the snapshot day; the snapshot is the latest
  // v2 row on/before `origin` (within a week), legacy history for sealed.
  // source_observed_at is either 'YYYY-MM-DD HH:MM:SS' or ISO; both compare
  // correctly against a bare 'YYYY-MM-DD' lower bound.
  const { results } = await db.prepare(`
    SELECT ps.set_num, ps.condition, ps.source, ps.value, ps.sample_count,
           ls.name, ls.year, COALESCE(NULLIF(ls.theme_group, ''), ls.theme) AS theme, ls.retired,
           (SELECT json_object('v', h.fair_value, 'lo', h.low, 'hi', h.high, 'c', h.confidence)
              FROM set_valuation_history_v2 h
             WHERE h.set_num = ps.set_num AND h.condition = ps.condition
               AND h.snapshot_date BETWEEN ?1 AND ?2
             ORDER BY h.snapshot_date DESC LIMIT 1) AS hist,
           CASE WHEN ps.condition = 'new_sealed' THEN
             (SELECT l.current_value FROM set_value_history l
               WHERE l.set_num = ps.set_num AND l.snapshot_date BETWEEN ?1 AND ?2
               ORDER BY l.snapshot_date DESC LIMIT 1) END AS legacy
      FROM pricing_signals ps
      JOIN lego_sets ls ON ls.set_num = ps.set_num
     WHERE ps.signal_type = 'sold' AND ps.currency = 'USD'
       AND ps.match_status IN ('verified', 'manual') AND ps.value > 0
       AND ps.source_observed_at >= ?3 AND ps.source_observed_at <= ?4`)
    .bind(originFloor, origin, afterOrigin, nowStamp).all<PairRow>();

  const sourcePairs: AccuracyPair[] = [];
  let noSnapshot = 0;
  for (const r of results ?? []) {
    let predicted: number | null = null, low: number | null = null, high: number | null = null, confidence: string | null = null;
    if (r.hist) {
      const h = JSON.parse(r.hist) as { v: number | null; lo: number | null; hi: number | null; c: string | null };
      if (positive(h.v)) { predicted = h.v; low = h.lo; high = h.hi; confidence = h.c; }
    }
    if (predicted == null && positive(r.legacy)) predicted = r.legacy;
    if (predicted == null) { noSnapshot++; continue; }
    sourcePairs.push({
      set_num: r.set_num, name: r.name, condition: r.condition, source: r.source,
      predicted, observed: r.value, low, high, confidence, sample_count: r.sample_count,
      year: r.year, theme: r.theme, retired: r.retired,
    });
  }

  // One pair per set+condition: the sold signal with the most sales behind it.
  const best = new Map<string, AccuracyPair>();
  for (const p of sourcePairs) {
    const k = `${p.set_num}|${p.condition}`;
    const cur = best.get(k);
    if (!cur || (p.sample_count ?? 0) > (cur.sample_count ?? 0)
      || ((p.sample_count ?? 0) === (cur.sample_count ?? 0) && p.source < cur.source)) best.set(k, p);
  }
  const pairs = [...best.values()];

  const sales = await db.prepare(`
    SELECT value_at_sale AS predicted, sold_price * 1.0 / MAX(1, quantity) AS observed
      FROM realized_sales
     WHERE deleted_at IS NULL AND value_at_sale > 0 AND sold_price > 0
       AND COALESCE(condition, 'sealed') IN ('sealed', 'new')
       AND sold_at >= DATE(?1, '-365 days')
     LIMIT 20000`).bind(isoDay(asOf)).all<{ predicted: number; observed: number }>().catch(() => ({ results: [] as Array<{ predicted: number; observed: number }> }));
  const collector = accuracyMetrics((sales.results ?? []).map(s => ({ ...s, low: null, high: null })));

  const previous = await latestAccuracyReport(db, isoDay(asOf));
  const dims = segmentDims(asOf);
  const segments = segmentPairs(pairs, asOf, sourcePairs);
  const overall = accuracyMetrics(pairs);
  const flags = accuracyFlags({ overall, segments, collector_sales: collector }, previous,
    Object.fromEntries(dims.map(d => [d.key, d.title])));

  // Biggest misses where the sale figure rests on more than one or two sales.
  const biggest = pairs
    .filter(p => (p.sample_count ?? 0) >= 3)
    .map(p => ({ p, err: Math.abs(Math.log(p.predicted / p.observed)) }))
    .sort((a, b) => b.err - a.err)
    .slice(0, 20)
    .map(({ p }) => ({
      set_num: p.set_num, name: p.name, condition: p.condition, source: p.source,
      our_value: Math.round(p.predicted * 100) / 100, sold: Math.round(p.observed * 100) / 100,
      miss_pct: round1((p.predicted / p.observed - 1) * 100), sales: p.sample_count,
    }));

  return {
    report_date: isoDay(asOf),
    as_of: asOf.toISOString(),
    snapshot_on_or_before: origin,
    method: `Our stored value about ${LOOKBACK_DAYS} days ago vs sold prices recorded after that day.`,
    limitations: [
      'Sold figures are rolling averages from the sources; their sales window can overlap the month before our snapshot.',
      'Our snapshot was partly built from the same sources, so this measures agreement over time, not a fully independent test.',
      'Only sets with sold data can be checked; sets valued from the model alone are not covered until a sale appears.',
    ],
    overall,
    previous: previous ? { report_date: previous.report_date, overall: previous.overall } : null,
    segments,
    flags,
    biggest_misses: biggest,
    collector_sales: collector,
    counts: {
      sold_signals: (results ?? []).length, pairs: pairs.length, no_snapshot: noSnapshot,
      sets: new Set(pairs.map(p => p.set_num)).size,
    },
  };
}

export async function latestAccuracyReport(db: D1Database, beforeDate?: string): Promise<AccuracyReport | null> {
  const row = await db.prepare(
    `SELECT report_json FROM price_accuracy_reports
      WHERE (?1 IS NULL OR report_date < ?1) ORDER BY report_date DESC LIMIT 1`,
  ).bind(beforeDate ?? null).first<{ report_json: string }>().catch(() => null);
  if (!row?.report_json) return null;
  try { return JSON.parse(row.report_json) as AccuracyReport; } catch { return null; }
}

export async function accuracyHistory(db: D1Database, weeks = 12) {
  const { results } = await db.prepare(
    `SELECT report_date, overall_n, typical_miss_pct, bias_pct, within_band_pct, flag_count
       FROM price_accuracy_reports ORDER BY report_date DESC LIMIT ?1`,
  ).bind(Math.max(1, Math.min(KEEP_WEEKS, weeks))).all().catch(() => ({ results: [] }));
  return (results ?? []).reverse();
}

async function postAccuracyAlert(env: Env, report: AccuracyReport): Promise<boolean> {
  const url = env.DISCORD_OPS_WEBHOOK?.trim();
  if (!url || !report.flags.length) return false;
  const lines = report.flags.slice(0, 12).map(f => `• **${f.segment}**: ${f.detail}`);
  if (report.flags.length > lines.length) lines.push(`…and ${report.flags.length - lines.length} more in Admin > Pricing`);
  const o = report.overall;
  const head = `📏 **Brickvault price accuracy** (${report.report_date}): typical miss ${o.typical_miss_pct ?? '-'}%, `
    + `${o.within_band_pct ?? '-'}% close to the sale, ${o.n} sets`;
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: `${head}\n${lines.join('\n')}`.slice(0, 1900) }),
      signal: AbortSignal.timeout(8000),
    });
    return res.ok;
  } catch {
    return false;
  }
}

/** Cron entry: build, store (one row per day, a year kept), alert on flags. */
export async function runPriceAccuracy(env: Env, options: { asOf?: Date; notify?: boolean } = {}) {
  const report = await buildAccuracyReport(env.DB, options);
  const o = report.overall;
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO price_accuracy_reports (report_date, overall_n, typical_miss_pct, bias_pct, within_band_pct, flag_count, report_json, created_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, datetime('now'))
       ON CONFLICT(report_date) DO UPDATE SET overall_n = excluded.overall_n, typical_miss_pct = excluded.typical_miss_pct,
         bias_pct = excluded.bias_pct, within_band_pct = excluded.within_band_pct, flag_count = excluded.flag_count,
         report_json = excluded.report_json, created_at = excluded.created_at`,
    ).bind(report.report_date, o.n, o.typical_miss_pct, o.bias_pct, o.within_band_pct, report.flags.length, JSON.stringify(report)),
    env.DB.prepare(`DELETE FROM price_accuracy_reports WHERE report_date < DATE(?1, '-${KEEP_WEEKS * 7} days')`).bind(report.report_date),
  ]);
  const notified = options.notify === false ? false : await postAccuracyAlert(env, report);
  return {
    report_date: report.report_date, sets: report.counts.sets, pairs: report.counts.pairs,
    typical_miss_pct: o.typical_miss_pct, bias_pct: o.bias_pct, within_band_pct: o.within_band_pct,
    flags: report.flags.length, notified,
  };
}
