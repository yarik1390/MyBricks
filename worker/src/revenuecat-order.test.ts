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
    await db.prepare('DROP TABLE IF EXISTS rc_members').run();
    await db.prepare('DROP TABLE IF EXISTS rc_pending').run();
    await db.prepare('DROP TABLE IF EXISTS rc_revision').run();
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

  const move = (from: string, to: string, at: number) => send('TRANSFER', 'move-'+at, at, {
    transferred_from: [from], transferred_to: [to],
  });
  const owner = (id: string) => db.prepare('SELECT user_id FROM partner_revenue_events WHERE event_id=?')
    .bind(id).first<string>('user_id');

  it('does not mint access on an unproven chain or after discovering an earlier expiry', async () => {
    await move('middle', 'last', t+30);
    expect(await paid('last')).toBeNull();
    await send('RENEWAL', 'first', t);
    await send('EXPIRATION', 'end', t+5);
    await move(uid, 'middle', t+10);
    expect(await paid('last')).toBeNull();
    expect(await paid('middle')).toBeNull();
  });

  it('requires an actual purchase even for a transfer from an anonymous source', async () => {
    await move('$RCAnonymousID:guest', 'target', t+1);
    expect(await paid('target')).toBeNull();
    await send('RENEWAL', 'verified', t+2, { app_user_id: 'target' });
    expect(await paid('target')).toBe(1);
  });

  it('replays a multi-hop transfer after the source evidence arrives', async () => {
    await move('middle', 'last', t+30);
    await move(uid, 'middle', t+10);
    await send('RENEWAL', 'late-proof', t);
    expect(await paid('last')).toBe(1);
    expect(await paid('middle')).toBeNull();
    expect(await paid()).not.toBe(1);
    expect(await owner('late-proof')).toBe('last');
    await send('EXPIRATION', 'late-expiry', t+4);
    expect(await paid('last')).not.toBe(1);
  });

  it('moves only earlier receipts when a later purchase shares the same SKU', async () => {
    await send('RENEWAL', 'early', t);
    await send('RENEWAL', 'later', t+20);
    await move(uid, 'target', t+10);
    expect(await paid('target')).toBe(1);
    expect(await paid()).toBe(1);
    expect(await owner('early')).toBe('target');
    expect(await owner('later')).toBe(uid);
    await send('EXPIRATION', 'expired', t+30, { app_user_id: 'target' });
    expect(await paid('target')).toBe(0);
    expect(await paid()).toBe(1);
  });

  it('keeps access changes when the optional ledger fails and heals on retry', async () => {
    await send('RENEWAL', 'pro', t);
    await db.prepare("CREATE TRIGGER reject_move BEFORE UPDATE ON partner_revenue_events BEGIN SELECT RAISE(ABORT,'offline'); END").run();
    await move(uid, 'target', t+10);
    expect(await paid('target')).toBe(1);
    expect(await paid()).toBe(0);
    await db.prepare('DROP TRIGGER reject_move').run();
    await move(uid, 'target', t+10);
    expect(await owner('pro')).toBe('target');
  });

  it('uses event order for lifetime renewal and refund, not ledger arrival order', async () => {
    await send('CANCELLATION', 'refund', t+10, { product_id: 'life', price: -1 });
    await send('NON_RENEWING_PURCHASE', 'life', t+20, { product_id: 'life' });
    await send('EXPIRATION', 'expired', t+30);
    expect(await paid()).toBe(1);
    await send('CANCELLATION', 'late', t+15, { product_id: 'life', price: -1 });
    expect(await paid()).toBe(1);
  });

  it('preserves a pre-upgrade lifetime grant through subscription expiry', async () => {
    await send('NON_RENEWING_PURCHASE', 'legacy', t, { product_id: 'life', event_timestamp_ms: undefined });
    await send('EXPIRATION', 'sub', t+1);
    expect(await paid()).toBe(1);
    await move(uid, 'target', t+2);
    expect(await paid()).toBe(0);
    expect(await paid('target')).toBe(1);
  });

  it('converges on expiry under simultaneous renewal and expiry', async () => {
    await Promise.all([send('RENEWAL', 'a', t),send('EXPIRATION', 'b', t+5)]);
    expect(await paid()).not.toBe(1);
  });

  it('carries forward a real pre-upgrade lifetime row without relying on webhook redelivery', async () => {
    await db.prepare('INSERT INTO user_prefs(user_id,is_supporter) VALUES (?,1)').bind(uid).run();
    await db.prepare("INSERT INTO partner_revenue_events(event_id,user_id,event_type,product_id) VALUES('before',?,'NON_RENEWING_PURCHASE','life')").bind(uid).run();
    await send('EXPIRATION', 'monthly-end', t+20);
    expect(await paid()).toBe(1);
    await move(uid, 'target', t+30);
    expect(await paid('target')).toBe(1);
    expect(await owner('before')).toBe('target');
    await send('CANCELLATION', 'refunded', t+40, { app_user_id: 'target', product_id: 'life', price: -1 });
    expect(await paid('target')).toBe(0);
  });

  it('does not revoke unrelated pre-existing support on an unknown transfer', async () => {
    await db.prepare('INSERT INTO user_prefs(user_id,is_supporter) VALUES (?,1)').bind(uid).run();
    await move('unknown', uid, t+10);
    expect(await paid()).toBe(1);
  });

  it('does not relink receipts after account deletion and event redelivery', async () => {
    await send('RENEWAL', 'before', t);
    await db.prepare('UPDATE partner_revenue_events SET user_id=NULL WHERE user_id=?').bind(uid).run();
    await db.prepare('DELETE FROM user_prefs WHERE user_id=?').bind(uid).run();
    await send('RENEWAL', 'before', t);
    expect(await paid()).toBeNull();
    expect(await owner('before')).toBeNull();
  });

  it('does not restore access from a pre-upgrade lifetime row refunded before migration', async () => {
    await db.prepare('INSERT INTO user_prefs(user_id,is_supporter) VALUES (?,1)').bind(uid).run();
    for (const [id,type] of [['old','NON_RENEWING_PURCHASE'],['cancel','CANCELLATION']]) {
      await db.prepare("INSERT INTO partner_revenue_events(event_id,user_id,event_type,product_id) VALUES(?,?,?,'life')").bind(id,uid,type).run();
    }
    await send('EXPIRATION','monthly-end',t+5);
    expect(await paid()).toBe(0);
  });

  it('distinguishes a verified alias group from a conflicting unknown sender', async () => {
    await send('RENEWAL', 'paired', t, { aliases: ['alias'] });
    await move(uid,'C',t+30);
    await send('TRANSFER','both',t+20,{ transferred_from:[uid,'alias'],transferred_to:['B'] });
    expect(await paid('B')).toBe(1);
    expect(await paid('C')).not.toBe(1);
    expect(await paid('alias')).not.toBe(1);
    expect(await paid()).toBe(0);
  });

  it('does not re-enable a long-expired first delivery', async () => {
    await send('RENEWAL', 'expired', t, { expiration_at_ms: t+5 });
    expect(await paid()).toBe(0);
  });

  it('repairs a failed meter update on the next unrelated delivery', async () => {
    await send('RENEWAL', 'receipt', t);
    await db.prepare("CREATE TRIGGER reject_move BEFORE UPDATE ON partner_revenue_events BEGIN SELECT RAISE(ABORT,'offline'); END").run();
    await move(uid,'B',t+10);
    expect(await paid('B')).toBe(1);
    await db.prepare('DROP TRIGGER reject_move').run();
    await send('RENEWAL','unrelated',t+20,{ app_user_id:'other' });
    expect(await owner('receipt')).toBe('B');
  });

  it('keeps an existing subscription with other historical paid evidence during rollout', async () => {
    await db.prepare('INSERT INTO user_prefs(user_id,is_supporter) VALUES (?,1)').bind(uid).run();
    await db.prepare("INSERT INTO partner_revenue_events(event_id,user_id,event_type,product_id) VALUES('before',?,'RENEWAL','year')").bind(uid).run();
    await send('EXPIRATION','monthly-end',t+5);
    expect(await paid()).toBe(1);
    await send('EXPIRATION','year-end',t+10,{product_id:'year'});
    expect(await paid()).toBe(0);
  });

  it('keeps anonymous financial attribution while linking a verified account', async () => {
    await send('RENEWAL','guest',t,{app_user_id:'$RCAnonymousID:guest', aliases:[uid]});
    expect(await paid()).toBe(1);
    expect(await paid('$RCAnonymousID:guest')).toBeNull();
    expect(await owner('guest')).toBe(uid);
  });

  it('does not reinsert a raw account identifier in a fallback receipt id', async () => {
    await send('RENEWAL','ignored',t,{id:undefined, purchased_at_ms:t});
    const id = await db.prepare('SELECT event_id FROM partner_revenue_events LIMIT 1').first<string>('event_id');
    expect(id).toBeTruthy();
    expect(id).not.toContain(uid);
  });

  it('ignores a duplicate replay after deletion without retaining a new link', async () => {
    await send('RENEWAL','first',t);
    await db.prepare('DELETE FROM user_prefs WHERE user_id=?').bind(uid).run();
    await send('RENEWAL','first',t);
    expect(await db.prepare('SELECT user_id FROM rc_members WHERE user_id=?').bind(uid).first()).toBeNull();
  });

  it('distinguishes delayed period ends from the current paid horizon', async () => {
    const until = Date.now()+86400000;
    await send('RENEWAL','long',t,{ expiration_at_ms:until });
    await send('RENEWAL','short',t+1,{ expiration_at_ms:t+10 });
    await send('EXPIRATION','late',t+20,{ expiration_at_ms:t+10 });
    expect(await paid()).toBe(1);
    await send('EXPIRATION','final',until,{ expiration_at_ms:until });
    expect(await paid()).toBe(0);
  });

  it('refunds just the identified lifetime transaction even after a transfer', async () => {
    const life = {product_id:'life'};
    for (const id of ['one','two']) {
      await send('NON_RENEWING_PURCHASE',id,t,{...life,transaction_id:id});
    }
    await move(uid,'buyer',t+10);
    const refund = {...life,price:-1,app_user_id:'buyer'};
    await send('CANCELLATION','refund1',t+20,{...refund,transaction_id:'one'});
    expect(await paid('buyer')).toBe(1);
    await send('CANCELLATION','refund2',t+30,{...refund,transaction_id:'two'});
    expect(await paid('buyer')).toBe(0);
  });

  it('separates two original subscription lineages for one product', async () => {
    await send('RENEWAL','x',t,{original_transaction_id:'sub1',transaction_id:'x1'});
    await send('RENEWAL','y',t+1,{original_transaction_id:'sub2',transaction_id:'y1'});
    await send('EXPIRATION','old',t+2,{original_transaction_id:'sub1'});
    expect(await paid()).toBe(1);
    await send('EXPIRATION','last',t+3,{transaction_id:'y1'});
    expect(await paid()).toBe(0);
  });

  it('routes separate purchases from a sender with an empty alias', async () => {
    await send('RENEWAL','X',t);
    await send('TRANSFER','both',t+10,{transferred_from:[uid,'empty'],transferred_to:['B']});
    await send('RENEWAL','Y',t+20,{product_id:'annual'});
    await move(uid,'C',t+30);
    expect(await paid('B')).toBe(1);
    expect(await owner('X')).toBe('B');
    expect(await paid('C')).toBe(1);
    expect(await owner('Y')).toBe('C');
  });

  it('preserves unknown historical support without transferring it or granting it again', async () => {
    await db.prepare('INSERT INTO user_prefs(user_id,is_supporter) VALUES (?,1)').bind(uid).run();
    await send('EXPIRATION','monthly-end',t+1);
    expect(await paid()).toBe(1);
    await move(uid,'B',t+2);
    expect(await paid('B')).toBeNull();
    expect(await paid()).toBe(1);
    await db.prepare('UPDATE user_prefs SET is_supporter=0 WHERE user_id=?').bind(uid).run();
    await send('EXPIRATION','second-end',t+3);
    expect(await paid()).toBe(0);
  });

  it('imports a legacy fallback lifetime receipt without copying the user id', async () => {
    await db.prepare('INSERT INTO user_prefs(user_id,is_supporter) VALUES (?,1)').bind(uid).run();
    await db.prepare("INSERT INTO partner_revenue_events(event_id,user_id,event_type,product_id) VALUES(?,?,'NON_RENEWING_PURCHASE','life')").bind('old:'+uid,uid).run();
    await send('EXPIRATION','monthly-end',t+1);
    expect(await paid()).toBe(1);
    expect(await db.prepare('SELECT event_id FROM rc_entitlement_state WHERE instr(event_id,?)>0').bind(uid).first()).toBeNull();
    await send('CANCELLATION','refund',t+2,{product_id:'life',price:-1});
    expect(await paid()).toBe(0);
  });

  it('honors a shortened paid period only on the refunded transaction', async () => {
    const until = Date.now()+86400000;
    await send('RENEWAL','long',t,{ transaction_id:'T', expiration_at_ms:until });
    const refund = { price:-1, expiration_at_ms:t+10, cancel_reason:'CUSTOMER_SUPPORT' };
    await send('CANCELLATION','another',t+1,{ ...refund, transaction_id:'U' });
    expect(await paid()).toBe(1);
    await send('CANCELLATION','this',t+2,{ ...refund, transaction_id:'T' });
    expect(await paid()).toBe(0);
    await send('EXPIRATION','end',t+10,{ transaction_id:'T', expiration_at_ms:t+10 });
    expect(await paid()).toBe(0);
  });

  it('keeps scheduled refunds active until their effective end', async () => {
    const until = Date.now()+86400000;
    await send('RENEWAL','long',t,{ transaction_id:'T', expiration_at_ms:until+100 });
    await send('CANCELLATION','short',t+1,{ transaction_id:'T', expiration_at_ms:until, price:-1 });
    expect(await paid()).toBe(1);
    await send('EXPIRATION','end',until,{ transaction_id:'T', expiration_at_ms:until });
    expect(await paid()).toBe(0);
  });
});
