import type { Env } from '../types';
import { appLink, appBaseUrl, appHost } from '../lib/app-url';
import { sendAlertEmail } from '../lib/resend';
import { alertEmailHTML, type AlertEmailSet } from '../lib/alert-email';
import { sendDiscordAlert } from '../lib/discord';
import { sendWebPush } from '../lib/webpush';
import { sendNativePushToUser } from '../lib/firebase-push';
import { holdingValueForRollout } from '../lib/market-sources';
import { earlyAccessPro } from '../lib/early-access';
import { isSynthesizedRetail } from '../lib/valuation';

export async function sendPushToUser(env: Env, userId: string, payload: string) {
  if (env.VAPID_PUBLIC_KEY && env.VAPID_PRIVATE_KEY) {
    const { results } = await env.DB.prepare(
      'SELECT endpoint, p256dh, auth FROM push_subscriptions WHERE user_id=?'
    ).bind(userId).all<{ endpoint: string; p256dh: string; auth: string }>();
    const subject = env.VAPID_SUBJECT || 'mailto:support@bricksvault.app';
    for (const sub of results) {
      try {
        const ok = await sendWebPush(sub, payload, env.VAPID_PRIVATE_KEY, env.VAPID_PUBLIC_KEY, subject);
        if (!ok) {
          await env.DB.prepare('DELETE FROM push_subscriptions WHERE endpoint=?').bind(sub.endpoint).run().catch(() => {});
        }
      } catch { /* non-fatal */ }
    }
  }
  await sendNativePushToUser(env, userId, payload);
}

interface AlertPrefs {
  email: string | null; discord_webhook_url: string | null; notify_price_drops: number | null;
  notify_sell_targets?: number | null; notify_big_moves?: number | null; notify_retiring?: number | null; notify_back_in_stock?: number | null;
  quiet_hours?: number | null; quiet_start?: number | null; quiet_end?: number | null; timezone?: string | null;
}

// Alert categories map to the Notifications screen switches. The wishlist
// leg keeps notify_price_drops (the original master switch); every other
// category falls back to it while its own column is NULL, so users who never
// opened the new screen keep exactly the behaviour they had.
export type AlertCategory = 'wishlist' | 'sell' | 'moves' | 'retiring' | 'stock';
const CATEGORY_COL: Record<Exclude<AlertCategory, 'wishlist'>, keyof AlertPrefs> = {
  sell: 'notify_sell_targets', moves: 'notify_big_moves', retiring: 'notify_retiring', stock: 'notify_back_in_stock',
};

export function wantsAlert(prefs: AlertPrefs, category: AlertCategory): boolean {
  const master = prefs.notify_price_drops != null && Number(prefs.notify_price_drops) !== 0;
  if (category === 'wishlist') return master;
  const own = prefs[CATEGORY_COL[category]];
  return own == null ? master : Number(own) !== 0;
}

// Quiet hours hold back PUSH only; the alert row (in-app) and email still go
// out. Hours are local to the user's IANA timezone (UTC when unknown); a
// window may wrap midnight (22 → 8).
export function inQuietHours(prefs: AlertPrefs, now: Date = new Date()): boolean {
  if (Number(prefs.quiet_hours) !== 1) return false;
  const start = Number.isInteger(prefs.quiet_start) ? Number(prefs.quiet_start) : 22;
  const end = Number.isInteger(prefs.quiet_end) ? Number(prefs.quiet_end) : 8;
  if (start === end) return false;
  let hour = now.getUTCHours();
  try {
    hour = Number(new Intl.DateTimeFormat('en-US', { timeZone: prefs.timezone || 'UTC', hour: 'numeric', hourCycle: 'h23' }).format(now)) % 24;
  } catch { /* unknown zone → UTC */ }
  return start < end ? hour >= start && hour < end : hour >= start || hour < end;
}

// SQL twin of wantsAlert() for the candidate queries. A switched-off category
// is never selected, so it records nothing — no in-app alert row, no cooldown
// stamp — and cannot take a LIMIT slot from collectors who do want the alert.
// A collector with no prefs row keeps today's behaviour (recorded in-app,
// nothing delivered).
const categoryWanted = (alias: string, col: string) =>
  `(${alias}.user_id IS NULL OR COALESCE(${alias}.${col}, ${alias}.notify_price_drops, 0) != 0)`;

const money = (n: number) => `$${Math.round(n).toLocaleString('en-US')}`;
const setLink = (setNum: string, tail = '') => `#/set/${encodeURIComponent(setNum)}${tail}`;

