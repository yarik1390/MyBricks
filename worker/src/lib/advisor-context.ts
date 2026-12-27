import type { Env } from '../types';
import { holdingValueForRollout, type HoldingValuationRow } from './market-sources';
import { ebayOnlyValue, loadSetRows, shownValue } from './advisor-lookups';
import { displayMinifig } from './minifig-display';
import { holdingBasisColumns } from './holding-basis';

type HoldingRow = HoldingValuationRow & { theme: string | null; quantity: number; purchase_price: number | null };

// A used copy valued from eBay used comps with no other used
// evidence (BrickLink used guide, PriceCharting complete) is eBay-only too.
function ebayOnlyCopy(h: HoldingRow, card: Record<string, unknown>): boolean {
  if (ebayOnlyValue(card)) return true;
  if (!String(h.condition || '').startsWith('used')) return false;
  const pos = (v: unknown) => Number(v) > 0;
  return pos(h.ebay_used_value) && !pos(h.used_value) && !pos(h.pc_complete_value);
}

const CONDITION_LABEL: Record<string, string> = {
  sealed: 'sealed', new: 'opened, like new', used_good: 'used, good', used_acceptable: 'used, acceptable',
};

// Builds a structured context string for the AI advisor. Covers collection,
// wishlist, portfolio stats, market movers, 90-day price trends,
// theme breakdown, and the richer signals: deal (buy/below-market), part-out
// (sum-of-parts), retiring-soon, pre-order/coming-soon, and notable minifigs by
// rarity. Source-anonymized — the advice is user-facing, so the context feeds
// generic signal types/confidence, never a provider name.
export async function buildAdvisorContext(userId: string, env: Env): Promise<string> {
  const [wishlist, holdings, movers, trends, rareFigs] = await Promise.all([
    env.DB.prepare(`
      SELECT ls.set_num, uw.target_price
      FROM user_wishlist uw
      JOIN lego_sets ls ON ls.set_num = uw.set_num
      WHERE uw.user_id = ?
      ORDER BY COALESCE(NULLIF(ls.blended_value, 0), ls.current_value) DESC
      LIMIT 15
    `).bind(userId).all<{ set_num: string; target_price: number | null }>(),

    // Every holding, valued in JS by the same holdingValueForRollout chain as
    // the vault total and the daily value chart (condition-aware, opened-copy
    // cap, withheld values count as 0), so the advisor quotes the same totals.
    env.DB.prepare(`
      SELECT uc.set_num, uc.condition, uc.quantity, uc.purchase_price, ls.theme,
             ls.current_value, ls.blended_value, ls.used_value, ls.ebay_used_value,
             ls.pc_new_value, ls.pc_complete_value, ls.bl_new_value, ls.bl_new_qty,
             svn.fair_value AS v3_new_fair, svu.fair_value AS v3_used_fair, ${holdingBasisColumns('ls')}
      FROM user_collection uc
      JOIN lego_sets ls ON ls.set_num = uc.set_num
      LEFT JOIN set_valuation_state svn ON svn.set_num = ls.set_num AND svn.condition = 'new_sealed'
      LEFT JOIN set_valuation_state svu ON svu.set_num = ls.set_num AND svu.condition = 'used_complete'
      WHERE uc.user_id = ? AND uc.deleted_at IS NULL
    `).bind(userId).all<HoldingRow>(),

    env.DB.prepare(`
      SELECT set_num
      FROM lego_sets
      WHERE valuation_expires_at > datetime('now', '-14 days')
        AND valuation_method IN ('market', 'ai')
        AND set_num IN (
          SELECT set_num FROM user_collection WHERE user_id = ? AND deleted_at IS NULL
          UNION
          SELECT set_num FROM user_wishlist WHERE user_id = ?
        )
      ORDER BY COALESCE(NULLIF(blended_value, 0), current_value) DESC
      LIMIT 10
    `).bind(userId, userId).all<{ set_num: string }>(),

    // 90-day price change per owned set: latest snapshot vs the first one in
    // the window (chronological, so a falling set reads negative), requiring
    // >=7 snapshots for reliability.
    env.DB.prepare(`
      SELECT set_num, ROUND((last_v - first_v) / NULLIF(first_v, 0) * 100, 1) AS growth_90d
      FROM (
        SELECT svh.set_num, COUNT(*) AS n,
          (SELECT x.current_value FROM set_value_history x WHERE x.set_num = svh.set_num
             AND x.snapshot_date >= DATE('now', '-90 days') AND x.current_value > 0
           ORDER BY x.snapshot_date ASC LIMIT 1) AS first_v,
          (SELECT x.current_value FROM set_value_history x WHERE x.set_num = svh.set_num
             AND x.snapshot_date >= DATE('now', '-90 days') AND x.current_value > 0
           ORDER BY x.snapshot_date DESC LIMIT 1) AS last_v
        FROM set_value_history svh
        WHERE svh.snapshot_date >= DATE('now', '-90 days') AND svh.current_value > 0
          AND svh.set_num IN (
            SELECT set_num FROM user_collection WHERE user_id = ? AND deleted_at IS NULL
          )
        GROUP BY svh.set_num
        HAVING COUNT(*) >= 7
      )
    `).bind(userId).all<{ set_num: string; growth_90d: number }>(),

    // Rare+ owned minifigs (G1 real rarity) — surfaces standout figs so the
    // advisor can flag hidden value in the minifig collection.
    env.DB.prepare(`
      SELECT m.fig_num, m.name, m.rarity, m.current_value, m.cached_at, um.quantity
      FROM user_minifigs um
      JOIN minifigs m ON m.fig_num = um.fig_num
      WHERE um.user_id = ? AND m.rarity IN ('rare', 'legendary')
      ORDER BY CASE m.rarity WHEN 'legendary' THEN 2 ELSE 1 END DESC, COALESCE(m.current_value, 0) DESC
      LIMIT 8
    `).bind(userId).all<{ fig_num: string; name: string; rarity: string; current_value: number | null; cached_at: string | null; quantity: number }>(),
  ]);

  const rolloutPercent = Number(env.PRICING_V3_READ_PERCENT || 0);
  const stats = { set_count: holdings.results.length, total_value: 0, total_paid: 0 };
  const owned: Array<HoldingRow & { value: number }> = [];
  const themeAgg = new Map<string, { theme: string; sets: number; value: number; paid: number }>();
  for (const h of holdings.results) {
    const qty = Number(h.quantity || 1);
    const each = holdingValueForRollout(h, rolloutPercent);
    owned.push({ ...h, value: each });
    const value = each * qty;
    const paid = (Number(h.purchase_price) || 0) * qty;
    stats.total_value += value;
    stats.total_paid += paid;
    if (h.theme) {
      const t = themeAgg.get(h.theme) || { theme: h.theme, sets: 0, value: 0, paid: 0 };
      t.sets += 1; t.value += value; t.paid += paid;
      themeAgg.set(h.theme, t);
    }
  }
  const themes = { results: [...themeAgg.values()].sort((a, b) => b.value - a.value).slice(0, 5) };

  // Catalog facts and values as the app shows them: a number the app withholds
  // must not reach the assistant either.
  const topOwned = owned.sort((x, y) => y.value - x.value).slice(0, 25);
  const cards = new Map((await loadSetRows(env, [...new Set([
    ...topOwned.map((h) => h.set_num),
    ...wishlist.results.map((w) => w.set_num),
    ...movers.results.map((m) => m.set_num),
  ].map(String))])).map((r) => [String(r.set_num), r]));

  const fmt = (n: number | null | undefined) => n ? `$${n.toFixed(0)}` : 'unknown';
  const pct = (cur: number | null, paid: number | null) => {
    if (!cur || !paid || paid <= 0) return '';
    const g = ((cur - paid) / paid * 100).toFixed(0);
    return ` (${Number(g) >= 0 ? '+' : ''}${g}%)`;
  };
  // Deal flag from the persisted signal (same one behind the badge/filter/alert).
  const dealFlag = (s: Record<string, unknown>): string => {
    if (s.deal_signal === 'buy') {
      const p = Number(s.deal_discount_pct) ? `${Math.abs(Math.round(Number(s.deal_discount_pct)))}% below` : 'below';
      return ` [${s.deal_strong ? 'STRONG BUY' : 'BUY'} — ${p} market]`;
    }
    if (s.deal_signal === 'premium') return ' [priced above market]';
    return '';
  };
  const availFlag = (a: unknown): string =>
    a === 'pre_order' ? ' [PRE-ORDER]' : a === 'coming_soon' ? ' [COMING SOON]' : '';

  // Build trend lookup map
  const trendMap = new Map<string, number>();
  for (const t of trends.results) trendMap.set(t.set_num, t.growth_90d);

  const lines: string[] = [];

  lines.push(`USER COLLECTION (${stats?.set_count ?? 0} sets)`);
  lines.push(`Total value: ${fmt(stats?.total_value ?? 0)} | Total paid: ${fmt(stats?.total_paid ?? 0)}`);
  if ((stats?.total_value ?? 0) > 0 && (stats?.total_paid ?? 0) > 0) {
    const gain = ((stats!.total_value - stats!.total_paid) / stats!.total_paid * 100).toFixed(1);
    lines.push(`Overall ROI: ${Number(gain) >= 0 ? '+' : ''}${gain}%`);
  }
  lines.push('');

  // Theme breakdown
  if (themes.results.length > 0) {
    lines.push('THEME BREAKDOWN:');
    for (const t of themes.results) {
      const roi = t.paid > 0 ? ` ${((t.value - t.paid) / t.paid * 100).toFixed(0)}% ROI` : '';
      lines.push(`- ${t.theme}: ${t.sets} sets, ${fmt(t.value)} value,${roi}`);
    }
    lines.push('');
  }

  lines.push('TOP OWNED SETS:');
  for (const h of topOwned) {
    const s = cards.get(String(h.set_num));
    if (!s) continue;
    // What THIS copy is worth (sealed, opened or used), as in the vault. A
    // number that rests on eBay data alone stays out of the prompt (see
    // ebayOnlyValue); the vault total above is our own aggregate and stays.
    const value = h.value > 0 && !ebayOnlyCopy(h, s) ? h.value : null;
    const conf = value && s.market_value_confidence ? ` (${s.market_value_confidence} confidence)` : '';
    const risk = !s.retired && Number(s.retirement_risk_score) >= 70 ? ' [HIGH RETIRE RISK]' : '';
    const retiring = !s.retired && s.lego_retiring_soon ? ' [RETIRING SOON]' : '';
    const ret = s.retired ? ' [RETIRED]' : '';
    const trend90 = trendMap.get(String(h.set_num));
    const trendStr = trend90 != null && value ? ` | Sealed price ${trend90 >= 0 ? '+' : ''}${trend90}%/90d` : '';
    // Part-out (sum-of-parts) — only when coverage is high (mirrors the UI gate).
    const partOutStr = (Number(s.part_out_value) > 0 && Number(s.part_out_coverage) >= 0.9)
      ? ` | Part-out: ${fmt(Number(s.part_out_value))}`
      : '';
    lines.push(
      `- ${s.name} (${s.set_num}) | ${s.theme || 'Unknown'} | ${CONDITION_LABEL[String(h.condition || 'new')] || 'opened'} | Value: ${fmt(value)}${pct(value, h.purchase_price)}${conf} | Paid: ${fmt(h.purchase_price)} | Qty: ${h.quantity}${trendStr}${partOutStr}${dealFlag(s)}${risk}${retiring}${ret}`
    );
  }
  lines.push('');

  if (wishlist.results.length > 0) {
    lines.push('WISHLIST (sealed prices):');
    for (const w of wishlist.results) {
      const s = cards.get(String(w.set_num));
      if (!s) continue;
      const value = shownValue(s);
      const conf = value && s.market_value_confidence ? ` (${s.market_value_confidence} confidence)` : '';
      const gap = w.target_price ? ` | Target: ${fmt(w.target_price)}` : '';
      lines.push(`- ${s.name} (${s.set_num}) | Value: ${fmt(value)}${conf}${gap}${dealFlag(s)}${availFlag(s.lego_availability)}`);
    }
    lines.push('');
  }

  const repriced = movers.results.map((m) => cards.get(String(m.set_num))).filter((s) => s && shownValue(s) != null);
  if (repriced.length > 0) {
    lines.push('RECENTLY REPRICED (sealed prices):');
    for (const s of repriced) {
      lines.push(`- ${s!.name}: ${fmt(shownValue(s!))} (retail was ${fmt(Number(s!.retail_price) || null)})`);
    }
    lines.push('');
  }

  if (rareFigs.results.length > 0) {
    lines.push('NOTABLE MINIFIGS (rare / legendary):');
    for (const f of rareFigs.results.map((r) => displayMinifig(r))) {
      lines.push(`- ${f.name} (${f.fig_num}) | ${f.rarity}${f.current_value ? ` | ${fmt(f.current_value)}` : ''}${f.quantity > 1 ? ` | x${f.quantity}` : ''}`);
    }
  }

  return lines.join('\n');
}
