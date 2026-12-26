import type { Env } from '../types';
import { inQuietHours, sendPushToUser } from './wishlist-alerts';
import { holdingValueForRollout, type HoldingValuationRow } from '../lib/market-sources';
import { holdingBasisColumns } from '../lib/holding-basis';

// Set anniversaries (daily, 08:00 UTC): "3 years with Millennium Falcon, up
// $210 since you bought it". One push per member per day, for the owned set
// whose purchase date falls on today with the most years behind it (largest
// value breaks ties). Members who switched off big-move alerts (or price-drop
// alerts, the original master switch) don't get it. The app also celebrates
// on open (views/portfolio.js checkAnniversaries) and offers a share card.

export interface AnniversaryRow {
  user_id: string; set_num: string; name: string; years: number;
  purchase_price: number | null; value: number | null;
}

export function anniversaryMessage(r: AnniversaryRow): { title: string; body: string } {
  const years = Number(r.years);
  const title = `${years} ${years === 1 ? 'year' : 'years'} with ${r.name} 🎂`;
  const paid = Number(r.purchase_price) || 0;
  const value = Number(r.value) || 0;
  const usd = (n: number) => `$${Math.round(Math.abs(n)).toLocaleString('en-US')}`;
  const body = paid > 0 && value > 0
    ? (value >= paid ? `Bought for ${usd(paid)}, now worth about ${usd(value)}: up ${usd(value - paid)}.` : `Bought for ${usd(paid)}. Some sets are for love, not profit.`)
    : 'Time flies when you’re building. Tap to see it in your vault.';
  return { title, body };
}

type Candidate = Omit<AnniversaryRow, 'value'> & HoldingValuationRow
  & { quiet_hours: number | null; quiet_start: number | null; quiet_end: number | null; timezone: string | null };

export async function runSetAnniversaries(env: Env, now = new Date()) {
  const md = now.toISOString().slice(5, 10);
  const { results } = await env.DB.prepare(`
    SELECT uc.user_id, uc.set_num, s.name,
           CAST(strftime('%Y', ?) AS INTEGER) - CAST(strftime('%Y', uc.purchased_at) AS INTEGER) AS years,
           uc.purchase_price, uc.condition,
           s.current_value, s.blended_value, s.used_value, s.ebay_used_value, s.pc_new_value, s.pc_complete_value,
           s.bl_new_value, s.bl_new_qty, ${holdingBasisColumns('s')},
           svn.fair_value AS v3_new_fair, svu.fair_value AS v3_used_fair,
           p.quiet_hours, p.quiet_start, p.quiet_end, p.timezone
      FROM user_collection uc
      JOIN lego_sets s ON s.set_num = uc.set_num
      LEFT JOIN set_valuation_state svn ON svn.set_num = s.set_num AND svn.condition = 'new_sealed'
      LEFT JOIN set_valuation_state svu ON svu.set_num = s.set_num AND svu.condition = 'used_complete'
      LEFT JOIN user_prefs p ON p.user_id = uc.user_id
     WHERE uc.deleted_at IS NULL AND uc.sold_at IS NULL
       AND uc.purchased_at IS NOT NULL AND strftime('%m-%d', uc.purchased_at) = ?
       AND strftime('%Y', uc.purchased_at) < strftime('%Y', ?)
       AND COALESCE(p.notify_big_moves, p.notify_price_drops, 1) = 1
  `).bind(now.toISOString(), md, now.toISOString()).all<Candidate>();
  // The same value the Vault shows for this copy: a built one is not worth the
  // sealed price.
  const percent = Number(env.PRICING_V3_READ_PERCENT || 0);
  const rows = (results || []).map((r) => ({ ...r, value: holdingValueForRollout(r, percent) || null }));
  rows.sort((a, b) => Number(b.years) - Number(a.years) || (b.value ?? 0) - (a.value ?? 0));
  const seen = new Set<string>();
  let sent = 0;
  for (const row of rows) {
    if (seen.has(row.user_id) || !(Number(row.years) >= 1)) continue;
    seen.add(row.user_id);
    if (inQuietHours(row, now)) continue;
    const { title, body } = anniversaryMessage(row);
    await sendPushToUser(env, row.user_id, JSON.stringify({
      title, body, url: `#/set/${encodeURIComponent(row.set_num)}?anniversary=${Number(row.years)}`,
    })).catch(() => {});
    sent++;
  }
  return { candidates: rows.length, sent };
}
