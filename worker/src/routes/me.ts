import { Hono } from 'hono';
import { deleteTrainingPhotos } from '../lib/training-scan-photos';
import { SALES_CTE } from '../lib/realized-sales';
import { requireMember } from '../auth';
import { appLink } from '../lib/app-url';
import type { Env, Variables } from '../types';
import { hashPin, verifyPin } from '../lib/kids-xp';
import { holdingValueForRollout } from '../lib/market-sources';
import { holdingBasisColumns } from '../lib/holding-basis';
import { leaveHousehold } from './family';
import { hasProAccess } from '../lib/early-access';
import { touchAiTrial } from '../lib/ai-access';

const app = new Hono<{ Bindings: Env; Variables: Variables }>();

const ADJECTIVES = ['Cosmic','Neon','Golden','Stellar','Atomic','Crystal','Lunar','Solar','Turbo','Hyper','Electric','Phantom','Vivid','Arctic','Blazing'];
const NOUNS = ['Builder','Architect','Vault','Collector','Master','Ranger','Knight','Scout','Pilot','Explorer','Curator','Engineer','Maker','Wizard','Legend'];

function fnv32(str: string) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = (h * 0x01000193) >>> 0; }
  return h;
}

function seedName(userId: string) {
  const h1 = fnv32(userId);
  const h2 = fnv32(userId + '|2');
  return ADJECTIVES[h1 % ADJECTIVES.length] + ' ' + NOUNS[h2 % NOUNS.length];
}

app.use('*', requireMember);

// ---- Notification preferences (Notifications screen) ----------------------
// Category switches are nullable: NULL inherits notify_price_drops, the
// original master switch, so a user who paused alerts before this screen
// existed stays paused until they choose otherwise.
const NOTIFY_CATEGORY_COLS = ['notify_sell_targets', 'notify_big_moves', 'notify_retiring', 'notify_back_in_stock'] as const;
type NotificationPrefsPatch = Partial<Record<typeof NOTIFY_CATEGORY_COLS[number] | 'quiet_hours', boolean>>
  & { quiet_start?: number; quiet_end?: number; timezone?: string | null; email_alerts?: boolean };

function notificationPrefsOut(p: Record<string, unknown>) {
  const master = p.notify_price_drops !== 0;
  const out: Record<string, unknown> = {};
  for (const col of NOTIFY_CATEGORY_COLS) out[col] = p[col] == null ? master : p[col] !== 0;
  const hour = (v: unknown, fallback: number) => {
    const n = Number(v);
    return Number.isInteger(n) && n >= 0 && n <= 23 ? n : fallback;
  };
  out.quiet_hours = p.quiet_hours === 1;
  out.quiet_start = hour(p.quiet_start, 22);
  out.quiet_end = hour(p.quiet_end, 8);
  out.timezone = (p.timezone as string | null) ?? null;
  // Master switch for every alert and digest EMAIL (push and Discord keep their
  // own switches). The one-click unsubscribe link in each email turns it off.
  out.email_alerts = p.email_off_at == null;
  return out;
}

export function isValidTimeZone(tz: string): boolean {
  if (!tz || tz.length > 64) return false;
  try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return true; } catch { return false; }
}

function parseNotificationPrefs(body: NotificationPrefsPatch): { values: Record<string, number | string | null> } | { error: string } {
  const values: Record<string, number | string | null> = {};
  for (const col of [...NOTIFY_CATEGORY_COLS, 'quiet_hours'] as const) {
    const v = body[col];
    if (v === undefined) continue;
    if (typeof v !== 'boolean') return { error: `${col} must be a boolean` };
    values[col] = v ? 1 : 0;
  }
  for (const col of ['quiet_start', 'quiet_end'] as const) {
    const v = body[col];
    if (v === undefined) continue;
    if (!Number.isInteger(v) || v < 0 || v > 23) return { error: `${col} must be an hour 0-23` };
    values[col] = v;
  }
  if (body.timezone !== undefined) {
    if (body.timezone !== null && !isValidTimeZone(String(body.timezone))) return { error: 'timezone must be an IANA time zone' };
    values.timezone = body.timezone;
  }
  if (body.email_alerts !== undefined) {
    if (typeof body.email_alerts !== 'boolean') return { error: 'email_alerts must be a boolean' };
    values.email_off_at = body.email_alerts ? null : new Date().toISOString();
  }
  return { values };
}