// Workers Paid permits 1,000 D1 queries per invocation. The five alert legs
// share one cron invocation and notification delivery performs additional D1
// reads, so bound each leg to a conservative slice. Remaining rows are picked
// up by the next daily run; dedupe/cooldown predicates keep progress monotonic.
const ALERTS_PER_KIND = 60;

// The set facts every alert email shows (photo, theme/year/pieces, retail).
function emailSet(row: {
  set_num: string; set_name: string; image_url: string | null;
  retail_price: number | null; theme: string | null; year: number | null; pieces: number | null;
}, value: number): AlertEmailSet {
  return {
    setNum: row.set_num, name: row.set_name, imageUrl: row.image_url,
    theme: row.theme, year: row.year, pieces: row.pieces,
    // The catalog import's piece-count placeholder is not a retail price: a
    // coming-soon email showed "Retail $11.00" on a $169.99 set (2026-12-07).
    retailPrice: isSynthesizedRetail(row) ? null : row.retail_price, value,
  };
}

// Batch-load notification prefs for many users in chunked IN(...) queries (one
// query per 100 users) instead of one query per user inside the send loops.
async function loadAlertPrefs(env: Env, userIds: string[]): Promise<Map<string, AlertPrefs>> {
  const byId = new Map<string, AlertPrefs>();
  for (let i = 0; i < userIds.length; i += 100) {
    const chunk = userIds.slice(i, i + 100);
    if (!chunk.length) continue;
    const ph = chunk.map(() => '?').join(',');
    const { results } = await env.DB.prepare(
      // email is NULL once the user unsubscribed from alert emails.
      `SELECT user_id, CASE WHEN email_off_at IS NULL THEN email END AS email, discord_webhook_url, notify_price_drops,
              notify_sell_targets, notify_big_moves, notify_retiring, notify_back_in_stock,
              quiet_hours, quiet_start, quiet_end, timezone
       FROM user_prefs WHERE user_id IN (${ph})`
    ).bind(...chunk).all<AlertPrefs & { user_id: string }>();
    for (const r of results) byId.set(r.user_id, r);
  }
  return byId;
}

