import type { Env } from '../types';
import { pricingWritesAllowed, recordPricingWrites } from '../lib/pricing-budget';

// First-party community comps — the one price source nobody can scrape away.
//
// Collectors already record what they PAID (user_collection.purchase_price)
// and, since the sold-logging release, what they SOLD for (sold_price). This
// nightly job aggregates those real transactions into per-set, per-condition
// medians in community_comps, and mirrors each published aggregate into
// pricing_signals as the verified 'community' sold family — the blend picks it
// up automatically the moment enough collectors have priced a set.
// Privacy and integrity rules:
//   - Consent: only users who turned on user_prefs.contribute_community_comps.
//   - k-anonymity: a row is published only when >= 5 DISTINCT users contributed.
//   - Only aggregates are stored — never per-user prices.
//   - 3x outlier trim vs the set's blended/current value (typo & lot protection);
//     when the set has no reference value the raw spread stands (median is
//     robust and the k-gate already requires 5 independent people).
//   - 365-day window so old retail prices age out of a retiring set's comps.

const WINDOW_DAYS = 365;
const MIN_CONTRIBUTORS = 5;

const median = (sorted: number[]): number => {
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
};
const percentile = (sorted: number[], p: number): number =>
  sorted[Math.min(sorted.length - 1, Math.max(0, Math.round((sorted.length - 1) * p)))];
const round2 = (n: number): number => Math.round(n * 100) / 100;