app.get('/', async (c) => {
  const userId = c.get('userId');
  const userEmail = c.get('userEmail');
  const db = c.env.DB;

  const [prefs, holdings, kidsBadgesRows, aiTrial] = await Promise.all([
    // Explicit projection (not SELECT *): only the columns this response reads.
    // Deliberately excludes google_refresh_token / google_spreadsheet_id (OAuth
    // credentials) and other columns the client never needs.
    db.prepare(
      `SELECT display_name, handle, is_public, expose_public_value, currency, retail_market,
              notify_price_drops, notify_weekly_digest, discord_webhook_url, brickset_user_hash, rebrickable_user_token, email, is_supporter,
              notify_sell_targets, notify_big_moves, notify_retiring, notify_back_in_stock,
              quiet_hours, quiet_start, quiet_end, timezone, email_off_at, contribute_community_comps, training_photos,
              kids_pin_hash, kids_xp, kids_level
       FROM user_prefs WHERE user_id=?`
    ).bind(userId).first<Record<string, unknown>>(),
    db.prepare(`
      SELECT uc.set_num, uc.condition, uc.quantity, uc.purchase_price,
             s.current_value, s.blended_value, s.used_value,
             s.ebay_used_value, s.pc_new_value, s.pc_complete_value,
             svn.fair_value AS v3_new_fair, svu.fair_value AS v3_used_fair, ${holdingBasisColumns('s')}, s.bl_new_value, s.bl_new_qty
      FROM user_collection uc
      JOIN lego_sets s ON s.set_num = uc.set_num
      LEFT JOIN set_valuation_state svn ON svn.set_num=s.set_num AND svn.condition='new_sealed'
      LEFT JOIN set_valuation_state svu ON svu.set_num=s.set_num AND svu.condition='used_complete'
      WHERE uc.user_id=? AND uc.deleted_at IS NULL
    `).bind(userId).all<Record<string, unknown>>(),
    db.prepare('SELECT badge_slug FROM kids_badges WHERE user_id=?')
      .bind(userId).all<{ badge_slug: string }>(),
    // Start the AI trial clock the first time the account loads its profile
    // (idempotent). Before, it started only on the first paid-AI call, so most
    // accounts (barcode / OCR / Brickognize scans never reach it) showed
    // "14 days left" forever.
    touchAiTrial(c.env, userId),
  ]);
  const rolloutPercent = Number(c.env.PRICING_V3_READ_PERCENT || 0);
  const holdingRows = holdings.results || [];
  const stats = holdingRows.reduce<{ set_count: number; total_value: number; total_paid: number }>((total, row) => {
    const quantity = Number(row.quantity || 1);
    total.total_value += holdingValueForRollout(row, rolloutPercent) * quantity;
    total.total_paid += Number(row.purchase_price || 0) * quantity;
    total.set_count += 1;
    return total;
  }, { set_count: 0, total_value: 0, total_paid: 0 });

  // Persist email from JWT claim on first encounter (no-op if already stored)
  if (userEmail && !prefs?.email) {
    c.executionCtx.waitUntil(
      db.prepare(`INSERT INTO user_prefs (user_id, email, updated_at) VALUES (?, ?, datetime('now'))
        ON CONFLICT (user_id) DO UPDATE SET email = COALESCE(user_prefs.email, excluded.email), updated_at = datetime('now')`)
        .bind(userId, userEmail).run().catch(() => {})
    );
  }

  const p = prefs || {};
  const ebayConfigured = !!(
    c.env.EBAY_APP_ID &&
    c.env.EBAY_CLIENT_SECRET &&
    !c.env.EBAY_APP_ID.includes('dummy') &&
    !c.env.EBAY_CLIENT_SECRET.includes('dummy')
  );
  const bricklinkConfigured = !!(
    c.env.BRICKLINK_CONSUMER_KEY &&
    !c.env.BRICKLINK_CONSUMER_KEY.includes('dummy')
  );
  const brickeconomyConfigured = !!(
    c.env.BRICKECONOMY_API_KEY &&
    !c.env.BRICKECONOMY_API_KEY.includes('dummy')
  );
  return c.json({
    display_name: (p.display_name as string) || seedName(userId),
    handle: (p.handle as string | null) ?? null,
    is_public: p.is_public ? true : false,
    expose_public_value: p.expose_public_value !== 0,
    currency: (p.currency as string) || 'USD',
    retail_market: (p.retail_market as string) || 'FR',
    notify_price_drops: p.notify_price_drops !== 0,
    notify_weekly_digest: p.notify_weekly_digest === 1,
    // Opt-in only: purchase/sale prices feed the k>=5 community medians.
    contribute_community_comps: p.contribute_community_comps === 1,
    // Opt-in only: photo scans kept to train the scan model (deleteTrainingPhotos on off).
    training_photos: p.training_photos === 1,
    ...notificationPrefsOut(p),
    ebay_configured: ebayConfigured,
    bricklink_configured: bricklinkConfigured,
    brickeconomy_configured: brickeconomyConfigured,
    is_admin: userId === c.env.ADMIN_USER_ID,
    discord_webhook_url: (p.discord_webhook_url as string | null) ?? null,
    // The address alert emails go to (the user's own; shown on Notifications).
    email: (p.email as string | null) ?? userEmail ?? null,
    brickset_connected: !!(p.brickset_user_hash),
    rebrickable_connected: !!(p.rebrickable_user_token),
    is_supporter: p.is_supporter === 1,
    // Pro features unlocked (paid, or everyone during early access). The app
    // gates features on this and keeps is_supporter for paid-only cosmetics.
    pro_access: hasProAccess(c.env, p.is_supporter === 1),
    early_access_pro: hasProAccess(c.env, false),
    // BYOK-first AI: the shared-key trial for this account (lib/ai-access.ts).
    ai_trial: aiTrial,
    has_kids_pin: !!(p.kids_pin_hash),
    kids_xp: Number(p.kids_xp ?? 0),
    kids_level: Number(p.kids_level ?? 1),
    kids_badges: (kidsBadgesRows.results ?? []).map(r => r.badge_slug),
    portfolio_stats: {
      set_count: Number(stats?.set_count ?? 0),
      total_value: Number(stats?.total_value ?? 0),
      total_paid: Number(stats?.total_paid ?? 0),
    },
  });
});