export async function runWishlistAlerts(env: Env) {
  // Market-value leg fires on the BLENDED value (the same number the UI shows —
  // withDisplayValue prefers blended) and only when that value is trustworthy:
  // blend confidence high/medium, or (no blend yet) a real market valuation
  // method. A raw single-source current_value dipping below target must not
  // page anyone. The LIVE-OFFER leg stays ungated — an in-stock retail offer at
  // or under target is always actionable regardless of valuation confidence.
  const { results: rawResults } = await env.DB.prepare(`
    SELECT w.id, w.user_id, w.set_num, w.target_price, w.alerted_at,
           s.name as set_name, s.image_url, s.retail_price, s.theme, s.year, s.pieces,
           COALESCE(NULLIF(s.blended_value, 0), s.current_value) AS current_value,
           ext.pa_lowest_offer, ext.pa_in_stock, ext.pa_best_merchant
    FROM user_wishlist w
    JOIN lego_sets s ON s.set_num = w.set_num
    LEFT JOIN set_market_ext ext ON ext.set_num = w.set_num
    WHERE w.target_price IS NOT NULL
      AND COALESCE(w.notify_target, 1) = 1
      AND (
        (
          COALESCE(NULLIF(s.blended_value, 0), s.current_value) <= w.target_price
          AND (
            s.blended_confidence IN ('high', 'medium')
            OR (
              (s.blended_value IS NULL OR s.blended_value = 0)
              AND COALESCE(s.valuation_method, '') NOT IN ('formula_bulk', 'local', 'ai')
            )
          )
        )
        OR (ext.pa_in_stock = 1 AND ext.pa_lowest_offer IS NOT NULL AND ext.pa_lowest_offer <= w.target_price)
      )
      AND (w.alerted_at IS NULL OR w.alerted_at < datetime('now', '-7 days'))
    LIMIT ?
  `).bind(ALERTS_PER_KIND).all<{ id: number; user_id: string; set_num: string; target_price: number; set_name: string; current_value: number; image_url: string | null; retail_price: number | null; theme: string | null; year: number | null; pieces: number | null; pa_lowest_offer: number | null; pa_in_stock: number | null; pa_best_merchant: string | null }>();

  // The buyable price that triggered the alert: the lower of market value and the
  // live pricesAPI offer (when in stock). When the live offer is the cheaper one,
  // carry its merchant so the notification can name where to buy.
  const results = rawResults.map((r) => {
    const liveOffer = Number(r.pa_in_stock) === 1 ? r.pa_lowest_offer : null;
    const buyPrice = liveOffer != null && liveOffer < r.current_value ? liveOffer : r.current_value;
    return {
      ...r,
      current_value: buyPrice,
      buy_merchant: buyPrice === liveOffer ? r.pa_best_merchant : null,
    };
  });

  if (!results.length) {
    const spike = await runSpikeAlerts(env);
    const sellTargets = await runSellTargetAlerts(env);
    const retiring = await runRetirementAlerts(env);
    const deals = await runDealAlerts(env);
    const preorders = await runPreorderAlerts(env);
    return { fired: 0, spikes: spike.fired, sellTargets: sellTargets.fired, retiring: retiring.fired, deals: deals.fired, preorders: preorders.fired };
  }

  const stmts: D1PreparedStatement[] = [];
  for (const row of results) {
    stmts.push(
      env.DB.prepare(`
        INSERT INTO wishlist_alerts (user_id, set_num, set_name, target_price, current_value)
        VALUES (?, ?, ?, ?, ?)
      `).bind(row.user_id, row.set_num, row.set_name, row.target_price, row.current_value),
      env.DB.prepare(
        `UPDATE user_wishlist SET alerted_at=datetime('now') WHERE id=?`
      ).bind(row.id),
    );
  }

  await env.DB.batch(stmts);

  // Group by user_id and send notifications
  const byUser = new Map<string, typeof results>();
  for (const row of results) {
    const arr = byUser.get(row.user_id) ?? [];
    arr.push(row);
    byUser.set(row.user_id, arr);
  }

  const prefsByUser = await loadAlertPrefs(env, [...byUser.keys()]);
  for (const [userId, rows] of byUser) {
    const prefs = prefsByUser.get(userId);
    if (!prefs || !wantsAlert(prefs, 'wishlist')) continue;
    const quiet = inQuietHours(prefs);

    for (const row of rows) {
      if (prefs.email && env.RESEND_API_KEY) {
        const html = alertEmailHTML('drop', emailSet(row, row.current_value), { targetPrice: row.target_price, merchant: row.buy_merchant }, appBaseUrl(env));
        sendAlertEmail(prefs.email, `${row.set_name} hit your target price`, html, env, userId).catch(() => {});
      }
      const at = row.buy_merchant ? ` at ${row.buy_merchant}` : '';
      if (prefs.discord_webhook_url) {
        const fmt = (n: number) => `$${n.toFixed(2)}`;
        sendDiscordAlert(prefs.discord_webhook_url, {
          host: appHost(env),
          title: `Price target reached: ${row.set_name}`,
          description: `**${row.set_num}** is now available at **${fmt(row.current_value)}**${at}, at or below your target of ${fmt(row.target_price)}.`,
          color: 0x22c55e,
          imageUrl: row.image_url ?? undefined,
          url: appLink(env, `#/set/${encodeURIComponent(row.set_num)}`),
        }).catch(() => {});
      }
      if (!quiet) sendPushToUser(env, row.user_id, JSON.stringify({
        title: `${row.set_name} dropped to ${money(row.current_value)}`,
        body: `${row.current_value < row.target_price ? 'Below' : 'At'} your ${money(row.target_price)} target${at}.`,
        url: `#/wishlist?alert=${encodeURIComponent(row.set_num)}`,
        tag: `drop-${row.set_num}`,
        actions: [
          { action: 'offers', title: 'Offers', url: setLink(row.set_num) },
          { action: 'alert', title: 'Price alert', url: `#/wishlist?alert=${encodeURIComponent(row.set_num)}` },
        ],
      })).catch(() => {});
    }
  }

  const spike = await runSpikeAlerts(env);
  const sellTargets = await runSellTargetAlerts(env);
  const retiring = await runRetirementAlerts(env);
  const deals = await runDealAlerts(env);
  const preorders = await runPreorderAlerts(env);
  return { fired: results.length, spikes: spike.fired, sellTargets: sellTargets.fired, retiring: retiring.fired, deals: deals.fired, preorders: preorders.fired };
}

