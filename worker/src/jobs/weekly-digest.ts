import type { Env } from '../types';
import { sendAlertEmail } from '../lib/resend';
import { weeklyDigestEmailHTML } from '../lib/alert-email';
import { appBaseUrl } from '../lib/app-url';
import { sendPushToUser } from './wishlist-alerts';
import { Outbox } from '../lib/outbox';

// Sunday-morning vault digest (opt-in): "your vault moved +$X this week, top
// mover, wishlist drops". Retention is a reliability feature here — the more
// collectors keep their vault current, the more first-party comps exist, and
// the better every valuation gets. All numbers come from data that already
// exists (portfolio_snapshots, set_valuation_history_v2, wishlist_alerts): the job
// only reads + notifies, no new value computation.

interface DigestRow {
  user_id: string;
  email: string | null;
  now_value: number | null;
  week_ago_value: number | null;
  set_count: number | null;
  wishlist_drops: number;
  retiring: number;
}

const fmt = (n: number) => `$${Math.abs(n).toFixed(2)}`;

export async function runWeeklyDigest(env: Env) {
  // Never send a stale snapshot as a current valuation.
  const { results: users } = await env.DB.prepare(`
    SELECT p.user_id, CASE WHEN p.email_off_at IS NULL THEN p.email END AS email,
      (SELECT total_value FROM portfolio_snapshots s WHERE s.user_id = p.user_id AND s.snapshot_date >= date('now','-2 days') ORDER BY snapshot_date DESC LIMIT 1) AS now_value,
      (SELECT set_count  FROM portfolio_snapshots s WHERE s.user_id = p.user_id ORDER BY snapshot_date DESC LIMIT 1) AS set_count,
      (SELECT total_value FROM portfolio_snapshots s WHERE s.user_id = p.user_id AND s.snapshot_date = date((SELECT MAX(snapshot_date) FROM portfolio_snapshots WHERE user_id = p.user_id),'-7 days')) AS week_ago_value,
      (SELECT COUNT(DISTINCT w.set_num) FROM wishlist_alerts w WHERE w.user_id = p.user_id
         AND w.alert_type = 'drop' AND w.triggered_at >= datetime('now','-7 days')) AS wishlist_drops,
      (SELECT COUNT(DISTINCT uc.set_num) FROM user_collection uc JOIN lego_sets ls ON ls.set_num = uc.set_num
         WHERE uc.user_id = p.user_id AND uc.deleted_at IS NULL AND ls.lego_retiring_soon = 1 AND COALESCE(ls.retired, 0) = 0) AS retiring
    FROM user_prefs p
    WHERE p.notify_weekly_digest = 1
  `).all<DigestRow>();

  let sent = 0;
  const out = new Outbox();
  for (const u of users) {
    if (u.now_value == null) continue; // nothing snapshotted yet — nothing to say
    const delta = u.now_value - (u.week_ago_value ?? u.now_value);

    // Compare the same condition on both dates. There is no historic price
    // cap for opened boxes, so skip those rather than substituting sealed.
    const mover = await env.DB.prepare(`
      SELECT uc.set_num, ls.name, ls.image_url, (t.fair_value - y.fair_value) * uc.quantity AS delta
      FROM user_collection uc JOIN lego_sets ls ON ls.set_num = uc.set_num
      JOIN set_valuation_history_v2 t ON t.set_num = uc.set_num
        AND t.condition = CASE WHEN uc.condition LIKE 'used%' THEN 'used_complete' ELSE 'new_sealed' END
        AND t.snapshot_date = (SELECT MAX(snapshot_date) FROM set_valuation_history_v2
          WHERE set_num = uc.set_num AND condition = t.condition AND snapshot_date >= date('now','-2 days'))
      JOIN set_valuation_history_v2 y ON y.set_num = t.set_num AND y.condition = t.condition
        AND y.snapshot_date = date(t.snapshot_date,'-7 days')
      WHERE uc.user_id = ? AND uc.deleted_at IS NULL AND uc.condition != 'new'
        AND date(uc.added_at) <= y.snapshot_date AND t.fair_value > 0 AND y.fair_value > 0
      ORDER BY ABS((t.fair_value - y.fair_value) * uc.quantity) DESC, uc.set_num
      LIMIT 1
    `).bind(u.user_id).first<{ set_num: string; name: string; image_url: string | null; delta: number }>();

    const sign = delta >= 0 ? '+' : '−';
    const lines = [
      u.week_ago_value == null ? `Your vault is worth ${fmt(u.now_value)} (${u.set_count ?? 0} sets).`
        : `Vault value change this week ${sign}${fmt(delta)} (${u.set_count ?? 0} sets, ${fmt(u.now_value)} total).`,
    ];
    if (mover && Math.abs(mover.delta) >= 1) {
      lines.push(`Top mover: ${mover.name} (${mover.delta >= 0 ? '+' : '−'}${fmt(mover.delta)}).`);
    }
    if (u.retiring > 0) lines.push(`${u.retiring} of your sets ${u.retiring === 1 ? 'is' : 'are'} retiring soon.`);
    if (u.wishlist_drops > 0) {
      lines.push(`${u.wishlist_drops} wishlist set${u.wishlist_drops === 1 ? '' : 's'} hit your target price.`);
    }
    const body = lines.join(' ');

    out.add(sendPushToUser(env, u.user_id, JSON.stringify({
      title: 'Your weekly vault digest',
      body,
      url: '#/',
    })));
    const to = u.email;
    if (to && env.RESEND_API_KEY) {
      const html = weeklyDigestEmailHTML({
        nowValue: u.now_value,
        delta,
        setCount: u.set_count ?? 0,
        mover: mover ? { setNum: mover.set_num, name: mover.name, delta: mover.delta, imageUrl: mover.image_url } : null,
        wishlistDrops: u.wishlist_drops, retiring: u.retiring, hasBaseline: u.week_ago_value != null,
      }, appBaseUrl(env));
      out.email(() => sendAlertEmail(to, 'Your weekly vault digest', html, env, u.user_id));
    }
    sent++;
  }
  await out.flush();
  return { eligible: users.length, sent };
}