app.patch('/', async (c) => {
  const userId = c.get('userId');
  const body = await c.req.json<{
    display_name?: string; currency?: string; retail_market?: string; notify_price_drops?: boolean;
    notify_weekly_digest?: boolean;
    handle?: string; is_public?: boolean; expose_public_value?: boolean;
    discord_webhook_url?: string | null;
    contribute_community_comps?: boolean;
    training_photos?: boolean;
  } & NotificationPrefsPatch>();
  const { display_name, currency, retail_market, notify_price_drops, notify_weekly_digest, handle, is_public, expose_public_value, discord_webhook_url } = body;
  if (display_name && display_name.length > 40) return c.json({ error: 'display_name max 40 chars' }, 400);
  if (display_name !== undefined && display_name !== null && !String(display_name).trim()) {
    return c.json({ error: 'Display name cannot be empty' }, 400);
  }
  // Whitelist currency (mirrors CURRENCY_SYMBOLS in public/js/utils.js) — it
  // was previously stored verbatim, so any string could persist unbounded.
  const CURRENCIES = ['USD', 'GBP', 'EUR', 'CAD', 'AUD'];
  if (currency !== undefined && !CURRENCIES.includes(String(currency))) {
    return c.json({ error: `currency must be one of ${CURRENCIES.join(', ')}` }, 400);
  }
  const RETAIL_MARKETS = ['FR', 'US', 'GB', 'DE', 'CA', 'AU', 'NL'];
  if (retail_market !== undefined && !RETAIL_MARKETS.includes(String(retail_market).toUpperCase())) {
    return c.json({ error: `retail_market must be one of ${RETAIL_MARKETS.join(', ')}` }, 400);
  }

  if (handle !== undefined) {
    if (!/^[a-zA-Z0-9-]{3,30}$/.test(handle)) {
      return c.json({ error: 'handle must be 3-30 alphanumeric characters or hyphens' }, 400);
    }
    const existing = await c.env.DB.prepare(
      'SELECT user_id FROM user_prefs WHERE handle=? AND user_id != ?'
    ).bind(handle, userId).first();
    if (existing) return c.json({ error: 'handle already taken' }, 409);
  }

  // Validate Discord webhook URL if provided
  if (discord_webhook_url && !/^https:\/\/discord(app)?\.com\/api\/webhooks\//.test(discord_webhook_url)) {
    return c.json({ error: 'discord_webhook_url must be a valid Discord webhook URL' }, 400);
  }

  const notifyPatch = parseNotificationPrefs(body);
  if ('error' in notifyPatch) return c.json({ error: notifyPatch.error }, 400);

  const epv = expose_public_value != null ? (expose_public_value ? 1 : 0) : 1;
  await c.env.DB.prepare(`
    INSERT INTO user_prefs (user_id, display_name, currency, retail_market, notify_price_drops, notify_weekly_digest, handle, is_public, expose_public_value, discord_webhook_url, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
    ON CONFLICT (user_id) DO UPDATE SET
      display_name = COALESCE(?, user_prefs.display_name),
      currency = COALESCE(?, user_prefs.currency),
      retail_market = COALESCE(?, user_prefs.retail_market),
      notify_price_drops = COALESCE(?, user_prefs.notify_price_drops),
      notify_weekly_digest = COALESCE(?, user_prefs.notify_weekly_digest),
      handle = COALESCE(?, user_prefs.handle),
      is_public = COALESCE(?, user_prefs.is_public),
      expose_public_value = COALESCE(?, user_prefs.expose_public_value),
      discord_webhook_url = CASE WHEN ? IS NOT NULL THEN ? ELSE user_prefs.discord_webhook_url END,
      updated_at = datetime('now')
  `).bind(
    userId,
    typeof display_name === 'string' ? display_name.trim() : (display_name ?? null),
    currency ?? 'USD',
    retail_market?.toUpperCase() ?? 'FR',
    notify_price_drops != null ? (notify_price_drops ? 1 : 0) : 1,
    notify_weekly_digest != null ? (notify_weekly_digest ? 1 : 0) : 0,
    handle ?? null,
    is_public != null ? (is_public ? 1 : 0) : 0,
    epv,
    discord_webhook_url !== undefined ? (discord_webhook_url || null) : null,
    typeof display_name === 'string' ? display_name.trim() : (display_name ?? null),
    currency ?? null,
    retail_market?.toUpperCase() ?? null,
    notify_price_drops != null ? (notify_price_drops ? 1 : 0) : null,
    notify_weekly_digest != null ? (notify_weekly_digest ? 1 : 0) : null,
    handle ?? null,
    is_public != null ? (is_public ? 1 : 0) : null,
    expose_public_value != null ? (expose_public_value ? 1 : 0) : null,
    discord_webhook_url !== undefined ? 1 : null,
    discord_webhook_url !== undefined ? (discord_webhook_url || null) : null,
  ).run();
  // Alert categories / quiet hours: the upsert above guarantees the row, so a
  // plain UPDATE of just the provided columns is enough.
  if (typeof body.contribute_community_comps === 'boolean') {
    await c.env.DB.prepare(
      `UPDATE user_prefs SET contribute_community_comps = ?, updated_at = datetime('now') WHERE user_id = ?`,
    ).bind(body.contribute_community_comps ? 1 : 0, userId).run();
  }
  if (typeof body.training_photos === 'boolean') {
    await c.env.DB.prepare(
      `UPDATE user_prefs SET training_photos = ?, updated_at = datetime('now') WHERE user_id = ?`,
    ).bind(body.training_photos ? 1 : 0, userId).run();
    // Switching it off also deletes everything already shared.
    if (!body.training_photos) await deleteTrainingPhotos(c.env, userId);
  }
  const cols = Object.keys(notifyPatch.values);
  if (cols.length) {
    await c.env.DB.prepare(
      `UPDATE user_prefs SET ${cols.map(col => `${col} = ?`).join(', ')}, updated_at = datetime('now') WHERE user_id = ?`,
    ).bind(...cols.map(col => notifyPatch.values[col]), userId).run();
  }
  return c.json({ ok: true });
});

