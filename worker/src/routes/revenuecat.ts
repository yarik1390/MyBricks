import { orderedChanges, orderedTransfer } from '../lib/revenuecat-order';
import { Hono } from 'hono';
import type { Env, Variables } from '../types';
import { holdsLifetime, moveLedger, recordPartnerRevenueEvent } from '../lib/partner-revenue';

// RevenueCat webhook — the authoritative source of truth for the supporter
// entitlement. RevenueCat sends server-to-server events (Google Play / Apple
// StoreKit purchases, renewals, cancellations, refunds) here; we flip
// user_prefs.is_supporter accordingly. Public endpoint, verified by the shared
// secret you set as the webhook's Authorization header (REVENUECAT_WEBHOOK_AUTH).
//
// The native SDK is configured with the Supabase user id as the RevenueCat
// app_user_id (purchase is gated behind login), so event.app_user_id maps
// directly to user_prefs.user_id. aliases are also honored for anonymous→login
// merges.
const app = new Hono<{ Bindings: Env; Variables: Variables }>();

// Grant on any event that means "entitlement is (still) active". Note we do NOT
// revoke on CANCELLATION — a cancelled subscription keeps access until it
// EXPIRES, which arrives as its own event.
const GRANT = new Set([
  'INITIAL_PURCHASE',
  'RENEWAL',
  'UNCANCELLATION',
  'NON_RENEWING_PURCHASE', // e.g. the "lifetime" one-time product
  'SUBSCRIPTION_EXTENDED',
  'PRODUCT_CHANGE',
  'REFUND_REVERSED',
  'TEMPORARY_ENTITLEMENT_GRANT', // the store is down; EXPIRATION follows if it was not real
]);
// EXPIRATION is the only event that ends a subscription. SUBSCRIPTION_PAUSED
// only announces a pause at the end of the paid period (RevenueCat: "Don't
// revoke access on this event"), and there is no REFUND event: a refund is a
// CANCELLATION, handled below.

/** Money received. Other events repeat the price without a new charge. */
const CHARGE = new Set(['INITIAL_PURCHASE', 'RENEWAL', 'NON_RENEWING_PURCHASE']);

// SDK-made ids for people who were not signed in: they have no account here.
const isAccount = (id: unknown): id is string => typeof id === 'string' && !!id && !id.startsWith('$RCAnonymousID');

// Constant-time string compare — a plain !== short-circuits on the first
// differing byte, which leaks prefix-match timing to an attacker probing the
// shared webhook secret. XOR-accumulating over the full length doesn't.
// (Only the length is still observable, which is standard and acceptable.)
function timingSafeEqual(a: string, b: string): boolean {
  const enc = new TextEncoder();
  const ab = enc.encode(a);
  const bb = enc.encode(b);
  if (ab.length !== bb.length) return false;
  let diff = 0;
  for (let i = 0; i < ab.length; i++) diff |= ab[i] ^ bb[i];
  return diff === 0;
}

