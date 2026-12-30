/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { env } from 'cloudflare:test';
import { beforeEach, describe, expect, it } from 'vitest';
import { revenuecatRoute } from './routes/revenuecat';
import { applyTestTables } from './test-schema';
import type { Env } from './types';

const db = (env as unknown as Env).DB;
const bindings = { ...env, DB: db, REVENUECAT_WEBHOOK_AUTH: 'test-fixture' } as unknown as Env;
const uid = 'fixture-user';
const t = 1710000000000;
async function send(type: string, id: string, at: number, extra: Record<string, unknown> = {}) {
  const event = { type, id, app_user_id: uid, product_id: 'monthly', event_timestamp_ms: at, ...extra };
  const res = await revenuecatRoute.request('/webhook', {
    method: 'POST', headers: { Authorization: bindings.REVENUECAT_WEBHOOK_AUTH!, 'Content-Type': 'application/json' },
    body: JSON.stringify({ event }),
  }, bindings);
  expect(res.status).toBe(200);
}
const paid = (id = uid) => db.prepare('SELECT is_supporter FROM user_prefs WHERE user_id=?').bind(id).first<number>('is_supporter');

describe('RevenueCat delivery order', () => {
  beforeEach(async () => {
    await db.prepare('DROP TABLE IF EXISTS rc_entitlement_state').run();
    await applyTestTables(db, ['user_prefs', 'partner_revenue_events']);
  });

  it('does not re-grant an expired subscription on a duplicate or late renewal', async () => {
    await send('RENEWAL', 'a', t, { price: 4, expiration_at_ms: t + 10 });
    await send('EXPIRATION', 'b', t + 10);
    expect(await paid()).toBe(0);
    await send('RENEWAL', 'a', t, { price: 4, expiration_at_ms: t + 10 });
    expect(await paid()).toBe(0);
    await send('RENEWAL', 'older', t - 10);
    expect(await paid()).toBe(0);
    expect(await db.prepare("SELECT COUNT(*) AS n FROM partner_revenue_events WHERE event_id='a'").first('n')).toBe(1);
  });

  it('keeps renewed access on late expiry, then accepts a newer expiry', async () => {
    await send('RENEWAL', 'new', t + 30);
    await send('EXPIRATION', 'old', t);
    expect(await paid()).toBe(1);
    await send('EXPIRATION', 'expired', t + 40);
    expect(await paid()).toBe(0);
    await send('RENEWAL', 'renewed', t + 50);
    expect(await paid()).toBe(1);
  });

  it('orders sandbox and alias deliveries without using the financial ledger', async () => {
    const extra = { environment: 'SANDBOX', aliases: ['alias', '$RCAnonymousID:skip'] };
    await send('RENEWAL', 'b', t + 1, extra);
    await send('EXPIRATION', 'a', t, extra);
    expect(await paid('alias')).toBe(1);
    expect(await paid('$RCAnonymousID:skip')).toBeNull();
    expect(await db.prepare('SELECT COUNT(*) AS n FROM partner_revenue_events').first('n')).toBe(0);
  });

  it('keeps another paid subscription active until its own expiry', async () => {
    await send('INITIAL_PURCHASE', 'x', t);
    await send('RENEWAL', 'y', t + 1, { product_id: 'annual' });
    await send('EXPIRATION', 'z', t + 2);
    expect(await paid()).toBe(1);
    await send('EXPIRATION', 'last', t + 3, { product_id: 'annual' });
    expect(await paid()).toBe(0);
  });

  it('honors expiry before any grant and removes ordering state with the account', async () => {
    await send('EXPIRATION', 'end', t + 1);
    await send('RENEWAL', 'early', t);
    expect(await paid()).toBeNull();
    await send('RENEWAL', 'current', t + 2);
    expect(await paid()).toBe(1);
    await db.prepare('DELETE FROM user_prefs WHERE user_id=?').bind(uid).run();
    await send('INITIAL_PURCHASE', 'fresh', t);
    expect(await paid()).toBe(1);
  });

  it('does not recreate a removed profile on expiry', async () => {
    await send('EXPIRATION', 'late', t);
    expect(await paid()).toBeNull();
  });

  it('transfers subscription A without losing recipient subscription B', async () => {
    const target = { app_user_id: 'target' };
    const transfer = { transferred_from: [uid], transferred_to: ['target'] };
    await send('RENEWAL', 'a', t);
    await send('RENEWAL', 'b', t, { ...target, product_id: 'other' });
    await send('TRANSFER', 'move', t + 10, transfer);
    expect(await paid()).toBe(0);
    expect(await paid('target')).toBe(1);
    await send('RENEWAL', 'a', t);
    expect(await paid()).toBe(0);
    await send('EXPIRATION', 'a-end', t + 20, target);
    expect(await paid('target')).toBe(1);
    await send('EXPIRATION', 'b-end', t + 30, { ...target, product_id: 'other' });
    expect(await paid('target')).toBe(0);
    await send('TRANSFER', 'move', t + 10, transfer);
    expect(await paid('target')).toBe(0);
  });

  it('applies a transfer after an unrelated later expiry', async () => {
    await send('RENEWAL', 'a', t);
    await send('EXPIRATION', 'other-end', t + 20, { product_id: 'other' });
    await send('TRANSFER', 'move', t + 10, { transferred_from: [uid], transferred_to: ['target'] });
    expect(await paid()).toBe(0);
    expect(await paid('target')).toBe(1);
  });

  it('retains lifetime on monthly expiration and revokes a refunded lifetime', async () => {
    await send('NON_RENEWING_PURCHASE', 'life', t, { product_id: 'life' });
    await send('EXPIRATION', 'end', t + 1);
    expect(await paid()).toBe(1);
    await send('CANCELLATION', 'refund', t + 2, { product_id: 'life', price: -1 });
    expect(await paid()).toBe(0);
  });

  it('does not reapply a transfer over a subsequent transfer', async () => {
    await send('RENEWAL', 'a', t);
    const first = { transferred_from: [uid], transferred_to: ['target'] };
    await send('TRANSFER', 'move', t + 10, first);
    await send('TRANSFER', 'again', t + 20, { transferred_from: ['target'], transferred_to: ['other'] });
    await send('TRANSFER', 'move', t + 10, first);
    expect(await paid('target')).toBe(0);
    expect(await paid('other')).toBe(1);
    expect(await db.prepare("SELECT user_id FROM partner_revenue_events WHERE event_id='a'").first('user_id')).toBe('other');
  });

  it('ignores a stale group transfer even if only one member has a newer fence', async () => {
    await send('RENEWAL', 'a', t);
    await send('TRANSFER', 'new', t + 10, { transferred_from: ['other'], transferred_to: ['third'] });
    await send('TRANSFER', 'late', t + 5, { transferred_from: [uid, 'other'], transferred_to: ['target'] });
    expect(await paid()).toBe(1);
    expect(await paid('target')).toBeNull();
  });

  it('does not count the old product beyond its paid period after an upgrade', async () => {
    await send('INITIAL_PURCHASE', 'start', t, { expiration_at_ms: t + 5 });
    await send('RENEWAL', 'annual', t + 5, { product_id: 'year', expiration_at_ms: t + 100 });
    await send('EXPIRATION', 'expired', t + 100, { product_id: 'year' });
    expect(await paid()).toBe(0);
  });

  it('accepts a delayed expiry for the recipient’s own product', async () => {
    await send('RENEWAL', 'a', t);
    await send('RENEWAL', 'b', t, { app_user_id: 'target', product_id: 'year' });
    await send('TRANSFER', 'move', t + 10, { transferred_from: [uid], transferred_to: ['target'] });
    await send('EXPIRATION', 'end-b', t + 5, { app_user_id: 'target', product_id: 'year' });
    expect(await paid('target')).toBe(1);
    await send('EXPIRATION', 'end-a', t + 50, { app_user_id: 'target' });
    expect(await paid('target')).toBe(0);
  });

  it('closes the sender of a delayed earlier transfer without restoring the intermediate account', async () => {
    await send('RENEWAL', 'a', t);
    await send('TRANSFER', 'second', t + 20, { transferred_from: ['middle'], transferred_to: ['last'] });
    await send('TRANSFER', 'first', t + 10, { transferred_from: [uid], transferred_to: ['middle'] });
    expect(await paid()).toBe(0);
    expect(await paid('middle')).toBeNull();
    expect(await paid('last')).toBe(1);
  });

  it('does not duplicate a newer sender grant on a stale transfer', async () => {
    await send('RENEWAL', 'a', t + 20);
    await send('TRANSFER', 'move', t + 10, { transferred_from: [uid], transferred_to: ['target'] });
    expect(await paid()).toBe(1);
    expect(await paid('target')).toBeNull();
    expect(await db.prepare("SELECT user_id FROM partner_revenue_events WHERE event_id='a'").first('user_id')).toBe(uid);
  });

  it('rejects ambiguous timestamped access events before changing any state', async () => {
    for (const fields of [{ event_timestamp_ms: t }, { event_timestamp_ms: -1, product_id: 'p' }]) {
      const res = await revenuecatRoute.request('/webhook', {
        method: 'POST', headers: { Authorization: bindings.REVENUECAT_WEBHOOK_AUTH!, 'Content-Type': 'application/json' },
        body: JSON.stringify({ event: { type: 'RENEWAL', app_user_id: uid, ...fields } }),
      }, bindings);
      expect(res.status).toBe(400);
    }
    expect(await paid()).toBeNull();
  });

  it('does not restore an expired product on transfer', async () => {
    await send('RENEWAL', 'a', t);
    await send('EXPIRATION', 'e', t + 10);
    await send('TRANSFER', 'move', t + 20, { transferred_from: [uid], transferred_to: ['target'] });
    expect(await paid()).toBe(0);
    expect(await paid('target')).toBeNull();
  });

  it('honors unrelated recipient grants delivered after a transfer', async () => {
    await send('RENEWAL', 'a', t);
    await send('TRANSFER', 'move', t + 10, { transferred_from: [uid], transferred_to: ['target'] });
    await send('RENEWAL', 'b', t + 5, { app_user_id: 'target', product_id: 'other' });
    await send('EXPIRATION', 'end', t + 20, { app_user_id: 'target' });
    expect(await paid('target')).toBe(1);
  });

  it('separates transferred products from newer sender purchases', async () => {
    await send('RENEWAL', 'a', t);
    await send('RENEWAL', 'b', t + 20, { product_id: 'other' });
    await send('TRANSFER', 'move', t + 10, { transferred_from: [uid], transferred_to: ['target'] });
    expect(await paid()).toBe(1);
    expect(await paid('target')).toBe(1);
    expect(await db.prepare("SELECT user_id FROM partner_revenue_events WHERE event_id='a'").first('user_id')).toBe('target');
    expect(await db.prepare("SELECT user_id FROM partner_revenue_events WHERE event_id='b'").first('user_id')).toBe(uid);
  });
});