// Every D1 table keyed by the authenticated user. Deleting a user wipes each of
// these WHERE user_id = them. Rows they merely *reviewed* (reviewer_id on
// set_photos/set_reviews/set_contributions) belong to other users and are left
// intact. Catalog tables (lego_sets, minifigs, …) and global tables
// (integration_health, *_keys) are never user-scoped, so they're untouched.
export const USER_SCOPED_TABLES = [
  'user_collection',
  'holding_copies',
  'realized_sales',
  'user_minifigs',
  'user_subcollections',
  'user_wishlist',
  'wishlist_alerts',
  'user_missing_parts',
  'user_build_cache',
  'user_showcase',
  'kids_badges',
  'kids_set_marks',
  'kids_game_plays',
  'portfolio_snapshots',
  'push_subscriptions',
  'native_push_tokens',
  'oauth_sessions',
  'oauth_states',
  'rate_limits',
  'set_photos',
  'set_reviews',
  'set_contributions',
  'collection_stories',
  'price_guesses',
  'scan_requests',
  'scan_quota_reservations',
  'training_scan_photos',
  'app_feedback',
  'advisor_feedback',
  'ai_trials',
  'user_prefs',
];

// R2 prefixes that hold only this user's objects: collection photos, story
// photos and the weekly collection backups (jobs/collection-backups.ts).
export const userR2Prefixes = (userId: string) => [`${userId}/`, `stories/${userId}/`, `backups/${userId}/`, `training/scans/${userId}/`];

// DELETE /api/me — permanently delete the account and everything we hold about
// the user. Required by both stores (Apple App Store Guideline 5.1.1(v) and
// Google Play's account-deletion policy): a signed-in user must be able to
// erase their account + data from inside the app.
//
// Order: (1) delete their uploaded photos from R2, (2) purge every user-scoped
// D1 table in one atomic batch, (3) if a Supabase service-role key is
// configured, delete the auth identity itself. Steps 1 and 3 are best-effort so
// a transient failure there never leaves the D1 data half-deleted.
app.delete('/', async (c) => {
  const userId = c.get('userId');
  const db = c.env.DB;

  // Require an explicit confirmation token so a stray/forged DELETE can't wipe
  // an account. The client sends { confirm: "DELETE" } after the user types it.
  const body = await c.req.json<{ confirm?: string }>().catch(() => ({}) as { confirm?: string });
  if (body?.confirm !== 'DELETE') {
    return c.json({ error: 'confirmation required' }, 400);
  }

  // 1) Remove the user's uploaded set photos from R2 (best-effort).
  if (c.env.PHOTO_BUCKET) {
    try {
      const photos = await db
        .prepare('SELECT r2_key FROM set_photos WHERE user_id=?')
        .bind(userId)
        .all<{ r2_key: string }>();
      await Promise.all(
        (photos.results ?? []).map((p) =>
          p.r2_key ? c.env.PHOTO_BUCKET!.delete(p.r2_key).catch(() => {}) : Promise.resolve(),
        ),
      );
      // Collection photos, story photos and backups live under per-user
      // prefixes rather than in a table, so list and delete them too.
      const bucket = c.env.PHOTO_BUCKET;
      if (typeof bucket.list === 'function') {
        for (const prefix of userR2Prefixes(userId)) {
          let cursor: string | undefined;
          do {
            const page = await bucket.list({ prefix, cursor });
            if (page.objects.length) await bucket.delete(page.objects.map((o) => o.key)).catch(() => {});
            cursor = page.truncated ? page.cursor : undefined;
          } while (cursor);
        }
      }
    } catch {
      // Non-fatal: proceed with the D1 purge even if photo cleanup fails.
    }
  }

  // Family vault: hand an owned household to the next member (or close it),
  // and drop swap requests the user sent or received. Neither table is keyed
  // by user_id alone, so they are not in USER_SCOPED_TABLES.
  await leaveHousehold(db, userId);
  await db.batch([
    db.prepare('DELETE FROM swap_messages WHERE swap_id IN (SELECT id FROM swap_requests WHERE from_user=? OR to_user=?)').bind(userId, userId),
    db.prepare('DELETE FROM swap_requests WHERE from_user=? OR to_user=?').bind(userId, userId),
    db.prepare('DELETE FROM swap_blocks WHERE user_id=? OR other_user=?').bind(userId, userId),
    // Purchase amounts stay for the books, without the person.
    db.prepare('UPDATE partner_revenue_events SET user_id=NULL WHERE user_id=?').bind(userId),
  ]);

  // 2) Purge every user-scoped table in a single atomic batch.
  await db.batch(
    USER_SCOPED_TABLES.map((t) => db.prepare(`DELETE FROM ${t} WHERE user_id=?`).bind(userId)),
  );

  // 3) Delete the Supabase auth identity when a service-role key is available.
  //    Without it the data is gone but the login stub survives; the client still
  //    signs the user out either way.
  let authDeleted = false;
  const serviceKey = c.env.SUPABASE_SERVICE_ROLE_KEY;
  if (serviceKey && c.env.SUPABASE_URL) {
    try {
      const resp = await fetch(`${c.env.SUPABASE_URL}/auth/v1/admin/users/${userId}`, {
        method: 'DELETE',
        headers: { apikey: serviceKey, Authorization: `Bearer ${serviceKey}` },
      });
      authDeleted = resp.ok;
    } catch {
      // Non-fatal: data is already purged; the auth stub can be cleaned up later.
    }
  }

  // The promise is that the whole account goes. If the sign-in identity (their
  // email, at Supabase) is still there, tell the admin so it gets removed by hand.
  if (!authDeleted) {
    await db.prepare(
      `INSERT INTO app_feedback (user_id, message, screen) VALUES ('system', ?, 'account-deletion')`,
    ).bind(`Account data deleted, but the Supabase sign-in identity ${userId} was not. Remove it in Supabase > Authentication > Users.`)
      .run().catch(() => {});
  }

  return c.json({ ok: true, auth_deleted: authDeleted });
});