app.post('/webhook', async (c) => {
  const expected = c.env.REVENUECAT_WEBHOOK_AUTH;
  if (!expected) return c.json({ error: 'RevenueCat webhook not configured' }, 503);
  if (!timingSafeEqual(c.req.header('Authorization') || '', expected)) {
    return c.json({ error: 'unauthorized' }, 401);
  }

  const body = await c.req
    .json<{
      event?: {
        type?: string;
        app_user_id?: string;
        aliases?: string[];
        id?: string;
        product_id?: string;
        price?: number | null;
        purchased_at_ms?: number;
        expiration_at_ms?: number | null;
        transaction_id?: string;
        event_timestamp_ms?: number;
        cancel_reason?: string;
        environment?: string;
        transferred_from?: string[];
        transferred_to?: string[];
      };
    }>()
    .catch(() => null);
  const ev = body?.event;
  if (!ev?.type) return c.json({ error: 'bad payload' }, 400);

  // Legacy fixtures omit the clock entirely. Never treat a malformed clock
  // as an unordered event, or invent an empty product stream for access.
  if (ev.event_timestamp_ms !== undefined) {
    if (!Number.isSafeInteger(ev.event_timestamp_ms) || ev.event_timestamp_ms <= 0) {
      return c.json({ error: 'bad event timestamp' }, 400);
    }
    if ((GRANT.has(ev.type) || ev.type === 'EXPIRATION' || ev.type === 'CANCELLATION')
      && (typeof ev.product_id !== 'string' || !ev.product_id.trim())) {
      return c.json({ error: 'missing product' }, 400);
    }
  }

  const grant = (ids: string[]) => ids.map((uid) =>
    c.env.DB.prepare(
      `INSERT INTO user_prefs (user_id, is_supporter, supporter_since, updated_at)
       VALUES (?, 1, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
       ON CONFLICT(user_id) DO UPDATE SET
         is_supporter = 1,
         supporter_since = COALESCE(user_prefs.supporter_since, CURRENT_TIMESTAMP),
         updated_at = CURRENT_TIMESTAMP`
    ).bind(uid));
  const revoke = (ids: string[]) => ids.map((uid) =>
    c.env.DB.prepare(
      `UPDATE user_prefs SET is_supporter = 0, updated_at = CURRENT_TIMESTAMP WHERE user_id = ?`
    ).bind(uid));

  // A purchase restored under another account. This event names both accounts
  // and has no app_user_id.
  if (ev.type === 'TRANSFER') {
    const to = [...new Set((ev.transferred_to || []).filter(isAccount))];
    const from = [...new Set((ev.transferred_from || []).filter(isAccount))].filter((id) => !to.includes(id));
    const ordered = orderedTransfer(c.env.DB, ev, from, to);
    if (ordered) await c.env.DB.batch(ordered);
    else {
      const writes = [...revoke(from), ...grant(to)];
      if (writes.length) await c.env.DB.batch(writes);
      if (to.length) await moveLedger(c.env.DB, from, to[0]);
    }
    return c.json({ ok: true });
  }

  if (!ev.app_user_id) return c.json({ error: 'bad payload' }, 400);

  // Licensing revenue meter (see lib/partner-revenue.ts): PriceCharting's free
  // permission carries a $1,000/month commercial-agreement trigger, so purchase
  // amounts are recorded alongside the entitlement flip. Best-effort — a meter
  // failure must never reject a real purchase event.
  const eventId = ev.id
    || [ev.type, ev.app_user_id, ev.product_id, ev.purchased_at_ms ?? ev.transaction_id ?? ''].join(':');
  // `price` is always US dollars, and negative for a refund. Test purchases are
  // not revenue.
  const refund = ev.type === 'CANCELLATION' && (ev.cancel_reason === 'CUSTOMER_SUPPORT' || Number(ev.price) < 0);
  const price = Number(ev.price) || null;
  if (ev.environment !== 'SANDBOX') await recordPartnerRevenueEvent(c.env.DB, {
    eventId,
    userId: ev.app_user_id,
    eventType: ev.type,
    productId: ev.product_id ?? null,
    amount: refund ? Math.abs(price ?? 0) || null : CHARGE.has(ev.type) ? price : null,
    currency: 'USD',
    eventAt: ev.purchased_at_ms ? new Date(ev.purchased_at_ms).toISOString() : null,
  });

  // app_user_id + aliases all reference the same person (Supabase user id).
  const userIds = [...new Set([ev.app_user_id, ...(ev.aliases || [])])].filter(isAccount);
  if (!userIds.length) return c.json({ ok: true });

  const active = GRANT.has(ev.type);
  if (active || ev.type === 'EXPIRATION' || (refund && !ev.expiration_at_ms)) {
    const lifetime = ev.type === 'EXPIRATION' && await holdsLifetime(c.env.DB, userIds);
    const writes = orderedChanges(c.env.DB, ev, userIds, active, lifetime);
    if (writes) await c.env.DB.batch(writes);
    // Legacy deliveries without an event clock retain their original semantics.
    else if (active) await c.env.DB.batch(grant(userIds));
    else if (!lifetime) await c.env.DB.batch(revoke(userIds));
  }
  // CANCELLATION / BILLING_ISSUE / TEST etc. → acknowledge with no change.
  return c.json({ ok: true });
});

export { app as revenuecatRoute };