async function runSpikeAlerts(env: Env): Promise<{ fired: number }> {
  // Same trust rules as the drop leg: spike on the blended value the UI shows,
  // and only when it's corroborated (high/medium) or a market method filled the
  // gap — a single-source current_value jumping 30% is exactly the false-positive
  // this job used to fire on.
  const { results } = await env.DB.prepare(`
    SELECT uc.id as collection_id, uc.user_id, uc.set_num, uc.purchase_price,
           ls.name as set_name, ls.image_url, ls.retail_price, ls.theme, ls.year, ls.pieces,
           COALESCE(NULLIF(ls.blended_value, 0), ls.current_value) AS current_value
    FROM user_collection uc
    JOIN lego_sets ls ON ls.set_num = uc.set_num
    LEFT JOIN user_prefs up ON up.user_id = uc.user_id
    WHERE uc.purchase_price > 0
      AND ${categoryWanted('up', 'notify_big_moves')}
      AND COALESCE(NULLIF(ls.blended_value, 0), ls.current_value) > 1.30 * uc.purchase_price
      AND (
        ls.blended_confidence IN ('high', 'medium')
        OR (
          (ls.blended_value IS NULL OR ls.blended_value = 0)
          AND COALESCE(ls.valuation_method, '') NOT IN ('formula_bulk', 'local', 'ai')
        )
      )
      AND uc.deleted_at IS NULL
      AND (uc.spike_alerted_at IS NULL OR uc.spike_alerted_at < datetime('now', '-30 days'))
    LIMIT ?
  `).bind(ALERTS_PER_KIND).all<{
    collection_id: number; user_id: string; set_num: string;
    purchase_price: number; set_name: string; current_value: number; image_url: string | null;
    retail_price: number | null; theme: string | null; year: number | null; pieces: number | null;
  }>();

  if (!results.length) return { fired: 0 };

  const stmts: D1PreparedStatement[] = [];
  for (const row of results) {
    stmts.push(
      env.DB.prepare(`
        INSERT INTO wishlist_alerts (user_id, set_num, set_name, target_price, current_value, alert_type)
        VALUES (?, ?, ?, ?, ?, 'spike')
      `).bind(row.user_id, row.set_num, row.set_name, row.purchase_price, row.current_value),
      env.DB.prepare(
        `UPDATE user_collection SET spike_alerted_at=datetime('now') WHERE id=?`
      ).bind(row.collection_id),
    );
  }
  await env.DB.batch(stmts);

  // Notifications for spike alerts
  const byUser = new Map<string, typeof results>();
  for (const row of results) {
    const arr = byUser.get(row.user_id) ?? [];
    arr.push(row);
    byUser.set(row.user_id, arr);
  }
  const prefsByUser = await loadAlertPrefs(env, [...byUser.keys()]);
  for (const [userId, rows] of byUser) {
    const prefs = prefsByUser.get(userId);
    if (!prefs || !wantsAlert(prefs, 'moves')) continue;
    const quiet = inQuietHours(prefs);
    for (const row of rows) {
      if (prefs.email && env.RESEND_API_KEY) {
        const html = alertEmailHTML('spike', emailSet(row, row.current_value), { purchasePrice: row.purchase_price }, appBaseUrl(env));
        sendAlertEmail(prefs.email, `${row.set_name} is up +30% — spike alert`, html, env, userId).catch(() => {});
      }
      if (prefs.discord_webhook_url) {
        const fmt = (n: number) => `$${n.toFixed(2)}`;
        const pct = ((row.current_value - row.purchase_price) / row.purchase_price * 100).toFixed(0);
        sendDiscordAlert(prefs.discord_webhook_url, {
          host: appHost(env),
          title: `Value spike: ${row.set_name}`,
          description: `**${row.set_num}** spiked to **${fmt(row.current_value)}** (+${pct}% above your purchase price of ${fmt(row.purchase_price)}).`,
          color: 0xf97316,
          imageUrl: row.image_url ?? undefined,
          url: appLink(env, `#/set/${encodeURIComponent(row.set_num)}`),
        }).catch(() => {});
      }
      const pct2 = ((row.current_value - row.purchase_price) / row.purchase_price * 100).toFixed(0);
      if (!quiet) sendPushToUser(env, row.user_id, JSON.stringify({
        title: `${row.set_name} is up ${pct2}%`,
        body: `Now ${money(row.current_value)} — you paid ${money(row.purchase_price)}.`,
        url: setLink(row.set_num),
        tag: `spike-${row.set_num}`,
        actions: [
          { action: 'sell', title: 'Sell options', url: setLink(row.set_num, '/sell') },
          { action: 'target', title: 'Set sell target', url: setLink(row.set_num, '/target') },
        ],
      })).catch(() => {});
    }
  }

  return { fired: results.length };
}