// POST /api/me/kids-pin/set — set or change the 4-digit kids PIN
app.post('/kids-pin/set', async (c) => {
  const { pin, current_pin } = await c.req.json<{ pin: string; current_pin?: string }>();
  if (!pin || !/^\d{4}$/.test(pin)) {
    return c.json({ error: 'PIN must be exactly 4 digits' }, 400);
  }
  const userId = c.get('userId');
  const row = await c.env.DB.prepare(
    'SELECT kids_pin_hash FROM user_prefs WHERE user_id=?'
  ).bind(userId).first<{ kids_pin_hash: string | null }>();

  if (row?.kids_pin_hash) {
    if (!(await verifyPin(String(current_pin ?? ''), row.kids_pin_hash))) {
      return c.json({ error: 'Current PIN incorrect' }, 403);
    }
  }

  const hash = await hashPin(pin);
  await c.env.DB.prepare(
    `INSERT INTO user_prefs (user_id, kids_pin_hash, updated_at) VALUES (?,?,datetime('now'))
     ON CONFLICT(user_id) DO UPDATE SET kids_pin_hash=excluded.kids_pin_hash, updated_at=excluded.updated_at`
  ).bind(userId, hash).run();
  return c.json({ ok: true });
});

// POST /api/me/kids-pin/verify — check PIN, returns { ok }
app.post('/kids-pin/verify', async (c) => {
  const { pin } = await c.req.json<{ pin: string }>();
  const userId = c.get('userId');
  // A four-digit PIN has only 10,000 possibilities. Keep verification behind
  // an atomic window so a stolen member session cannot brute-force the parent
  // gate or turn PBKDF2 verification into an unbounded CPU endpoint.
  const windowMs = 15 * 60 * 1000;
  const windowStart = new Date(Math.floor(Date.now() / windowMs) * windowMs).toISOString();
  const rate = await c.env.DB.prepare(`
    INSERT INTO rate_limits (user_id, endpoint, window_start, hit_count)
    VALUES (?, 'kids_pin_verify', ?, 1)
    ON CONFLICT (user_id, endpoint, window_start)
    DO UPDATE SET hit_count = rate_limits.hit_count + 1
    RETURNING hit_count
  `).bind(userId, windowStart).first<{ hit_count: number }>();
  if ((rate?.hit_count || 0) > 10) {
    // Say exactly how long the lock lasts: the window is fixed, so it can be
    // one minute or fifteen (deep-testing BUG-014: parents thought the PIN broke).
    const retryAfter = Math.max(1, Math.ceil((Date.parse(windowStart) + windowMs - Date.now()) / 1000));
    const minutes = Math.ceil(retryAfter / 60);
    c.header('Retry-After', String(retryAfter));
    return c.json({
      error: `Too many wrong PINs. Kids Mode is locked for ${minutes} more minute${minutes === 1 ? '' : 's'}, then try again.`,
      code: 'pin_locked', retry_after: retryAfter,
    }, 429);
  }
  const row = await c.env.DB.prepare(
    'SELECT kids_pin_hash FROM user_prefs WHERE user_id=?'
  ).bind(userId).first<{ kids_pin_hash: string | null }>();
  if (!row?.kids_pin_hash) return c.json({ ok: false, error: 'no_pin' }, 400);
  const ok = await verifyPin(String(pin ?? ''), row.kids_pin_hash);
  if (ok) {
    await c.env.DB.prepare(
      "DELETE FROM rate_limits WHERE user_id=? AND endpoint='kids_pin_verify'"
    ).bind(userId).run().catch(() => {});
  }
  return c.json({ ok });
});

