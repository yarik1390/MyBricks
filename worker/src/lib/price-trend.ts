import type { Env } from '../types';

export type Trend = 'rising' | 'stable' | 'falling';

const trendCache = new Map<string, { trend: Trend | null; ts: number }>();

// Least-squares slope in USD per week over {x: days, y: value} points.
// Returns null when the series is degenerate (all same day, or empty).
export function weeklySlopeUSD(data: Array<{ x: number; y: number }>): number | null {
  const n = data.length;
  if (n < 2) return null;
  let sumX = 0, sumY = 0, sumXY = 0, sumXX = 0;
  for (const p of data) {
    sumX += p.x;
    sumY += p.y;
    sumXY += p.x * p.y;
    sumXX += p.x * p.x;
  }
  const denominator = n * sumXX - sumX * sumX;
  if (denominator === 0) return null;
  return ((n * sumXY - sumX * sumY) / denominator) * 7;
}

export async function computePriceTrend(setNum: string, env: Env): Promise<{ trend: Trend; slope_pct_per_week: number } | null> {
  const { results } = await env.DB.prepare(`
    SELECT snapshot_date, current_value
    FROM set_value_history
    WHERE set_num = ? AND snapshot_date >= DATE('now', '-90 days')
    ORDER BY snapshot_date ASC
  `).bind(setNum).all<{ snapshot_date: string; current_value: number }>();

  if (!results || results.length < 14) return null;

  const firstTime = new Date(results[0].snapshot_date).getTime();
  const data = results.map(r => {
    const days = (new Date(r.snapshot_date).getTime() - firstTime) / (24 * 3600 * 1000);
    return { x: days, y: r.current_value };
  });

  const n = data.length;
  let sumX = 0, sumY = 0, sumXY = 0, sumXX = 0;
  for (const p of data) {
    sumX += p.x;
    sumY += p.y;
    sumXY += p.x * p.y;
    sumXX += p.x * p.x;
  }

  const denominator = n * sumXX - sumX * sumX;
  if (denominator === 0) return { trend: 'stable', slope_pct_per_week: 0 };

  const slopeDaily = (n * sumXY - sumX * sumY) / denominator;
  const avgY = sumY / n;

  if (avgY === 0) return { trend: 'stable', slope_pct_per_week: 0 };

  const slopePctPerWeek = (slopeDaily * 7 / avgY) * 100;

  let trend: Trend = 'stable';
  if (slopePctPerWeek > 0.5) trend = 'rising';
  else if (slopePctPerWeek < -0.5) trend = 'falling';

  return { trend, slope_pct_per_week: slopePctPerWeek };
}

function medianOf(sortedAsc: number[]): number | null {
  if (!sortedAsc.length) return null;
  const mid = Math.floor(sortedAsc.length / 2);
  return sortedAsc.length % 2 ? sortedAsc[mid] : (sortedAsc[mid - 1] + sortedAsc[mid]) / 2;
}

export interface ValueHistorySummary {
  /** Median of the last 90 days: the blend's anomaly guard. */
  recentMedian: number | null;
  /** Values in those 90 days. */
  points: number;
  /** Length of the steady run the forecast reads, up to the latest value. */
  days: number;
  /** Typical value over the run's first and last two weeks. */
  firstValue: number | null;
  lastValue: number | null;
}

const RECENT_DAYS = 90;
// The forecast needs 180 days, so the window must reach past that. It used to be
// the 90 of the anomaly guard, which meant no set could ever unlock a forecast.
const HISTORY_DAYS = 400;
// A step this large between two snapshots is a re-pricing (a source switched off,
// a new model), not the market. Read across it, 699 of the 1,269 sets with 180
// days of history "grew" past the +25% a year cap (2026-12-26), so the run the
// forecast reads starts after the latest such step.
const REPRICE_STEP = 0.10;
const RUN_EDGE_DAYS = 14;
const DAY = 86_400_000;

export function summarizeValueHistory(
  rows: Array<{ snapshot_date: string; current_value: number }>,
  now = Date.now(),
): ValueHistorySummary {
  const all = rows
    .map((r) => ({ value: Number(r.current_value), t: Date.parse(r.snapshot_date) }))
    .filter((r) => r.value > 0 && Number.isFinite(r.t))
    .sort((a, b) => a.t - b.t);
  // One spare day: snapshot_date is a calendar date, `now` a moment in it.
  const recent = all.filter((r) => r.t >= now - (RECENT_DAYS + 1) * DAY).map((r) => r.value).sort((a, b) => a - b);
  let start = 0;
  for (let i = 1; i < all.length; i++) {
    if (Math.abs(all[i].value / all[i - 1].value - 1) > REPRICE_STEP) start = i;
  }
  const run = all.slice(start);
  const last = run.at(-1);
  const edge = (keep: (t: number) => boolean) =>
    medianOf(run.filter((r) => keep(r.t)).map((r) => r.value).sort((a, b) => a - b));
  return {
    recentMedian: medianOf(recent),
    points: recent.length,
    days: last ? (last.t - run[0].t) / DAY : 0,
    firstValue: last ? edge((t) => t <= run[0].t + RUN_EDGE_DAYS * DAY) : null,
    lastValue: last ? edge((t) => t >= last.t - RUN_EDGE_DAYS * DAY) : null,
  };
}

// Reads `db` directly so blend persistence (which holds a D1Database) can call it.
export async function recentValueMedian(db: D1Database, setNum: string): Promise<ValueHistorySummary> {
  return (await recentValueMedians(db, [setNum])).get(setNum) ?? summarizeValueHistory([]);
}

// Batch form for the valuation cron: one query for many sets, summaries in JS.
export async function recentValueMedians(db: D1Database, setNums: string[]): Promise<Map<string, ValueHistorySummary>> {
  const ids = [...new Set(setNums.filter(Boolean))];
  const out = new Map<string, ValueHistorySummary>();
  if (!ids.length) return out;
  const { results } = await db.prepare(`
    SELECT set_num, snapshot_date, current_value FROM set_value_history
    WHERE set_num IN (${ids.map(() => '?').join(',')}) AND snapshot_date >= DATE('now', ?) AND current_value > 0
  `).bind(...ids, `-${HISTORY_DAYS} days`).all<{ set_num: string; snapshot_date: string; current_value: number }>();
  const bySet = new Map<string, Array<{ snapshot_date: string; current_value: number }>>();
  for (const r of results || []) {
    const rows = bySet.get(r.set_num);
    if (rows) rows.push(r); else bySet.set(r.set_num, [r]);
  }
  for (const [setNum, rows] of bySet) out.set(setNum, summarizeValueHistory(rows));
  return out;
}

export async function getCachedPriceTrend(setNum: string, env: Env): Promise<Trend | null> {
  const now = Date.now();
  const cached = trendCache.get(setNum);
  if (cached && now - cached.ts < 24 * 3600 * 1000) {
    return cached.trend;
  }

  const res = await computePriceTrend(setNum, env).catch(() => null);
  const trend = res ? res.trend : null;
  trendCache.set(setNum, { trend, ts: now });
  return trend;
}
