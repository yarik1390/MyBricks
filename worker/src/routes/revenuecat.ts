import { applyDelivery } from '../lib/revenuecat-order';
import { Hono } from 'hono';
import type { Env, Variables } from '../types';
import { recordPartnerRevenueEvent } from '../lib/partner-revenue';

// RevenueCat webhook — the authoritative source of truth for the supporter
// entitlement. RevenueCat sends server-to-server events (Google Play / Apple
// StoreKit purchases, renewals, cancellations, refunds) here; we flip
// user_prefs.is_supporter accordingly. Public endpoint, verified by the shared
// secret you set as the webhook's Authorization header (REVENUECAT_WEBHOOK_AUTH).
//
// Only identified accounts can be granted access. The native SDK may
// start in guest mode and link a signed-in account later.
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
        original_transaction_id?: string;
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

  if (ev.expiration_at_ms != null && (!Number.isSafeInteger(ev.expiration_at_ms) || ev.expiration_at_ms < 0)) {
    return c.json({ error: 'bad expiration timestamp' }, 400);
  }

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

  // A deterministic opaque fallback keeps account ids out of retained receipts.
  const identity = JSON.stringify([ev.type,ev.app_user_id,ev.product_id,ev.transaction_id,
    ev.purchased_at_ms,ev.event_timestamp_ms,ev.original_transaction_id,ev.expiration_at_ms,ev.transferred_from,ev.transferred_to]);
  const opaque = async (value: string) => Array.from(new Uint8Array(
    await crypto.subtle.digest('SHA-256',new TextEncoder().encode(value))
  ), b => b.toString(16).padStart(2,'0')).join('');
  const eventId = ev.id || await opaque(identity);
  const delivery = {
    lineage: ev.original_transaction_id ? await opaque(ev.original_transaction_id) : null,
    txn: ev.transaction_id ? await opaque(ev.transaction_id) : null,
    id: eventId, at: ev.event_timestamp_ms ?? 0,
    product: ev.product_id || '', expires: ev.expiration_at_ms ?? null,
  };
  if (ev.type === 'TRANSFER') {
    const targets = [...new Set((ev.transferred_to || []).filter(isAccount))];
    const users = [...new Set((ev.transferred_from || []).filter(isAccount))].filter(id => !targets.includes(id));
    if (targets.length && users.length) await applyDelivery(c.env.DB, {
      ...delivery, users, targets, kind: 'transfer',
    });
    return c.json({ ok: true });
  }

  if (!ev.app_user_id) return c.json({ error: 'bad payload' }, 400);

  // Licensing revenue meter (see lib/partner-revenue.ts): PriceCharting's free
  // permission carries a $1,000/month commercial-agreement trigger, so purchase
  // amounts are recorded alongside the entitlement flip. Best-effort — a meter
  // failure must never reject a real purchase event.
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
  if (active || ev.type === 'EXPIRATION' || (refund && (!ev.expiration_at_ms || delivery.txn))) {
    await applyDelivery(c.env.DB, {
      ...delivery, users: userIds, kind: active ? 'grant' : refund && ev.expiration_at_ms ? 'refund' : 'revoke',
    });
  }
  // CANCELLATION / BILLING_ISSUE / TEST etc. → acknowledge with no change.
  return c.json({ ok: true });
});

export { app as revenuecatRoute };