// DELETE /api/me/kids-pin — remove PIN (requires current_pin)
app.delete('/kids-pin', async (c) => {
  const { pin } = await c.req.json<{ pin: string }>();
  const userId = c.get('userId');
  const row = await c.env.DB.prepare(
    'SELECT kids_pin_hash FROM user_prefs WHERE user_id=?'
  ).bind(userId).first<{ kids_pin_hash: string | null }>();
  if (!row?.kids_pin_hash) return c.json({ error: 'no_pin' }, 400);
  if (!(await verifyPin(String(pin ?? ''), row.kids_pin_hash))) {
    return c.json({ error: 'PIN incorrect' }, 403);
  }
  await c.env.DB.prepare(
    "UPDATE user_prefs SET kids_pin_hash=NULL, updated_at=datetime('now') WHERE user_id=?"
  ).bind(userId).run();
  return c.json({ ok: true });
});

// --- Insurance report (Pro) --------------------------------------------------
// A printable valuation document for home/contents insurance: every owned set
// with its purchase data and current market value + confidence + as-of date,
// totals, and the methodology reference. Server-composed self-contained HTML;
// the client saves/prints it to PDF. Pro-gated: this is the product's derived
// valuation work, not the user's own entered data (which always exports free).

const escapeHtmlS = (s: unknown): string =>
  String(s ?? '').replace(/[&<>"]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[ch] as string));

app.get('/insurance-report', async (c) => {
  const userId = c.get('userId');
  const pref = await c.env.DB.prepare(
    'SELECT is_supporter, display_name, handle FROM user_prefs WHERE user_id=?'
  ).bind(userId).first<{ is_supporter: number; display_name: string | null; handle: string | null }>().catch(() => null);
  if (!hasProAccess(c.env, pref?.is_supporter)) return c.json({ error: 'The insurance report is a Pro feature' }, 403);

  const { results } = await c.env.DB.prepare(`
    SELECT uc.set_num, uc.quantity, uc.condition, uc.purchase_price, uc.purchased_at,
           s.name, s.theme, s.year,
           COALESCE(NULLIF(s.blended_value, 0), s.current_value) AS value,
           s.blended_confidence, s.cached_at
    FROM user_collection uc
    JOIN lego_sets s ON s.set_num = uc.set_num
    WHERE uc.user_id = ? AND uc.deleted_at IS NULL
    ORDER BY value DESC NULLS LAST
  `).bind(userId).all<Record<string, unknown>>();
  if (!results.length) return c.json({ error: 'No sets in your vault yet' }, 400);

  const num = (v: unknown) => { const n = Number(v); return Number.isFinite(n) ? n : 0; };
  const money = (v: unknown) => `$${num(v).toFixed(2)}`;
  const totalValue = results.reduce((sum, r) => sum + num(r.value) * Math.max(1, num(r.quantity)), 0);
  const totalPaid = results.reduce((sum, r) => sum + num(r.purchase_price) * Math.max(1, num(r.quantity)), 0);
  const today = new Date().toISOString().slice(0, 10);
  const owner = escapeHtmlS(pref?.display_name || pref?.handle || 'BricksVault collector');
  const conf = (v: unknown) => ({ high: 'Verified market price', medium: 'Market estimate', low: 'Low-confidence estimate' })[String(v || '')] || 'Estimate';

  const rows = results.map((r) => `
    <tr>
      <td class="mono">${escapeHtmlS(r.set_num)}</td>
      <td>${escapeHtmlS(r.name)}<div class="sub">${escapeHtmlS(r.theme || '')}${r.year ? ` · ${escapeHtmlS(r.year)}` : ''}</div></td>
      <td>${escapeHtmlS(String(r.condition || 'new').replace('_', ' '))}</td>
      <td class="num">${Math.max(1, num(r.quantity))}</td>
      <td class="num">${r.purchase_price != null ? money(r.purchase_price) : '—'}</td>
      <td class="num"><strong>${num(r.value) > 0 ? money(r.value) : '—'}</strong><div class="sub">${conf(r.blended_confidence)}</div></td>
    </tr>`).join('');

  const html = `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><title>BricksVault insurance report — ${today}</title>
<style>
  body { font-family: -apple-system, "Segoe UI", Roboto, sans-serif; color: #26231d; margin: 32px; }
  h1 { font-family: Georgia, serif; font-size: 24px; margin: 0 0 4px; }
  .meta { color: #6b6455; font-size: 13px; margin-bottom: 20px; }
  table { border-collapse: collapse; width: 100%; font-size: 13px; }
  th, td { text-align: left; padding: 7px 9px; border-bottom: 1px solid #e3ddcf; vertical-align: top; }
  th { font-size: 11px; text-transform: uppercase; letter-spacing: .05em; color: #6b6455; }
  td.num, th.num { text-align: right; }
  .mono { font-family: ui-monospace, monospace; font-size: 12px; }
  .sub { color: #6b6455; font-size: 11px; }
  .totals { margin-top: 16px; font-size: 15px; }
  .totals strong { font-size: 18px; }
  footer { margin-top: 28px; padding-top: 12px; border-top: 1px solid #e3ddcf; color: #6b6455; font-size: 11px; line-height: 1.5; }
  @media print { body { margin: 12mm; } }
</style></head><body>
  <h1>LEGO collection valuation report</h1>
  <div class="meta">Prepared for ${owner} · Generated ${today} · ${results.length} sets · BricksVault</div>
  <table>
    <thead><tr><th>Set</th><th>Name</th><th>Condition</th><th class="num">Qty</th><th class="num">Paid</th><th class="num">Market value</th></tr></thead>
    <tbody>${rows}</tbody>
  </table>
  <div class="totals">
    Total purchase cost: ${money(totalPaid)}<br>
    Total current market value: <strong>${money(totalValue)}</strong>
  </div>
  <footer>
    Values are USD market valuations computed by BricksVault from verified sold
    prices across independent marketplaces, with per-set confidence as shown.
    Methodology: ${appLink(c.env, '/methodology.html')} · This report
    reflects market conditions on the generation date and is provided for
    insurance documentation purposes; it is not a certified appraisal.
  </footer>
</body></html>`;
  return c.html(html);
});

// --- Collection backups ("never lose a brick") -------------------------------
// Weekly snapshots are written by jobs/collection-backups.ts to R2 under
// backups/{user_id}/{date}.json. These endpoints are strictly scoped to the
// authenticated user: the object key is always built from the session user id,
// never from a client-supplied path.

const BACKUP_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

app.get('/backups', async (c) => {
  const userId = c.get('userId');
  if (!c.env.PHOTO_BUCKET) return c.json({ error: 'Backups not configured' }, 503);
  const listing = await c.env.PHOTO_BUCKET.list({ prefix: `backups/${userId}/` }).catch(() => null);
  const dates = (listing?.objects ?? [])
    .map((o) => o.key.slice(o.key.lastIndexOf('/') + 1).replace(/\.json$/, ''))
    .filter((d) => BACKUP_DATE_RE.test(d))
    .sort()
    .reverse();
  return c.json({ backups: dates });
});

app.get('/backups/:date', async (c) => {
  const userId = c.get('userId');
  const date = c.req.param('date');
  if (!BACKUP_DATE_RE.test(date)) return c.json({ error: 'bad date' }, 400);
  if (!c.env.PHOTO_BUCKET) return c.json({ error: 'Backups not configured' }, 503);
  const obj = await c.env.PHOTO_BUCKET.get(`backups/${userId}/${date}.json`).catch(() => null);
  if (!obj) return c.json({ error: 'Backup not found' }, 404);
  return new Response(obj.body, {
    headers: {
      'Content-Type': 'application/json',
      'Content-Disposition': `attachment; filename="bricksvault-backup-${date}.json"`,
    },
  });
});

app.post('/backups/:date/restore', async (c) => {
  const userId = c.get('userId');
  const date = c.req.param('date');
  if (!BACKUP_DATE_RE.test(date)) return c.json({ error: 'bad date' }, 400);
  if (!c.env.PHOTO_BUCKET) return c.json({ error: 'Backups not configured' }, 503);
  const obj = await c.env.PHOTO_BUCKET.get(`backups/${userId}/${date}.json`).catch(() => null);
  if (!obj) return c.json({ error: 'Backup not found' }, 404);
  let snapshot: { rows?: Array<Record<string, unknown>> };
  try { snapshot = JSON.parse(await obj.text()); } catch { return c.json({ error: 'Backup unreadable' }, 500); }
  const rows = Array.isArray(snapshot.rows) ? snapshot.rows.slice(0, 2000) : [];
  if (!rows.length) return c.json({ error: 'Backup empty' }, 400);

  // Merge, never destroy: every snapshot row is upserted to its snapshot state
  // (including deleted_at as it was, so restore can un-delete). Sets added
  // AFTER the snapshot are left untouched.
  const stmts = rows
    .filter((r) => typeof r.set_num === 'string' && r.set_num)
    .map((r) => c.env.DB.prepare(`
      INSERT INTO user_collection (
        user_id, set_num, quantity, condition, purchase_price, notes,
        purchased_at, deleted_at, storage_location, acquisition_source,
        is_complete, missing_pieces, custom_image_url, sold_price, sold_at,
        sold_fees, sell_target, last_modified
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
      ON CONFLICT (user_id, set_num) DO UPDATE SET
        quantity=excluded.quantity, condition=excluded.condition,
        purchase_price=excluded.purchase_price, notes=excluded.notes,
        purchased_at=excluded.purchased_at, deleted_at=excluded.deleted_at,
        storage_location=excluded.storage_location,
        acquisition_source=excluded.acquisition_source,
        is_complete=excluded.is_complete, missing_pieces=excluded.missing_pieces,
        custom_image_url=excluded.custom_image_url,
        sold_price=excluded.sold_price, sold_at=excluded.sold_at,
        sold_fees=excluded.sold_fees, sell_target=excluded.sell_target,
        last_modified=datetime('now')
    `).bind(
      userId, r.set_num, r.quantity ?? 1, r.condition ?? 'new',
      r.purchase_price ?? null, r.notes ?? null, r.purchased_at ?? null,
      r.deleted_at ?? null, r.storage_location ?? null,
      r.acquisition_source ?? null, r.is_complete ?? 1, r.missing_pieces ?? 0,
      r.custom_image_url ?? null, r.sold_price ?? null, r.sold_at ?? null,
      r.sold_fees ?? null, r.sell_target ?? null,
    ));
  for (let i = 0; i < stmts.length; i += 90) await c.env.DB.batch(stmts.slice(i, i + 90));
  return c.json({ ok: true, restored: stmts.length, date });
});

// GET /api/me/wrapped?year=YYYY — "Brick Wrapped": the collector's year in
// numbers, aggregated fresh from their own rows (no new storage). Defaults to
// the current year; sold sets count toward the year they sold.
app.get('/wrapped', async (c) => {
  const userId = c.get('userId');
  const now = new Date();
  const yearParam = parseInt(c.req.query('year') || '', 10);
  const year = yearParam >= 2000 && yearParam <= now.getUTCFullYear() ? yearParam : now.getUTCFullYear();
  const y0 = `${year}-01-01`;
  const y1 = `${year + 1}-01-01`;

  const added = await c.env.DB.prepare(`
    SELECT COUNT(*) AS sets_added, COALESCE(SUM(purchase_price), 0) AS invested,
           COALESCE(SUM(s.pieces * COALESCE(uc.quantity, 1)), 0) AS pieces_added
    FROM user_collection uc JOIN lego_sets s ON s.set_num = uc.set_num
    WHERE uc.user_id=? AND uc.added_at >= ? AND uc.added_at < ?
  `).bind(userId, y0, y1).first<{ sets_added: number; invested: number; pieces_added: number }>();

  // Every sale recorded that year: the realized_sales ledger plus older sold
  // holdings. cost_basis already covers every unit sold.
  const sold = await c.env.DB.prepare(`
    WITH ${SALES_CTE}
    SELECT COUNT(*) AS sets_sold, COALESCE(SUM(sold_price), 0) AS sale_total,
           COALESCE(SUM(sold_price - COALESCE(sold_fees, 0) - COALESCE(cost_basis, 0)), 0) AS realized_gain
    FROM sales
    WHERE sold_at >= ? AND sold_at < ?
  `).bind(userId, userId, y0, y1).first<{ sets_sold: number; sale_total: number; realized_gain: number }>();

  // Portfolio movement over the year from the daily snapshots (first vs last
  // inside the window — tolerates accounts created mid-year).
  const snaps = await c.env.DB.prepare(`
    SELECT MIN(snapshot_date) AS first_date, MAX(snapshot_date) AS last_date
    FROM portfolio_snapshots WHERE user_id=? AND snapshot_date >= ? AND snapshot_date < ?
  `).bind(userId, y0, y1).first<{ first_date: string | null; last_date: string | null }>();
  let value_start: number | null = null;
  let value_end: number | null = null;
  if (snaps?.first_date && snaps?.last_date) {
    const pick = (d: string) => c.env.DB.prepare(
      'SELECT total_value FROM portfolio_snapshots WHERE user_id=? AND snapshot_date=?'
    ).bind(userId, d).first<{ total_value: number }>();
    value_start = Number((await pick(snaps.first_date))?.total_value) || null;
    value_end = Number((await pick(snaps.last_date))?.total_value) || null;
  }

  // Best performer among currently-owned sets with a real purchase price.
  const best = await c.env.DB.prepare(`
    SELECT uc.set_num, s.name, s.image_url, uc.purchase_price,
           COALESCE(NULLIF(s.blended_value, 0), s.current_value) AS value_now
    FROM user_collection uc JOIN lego_sets s ON s.set_num = uc.set_num
    WHERE uc.user_id=? AND uc.deleted_at IS NULL AND uc.purchase_price > 0
      AND COALESCE(NULLIF(s.blended_value, 0), s.current_value) > 0
    ORDER BY (COALESCE(NULLIF(s.blended_value, 0), s.current_value) - uc.purchase_price) / uc.purchase_price DESC
    LIMIT 1
  `).bind(userId).first<Record<string, unknown>>();

  const longest = await c.env.DB.prepare(`
    SELECT uc.set_num, s.name, uc.purchased_at
    FROM user_collection uc JOIN lego_sets s ON s.set_num = uc.set_num
    WHERE uc.user_id=? AND uc.deleted_at IS NULL AND uc.purchased_at IS NOT NULL
    ORDER BY uc.purchased_at ASC LIMIT 1
  `).bind(userId).first<Record<string, unknown>>();

  const figs = await c.env.DB.prepare(
    'SELECT COUNT(*) AS minifig_count FROM user_minifigs WHERE user_id=?'
  ).bind(userId).first<{ minifig_count: number }>().catch(() => ({ minifig_count: 0 }));

  return c.json({
    year,
    sets_added: Number(added?.sets_added) || 0,
    invested: Number(added?.invested) || 0,
    pieces_added: Number(added?.pieces_added) || 0,
    sets_sold: Number(sold?.sets_sold) || 0,
    sale_total: Number(sold?.sale_total) || 0,
    realized_gain: Number(sold?.realized_gain) || 0,
    value_start,
    value_end,
    best_performer: best ? {
      set_num: best.set_num, name: best.name, image_url: best.image_url,
      purchase_price: Number(best.purchase_price) || 0,
      value_now: Number(best.value_now) || 0,
      roi_pct: Number(best.purchase_price) > 0
        ? Math.round(((Number(best.value_now) - Number(best.purchase_price)) / Number(best.purchase_price)) * 100)
        : null,
    } : null,
    longest_held: longest ? { set_num: longest.set_num, name: longest.name, purchased_at: longest.purchased_at } : null,
    minifig_count: Number(figs?.minifig_count) || 0,
  });
});

export { app as meRoute };