// Sell-target alerts: an owned copy's value reached the price its owner said
// they'd sell at. The copy is valued exactly as the Vault and /api/collection
// value it (holdingValueForRollout: condition-aware, on the pricing rollout) —
// a built or parts copy crosses on its used price, not the sealed one. One
// alert per upward crossing — sell_target_alerted_at latches it, and is cleared
// (re-armed) when the value falls back below the target or the owner changes
// the target (PATCH /api/collection/:id). Same trust rule as spikes: only
// corroborated or market-method values fire.
export async function runSellTargetAlerts(env: Env): Promise<{ fired: number }> {
  const rolloutPercent = Number(env.PRICING_V3_READ_PERCENT || 0);
  const { results: holdings } = await env.DB.prepare(`
    SELECT uc.id AS collection_id, uc.user_id, uc.set_num, uc.condition, uc.sell_target, uc.sell_target_alerted_at,
           ls.name AS set_name, ls.image_url, ls.blended_confidence, ls.valuation_method,
           ls.current_value, ls.blended_value, ls.used_value,
           ls.ebay_used_value, ls.pc_new_value, ls.pc_complete_value,
           svn.fair_value AS v3_new_fair, svu.fair_value AS v3_used_fair, ls.bl_new_value, ls.bl_new_qty,
           ${categoryWanted('up', 'notify_sell_targets')} AS wanted
    FROM user_collection uc
    JOIN lego_sets ls ON ls.set_num = uc.set_num
    LEFT JOIN set_valuation_state svn ON svn.set_num = ls.set_num AND svn.condition = 'new_sealed'
    LEFT JOIN set_valuation_state svu ON svu.set_num = ls.set_num AND svu.condition = 'used_complete'
    LEFT JOIN user_prefs up ON up.user_id = uc.user_id
    WHERE uc.sell_target > 0 AND uc.deleted_at IS NULL
  `).all<Record<string, unknown>>();

  const rearm: number[] = [];
  const results: {
    collection_id: number; user_id: string; set_num: string; sell_target: number;
    set_name: string; current_value: number; image_url: string | null;
  }[] = [];
  for (const h of holdings || []) {
    const value = holdingValueForRollout(h, rolloutPercent);
    const target = Number(h.sell_target);
    if (h.sell_target_alerted_at != null) {
      // Re-arm holdings whose value dropped back under their target.
      if (target > value) rearm.push(Number(h.collection_id));
      continue;
    }
    const trusted = h.blended_confidence === 'high' || h.blended_confidence === 'medium'
      || (!(Number(h.blended_value) > 0) && !['formula_bulk', 'local', 'ai'].includes(String(h.valuation_method ?? '')));
    // A switched-off category records nothing (see categoryWanted).
    if (!Number(h.wanted) || !(value > 0) || value < target || !trusted || results.length >= ALERTS_PER_KIND) continue;
    results.push({
      collection_id: Number(h.collection_id), user_id: String(h.user_id), set_num: String(h.set_num),
      sell_target: target, set_name: String(h.set_name ?? h.set_num), current_value: value,
      image_url: h.image_url == null ? null : String(h.image_url),
    });
  }
  if (rearm.length) {
    await env.DB.batch(rearm.map(id => env.DB.prepare('UPDATE user_collection SET sell_target_alerted_at = NULL WHERE id = ?').bind(id)));
  }
  if (!results.length) return { fired: 0 };

  const stmts: D1PreparedStatement[] = [];
  for (const row of results) {
    stmts.push(
      env.DB.prepare(`
        INSERT INTO wishlist_alerts (user_id, set_num, set_name, target_price, current_value, alert_type)
        VALUES (?, ?, ?, ?, ?, 'sell_target')
      `).bind(row.user_id, row.set_num, row.set_name, row.sell_target, row.current_value),
      env.DB.prepare(`UPDATE user_collection SET sell_target_alerted_at=datetime('now') WHERE id=?`).bind(row.collection_id),
    );
  }
  await env.DB.batch(stmts);

  const users = [...new Set(results.map(row => row.user_id))];
  const prefsByUser = await loadAlertPrefs(env, users);
  for (const row of results) {
    const prefs = prefsByUser.get(row.user_id);
    if (!prefs || !wantsAlert(prefs, 'sell') || inQuietHours(prefs)) continue;
    // Actions deep-link straight to the decision: sell options or a new target.
    sendPushToUser(env, row.user_id, JSON.stringify({
      title: `${row.set_name} reached your sell target`,
      body: `Now ${money(row.current_value)} — you set ${money(row.sell_target)}.`,
      url: `#/set/${encodeURIComponent(row.set_num)}/sell`,
      tag: `sell-${row.set_num}`,
      actions: [
        { action: 'sell', title: 'Sell options', url: `#/set/${encodeURIComponent(row.set_num)}/sell` },
        { action: 'target', title: 'Raise target', url: `#/set/${encodeURIComponent(row.set_num)}/target` },
      ],
    })).catch(() => {});
  }
  return { fired: results.length };
}