export async function runCommunityComps(env: Env) {
  if (!(await pricingWritesAllowed(env.DB))) {
    return { published: 0, candidates: 0, skipped: 'pricing write budget exhausted' };
  }

  // Include earlier sales after re-adding a set, and individually sold copies.
  // Even a deleted ledger row shadows its legacy copy. Open boxes and parts
  // have no corresponding global grade, so never upgrade them to one.
  const { results } = await env.DB.prepare(`
    SELECT t.set_num, CASE t.condition WHEN 'sealed' THEN 'new_sealed' ELSE 'used_complete' END AS bucket,
           t.user_id, t.price, COALESCE(NULLIF(s.blended_value, 0), s.current_value) AS ref
    FROM (
      SELECT set_num, user_id, purchase_price AS price, condition
      FROM user_collection
      WHERE acquisition_source IS NOT 'bricklink' AND purchase_price > 0 AND purchased_at BETWEEN date('now', ?1) AND date('now')
        AND (deleted_at IS NULL OR sold_at IS NOT NULL)
      UNION ALL
      SELECT set_num, user_id, sold_price * 1.0 / quantity, condition
      FROM realized_sales
      WHERE source_ref IS NOT 'bricklink' AND sold_price > 0 AND quantity > 0 AND deleted_at IS NULL
        AND sold_at BETWEEN date('now', ?1) AND date('now')
      UNION ALL
      SELECT uc.set_num, uc.user_id, uc.sold_price * 1.0 / COALESCE(uc.quantity, 1), uc.condition
      FROM user_collection uc
      WHERE uc.acquisition_source IS NOT 'bricklink' AND uc.sold_price > 0 AND COALESCE(uc.quantity, 1) > 0
        AND uc.sold_at BETWEEN date('now', ?1) AND date('now')
        AND NOT EXISTS (
          SELECT 1 FROM realized_sales r WHERE r.user_id = uc.user_id AND r.set_num = uc.set_num AND r.sold_at = uc.sold_at
        )
    ) t
    JOIN lego_sets s ON s.set_num = t.set_num
    -- Only collectors who opted in (Data & import -> Share prices).
    JOIN user_prefs up ON up.user_id = t.user_id AND up.contribute_community_comps = 1
    WHERE t.condition IN ('sealed', 'used_good')
  `).bind(`-${WINDOW_DAYS - 1} days`)
    .all<{ set_num: string; bucket: 'new_sealed' | 'used_complete'; user_id: string; price: number; ref: number | null }>();

  const groups = new Map<string, { set_num: string; bucket: string; byUser: Map<string, number[]>; count: number }>();
  for (const row of results) {
    // Outlier trim: a price wildly off the set's known value is a typo or a
    // bundle/lot, not a comp.
    const ref = Number(row.ref);
    if (Number.isFinite(ref) && ref > 0 && (row.price < ref / 3 || row.price > ref * 3)) continue;
    const key = `${row.set_num}|${row.bucket}`;
    const g = groups.get(key) ?? { set_num: row.set_num, bucket: row.bucket, byUser: new Map<string, number[]>(), count: 0 };
    const prices = g.byUser.get(row.user_id) ?? [];
    prices.push(row.price);
    g.byUser.set(row.user_id, prices);
    g.count++;
    groups.set(key, g);
  }

  const stmts: D1PreparedStatement[] = [];
  for (const g of groups.values()) {
    if (g.byUser.size < MIN_CONTRIBUTORS) continue;
    const sorted = [...g.byUser.values()].map(xs => median(xs.sort((a, b) => a - b))).sort((a, b) => a - b);
    const med = round2(median(sorted));
    const p25 = round2(percentile(sorted, 0.25));
    const p75 = round2(percentile(sorted, 0.75));
    stmts.push(env.DB.prepare(`
      INSERT INTO community_comps (set_num, condition, median, p25, p75, sample_count, contributor_count, window_days, updated_at)
      VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, datetime('now'))
      ON CONFLICT(set_num, condition) DO UPDATE SET
        median=excluded.median, p25=excluded.p25, p75=excluded.p75,
        sample_count=excluded.sample_count, contributor_count=excluded.contributor_count,
        window_days=excluded.window_days, updated_at=datetime('now')
    `).bind(
      g.set_num, g.bucket, med, p25, p75,
      g.count, g.byUser.size, WINDOW_DAYS,
    ));
    // Mirror into pricing_signals so the 'community' provider family joins the
    // v3 blend automatically (loadNormalizedSignals reads verified rows — no
    // read-path change needed). Identity is inherent: collectors record
    // against exact catalog set numbers, and the k-gate + outlier trim above
    // are the quality bar.
    stmts.push(env.DB.prepare(`
      INSERT INTO pricing_signals (
        set_num, source, provider_family, condition, signal_type, currency,
        value, low, high, sample_count, checked_at, source_observed_at, match_status
      ) VALUES (?1, 'community_comps', 'community', ?2, 'sold', 'USD', ?3, ?4, ?5, ?6, datetime('now'), datetime('now'), 'verified')
      ON CONFLICT(set_num, source, condition) DO UPDATE SET
        value=excluded.value, low=excluded.low, high=excluded.high,
        sample_count=excluded.sample_count, checked_at=datetime('now'),
        source_observed_at=datetime('now'), match_status='verified'
    `).bind(g.set_num, g.bucket, med, p25, p75, sorted.length));
  }
  for (let i = 0; i < stmts.length; i += 90) await env.DB.batch(stmts.slice(i, i + 90));

  // A repeat run may be in the same second as the previous one. Prune by
  // eligibility, not timestamp, so a withdrawn contribution takes effect.
  const { results: previous } = await env.DB.prepare(`
    SELECT set_num, condition FROM community_comps
    UNION SELECT set_num, condition FROM pricing_signals WHERE source='community_comps'
  `).all<{ set_num: string; condition: string }>();
  const removals: D1PreparedStatement[] = [];
  for (const row of previous) {
    if ((groups.get(`${row.set_num}|${row.condition}`)?.byUser.size ?? 0) >= MIN_CONTRIBUTORS) continue;
    removals.push(
      env.DB.prepare('DELETE FROM community_comps WHERE set_num=? AND condition=?').bind(row.set_num, row.condition),
      env.DB.prepare("DELETE FROM pricing_signals WHERE source='community_comps' AND set_num=? AND condition=?").bind(row.set_num, row.condition),
    );
  }
  for (let i = 0; i < removals.length; i += 90) await env.DB.batch(removals.slice(i, i + 90));
  const pruned = removals.length / 2;
  await recordPricingWrites(env.DB, 'community-comps', stmts.length + removals.length);
  return { published: stmts.length / 2, pruned, candidates: groups.size };
}