// Retirement alerts: an owned OR wishlisted set that's still active becomes
// flagged "retiring soon" — a discrete, act-now event (production ending often
// precedes price increases). Deduped against wishlist_alerts itself (the
// inserted row is the 30-day cooldown), so no per-row cooldown column is needed.
async function runRetirementAlerts(env: Env): Promise<{ fired: number }> {
  const { results } = await env.DB.prepare(`
    SELECT u.user_id, ls.set_num, ls.name AS set_name, COALESCE(NULLIF(ls.blended_value, 0), ls.current_value) AS current_value, ls.image_url,
           ls.retail_price, ls.theme, ls.year, ls.pieces, ls.exit_date
    FROM lego_sets ls
    JOIN (
      SELECT user_id, set_num FROM user_collection WHERE deleted_at IS NULL
      UNION
      SELECT user_id, set_num FROM user_wishlist WHERE COALESCE(notify_retiring, 1) = 1
    ) u ON u.set_num = ls.set_num
    LEFT JOIN user_prefs up ON up.user_id = u.user_id
    WHERE ls.retired = 0 AND ls.lego_retiring_soon = 1
      AND COALESCE(ls.lego_availability, '') NOT IN ('coming_soon', 'pre_order')
      AND NOT EXISTS (SELECT 1 FROM upcoming_sets us WHERE us.set_num = ls.set_num)
      AND ${categoryWanted('up', 'notify_retiring')}
      -- Pro head start (everyone during early access): members hear as soon as the flag flips, everyone else
      -- a day later. A flag set before lego_retiring_since existed is NULL.
      AND (? = 1 OR COALESCE(up.is_supporter, 0) = 1 OR ls.lego_retiring_since IS NULL
        OR ls.lego_retiring_since <= datetime('now', '-1 day'))
      AND NOT EXISTS (
        SELECT 1 FROM wishlist_alerts wa
        WHERE wa.user_id = u.user_id AND wa.set_num = ls.set_num
          AND wa.alert_type = 'retiring' AND wa.triggered_at > datetime('now', '-30 days')
      )
    LIMIT ?
  `).bind(earlyAccessPro(env) ? 1 : 0, ALERTS_PER_KIND).all<{ user_id: string; set_num: string; set_name: string; current_value: number | null; image_url: string | null; retail_price: number | null; theme: string | null; year: number | null; pieces: number | null; exit_date: string | null }>();

  if (!results.length) return { fired: 0 };

  const stmts: D1PreparedStatement[] = results.map(row =>
    env.DB.prepare(`
      INSERT INTO wishlist_alerts (user_id, set_num, set_name, target_price, current_value, alert_type)
      VALUES (?, ?, ?, ?, ?, 'retiring')
    `).bind(row.user_id, row.set_num, row.set_name, 0, row.current_value ?? 0),
  );
  await env.DB.batch(stmts);

  const byUser = new Map<string, typeof results>();
  for (const row of results) {
    const arr = byUser.get(row.user_id) ?? [];
    arr.push(row);
    byUser.set(row.user_id, arr);
  }
  const prefsByUser = await loadAlertPrefs(env, [...byUser.keys()]);
  for (const [userId, rows] of byUser) {
    const prefs = prefsByUser.get(userId);
    if (!prefs || !wantsAlert(prefs, 'retiring')) continue;
    const quiet = inQuietHours(prefs);
    for (const row of rows) {
      const cv = Number(row.current_value) || 0;
      if (prefs.email && env.RESEND_API_KEY) {
        const html = alertEmailHTML('retiring', emailSet(row, cv), { exitDate: row.exit_date }, appBaseUrl(env));
        sendAlertEmail(prefs.email, `${row.set_name} is retiring soon`, html, env, userId).catch(() => {});
      }
      if (prefs.discord_webhook_url) {
        sendDiscordAlert(prefs.discord_webhook_url, {
          host: appHost(env),
          title: `Retiring soon: ${row.set_name}`,
          description: `**${row.set_num}** is now flagged as retiring soon${cv > 0 ? ` · current value $${cv.toFixed(2)}` : ''}. Production is ending — a good time to decide buy vs. hold.`,
          color: 0xef4444,
          imageUrl: row.image_url ?? undefined,
          url: appLink(env, `#/set/${encodeURIComponent(row.set_num)}`),
        }).catch(() => {});
      }
      if (!quiet) sendPushToUser(env, row.user_id, JSON.stringify({
        title: `${row.set_name} is retiring soon`,
        body: 'LEGO.com is ending production — a good moment to decide buy or hold.',
        url: setLink(row.set_num),
        tag: `retiring-${row.set_num}`,
        actions: [{ action: 'retiring', title: 'Retiring soon', url: '#/retiring' }],
      })).catch(() => {});
    }
  }

  return { fired: results.length };
}

// Deal / buy-window alerts: a WISHLISTED set whose persisted deal signal is
// 'buy' (cheapest buyable price materially below market) — the same signal
// behind the on-card badge and the catalog deal filter, so all three agree.
// Deduped against wishlist_alerts (alert_type='deal', 30-day cooldown).
async function runDealAlerts(env: Env): Promise<{ fired: number }> {
  const { results } = await env.DB.prepare(`
    SELECT w.user_id, ls.set_num, ls.name AS set_name,
           COALESCE(NULLIF(ls.blended_value, 0), ls.current_value) AS market_value,
           ls.image_url, ls.deal_discount_pct, ls.retail_price, ls.theme, ls.year, ls.pieces
    FROM user_wishlist w
    JOIN lego_sets ls ON ls.set_num = w.set_num
    WHERE ls.deal_signal = 'buy'
      AND COALESCE(w.notify_target, 1) = 1
      AND NOT EXISTS (
        SELECT 1 FROM wishlist_alerts wa
        WHERE wa.user_id = w.user_id AND wa.set_num = ls.set_num
          AND wa.alert_type = 'deal' AND wa.triggered_at > datetime('now', '-30 days')
      )
    LIMIT ?
  `).bind(ALERTS_PER_KIND).all<{ user_id: string; set_num: string; set_name: string; market_value: number | null; image_url: string | null; deal_discount_pct: number | null; retail_price: number | null; theme: string | null; year: number | null; pieces: number | null }>();

  if (!results.length) return { fired: 0 };

  const stmts: D1PreparedStatement[] = results.map(row =>
    env.DB.prepare(`
      INSERT INTO wishlist_alerts (user_id, set_num, set_name, target_price, current_value, alert_type)
      VALUES (?, ?, ?, ?, ?, 'deal')
    `).bind(row.user_id, row.set_num, row.set_name, 0, row.market_value ?? 0),
  );
  await env.DB.batch(stmts);

  const byUser = new Map<string, typeof results>();
  for (const row of results) {
    const arr = byUser.get(row.user_id) ?? [];
    arr.push(row);
    byUser.set(row.user_id, arr);
  }
  const prefsByUser = await loadAlertPrefs(env, [...byUser.keys()]);
  for (const [userId, rows] of byUser) {
    const prefs = prefsByUser.get(userId);
    if (!prefs || !wantsAlert(prefs, 'wishlist')) continue;
    const quiet = inQuietHours(prefs);
    for (const row of rows) {
      const mv = Number(row.market_value) || 0;
      const pct = Number(row.deal_discount_pct);
      const pctStr = Number.isFinite(pct) && pct >= 1 ? `~${Math.round(pct)}% below market` : 'below market';
      if (prefs.email && env.RESEND_API_KEY) {
        const html = alertEmailHTML('deal', emailSet(row, mv), { discountPct: row.deal_discount_pct }, appBaseUrl(env));
        sendAlertEmail(prefs.email, `Buy window: ${row.set_name}`, html, env, userId).catch(() => {});
      }
      if (prefs.discord_webhook_url) {
        sendDiscordAlert(prefs.discord_webhook_url, {
          host: appHost(env),
          title: `Buy window: ${row.set_name}`,
          description: `**${row.set_num}** from your wishlist is available ${pctStr}${mv > 0 ? ` (market value $${mv.toFixed(2)})` : ''}.`,
          color: 0x22c55e,
          imageUrl: row.image_url ?? undefined,
          url: appLink(env, `#/set/${encodeURIComponent(row.set_num)}`),
        }).catch(() => {});
      }
      if (!quiet) sendPushToUser(env, row.user_id, JSON.stringify({
        title: `Buy window: ${row.set_name}`,
        body: `Available ${pctStr} right now.`,
        url: setLink(row.set_num),
        tag: `deal-${row.set_num}`,
        actions: [{ action: 'offers', title: 'Offers', url: setLink(row.set_num) }],
      })).catch(() => {});
    }
  }

  return { fired: results.length };
}

// Pre-order / coming-soon alerts (G2): a WISHLISTED set becomes available to
// pre-order or is flagged coming soon — lock in launch-day availability. Uses
// the lego_availability signal already captured for owned/wishlisted sets (zero
// new scraping). Deduped via wishlist_alerts (alert_type='preorder', 30 days).
async function runPreorderAlerts(env: Env): Promise<{ fired: number }> {
  const { results } = await env.DB.prepare(`
    SELECT w.user_id, ls.set_num, ls.name AS set_name, COALESCE(NULLIF(ls.blended_value, 0), ls.current_value) AS current_value, ls.image_url, ls.lego_availability,
      -- LEGO.com's announced price first, then Brickset's MSRP.
      COALESCE(NULLIF(u.price_usd, 0), NULLIF(ls.brickset_msrp, 0), ls.retail_price) AS retail_price, ls.theme, ls.year, ls.pieces
    FROM user_wishlist w
    JOIN lego_sets ls ON ls.set_num = w.set_num
    LEFT JOIN upcoming_sets u ON u.set_num = ls.set_num
    LEFT JOIN user_prefs up ON up.user_id = w.user_id
    WHERE ls.lego_availability IN ('pre_order', 'coming_soon')
      AND COALESCE(w.notify_stock, 1) = 1
      AND ${categoryWanted('up', 'notify_back_in_stock')}
      AND NOT EXISTS (
        SELECT 1 FROM wishlist_alerts wa
        WHERE wa.user_id = w.user_id AND wa.set_num = ls.set_num
          AND wa.alert_type = 'preorder' AND wa.triggered_at > datetime('now', '-30 days')
      )
    LIMIT ?
  `).bind(ALERTS_PER_KIND).all<{ user_id: string; set_num: string; set_name: string; current_value: number | null; image_url: string | null; lego_availability: string; retail_price: number | null; theme: string | null; year: number | null; pieces: number | null }>();

  if (!results.length) return { fired: 0 };

  const stmts: D1PreparedStatement[] = results.map(row =>
    env.DB.prepare(`
      INSERT INTO wishlist_alerts (user_id, set_num, set_name, target_price, current_value, alert_type)
      VALUES (?, ?, ?, ?, ?, 'preorder')
    `).bind(row.user_id, row.set_num, row.set_name, 0, row.current_value ?? 0),
  );
  await env.DB.batch(stmts);

  const byUser = new Map<string, typeof results>();
  for (const row of results) {
    const arr = byUser.get(row.user_id) ?? [];
    arr.push(row);
    byUser.set(row.user_id, arr);
  }
  const prefsByUser = await loadAlertPrefs(env, [...byUser.keys()]);
  for (const [userId, rows] of byUser) {
    const prefs = prefsByUser.get(userId);
    if (!prefs || !wantsAlert(prefs, 'stock')) continue;
    const quiet = inQuietHours(prefs);
    for (const row of rows) {
      const label = row.lego_availability === 'coming_soon' ? 'coming soon' : 'available to pre-order';
      if (prefs.email && env.RESEND_API_KEY) {
        const html = alertEmailHTML('preorder', emailSet(row, Number(row.current_value) || 0), { availability: row.lego_availability }, appBaseUrl(env));
        sendAlertEmail(prefs.email, `${row.set_name} is ${label}`, html, env, userId).catch(() => {});
      }
      if (prefs.discord_webhook_url) {
        sendDiscordAlert(prefs.discord_webhook_url, {
          host: appHost(env),
          title: `Available soon: ${row.set_name}`,
          description: `**${row.set_num}** from your wishlist is now ${label}. Lock in launch-day availability before it sells out.`,
          color: 0x3b82f6,
          imageUrl: row.image_url ?? undefined,
          url: appLink(env, `#/set/${encodeURIComponent(row.set_num)}`),
        }).catch(() => {});
      }
      if (!quiet) sendPushToUser(env, row.user_id, JSON.stringify({
        title: `${row.set_name} is ${label}`,
        body: 'From your wishlist · LEGO.com',
        url: setLink(row.set_num),
        tag: `stock-${row.set_num}`,
      })).catch(() => {});
    }
  }

  return { fired: results.length };
}
