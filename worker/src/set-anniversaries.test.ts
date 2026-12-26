/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { env } from 'cloudflare:test';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { applyTestTables } from './test-schema';

const push = vi.hoisted(() => vi.fn(async (_env: unknown, _user: string, _payload: string) => {}));
vi.mock('./lib/firebase-push', () => ({ sendNativePushToUser: push }));
import { runSetAnniversaries } from './jobs/set-anniversaries';

const db = (env as any).DB as D1Database;
const e = { ...env, VAPID_PUBLIC_KEY: '', VAPID_PRIVATE_KEY: '', PRICING_V3_READ_PERCENT: '0' } as any;
const now = new Date('2026-12-26T08:00:00Z');

describe('runSetAnniversaries', () => {
  beforeEach(async () => {
    push.mockClear();
    await applyTestTables(db, ['lego_sets', 'user_collection', 'user_prefs', 'set_valuation_state', 'push_subscriptions']);
    await db.prepare(`INSERT INTO lego_sets (set_num,name,year,retail_price,current_value,blended_value,used_value,valuation_method)
      VALUES ('10-1','Tree House',2019,200,400,400,150,'market')`).run();
  });
  const own = (user: string, condition: string) => db.prepare(`INSERT INTO user_collection (user_id,set_num,condition,quantity,purchase_price,purchased_at)
    VALUES (?,'10-1',?,1,100,'2023-12-26')`).bind(user, condition).run();

  it('values each copy the way the Vault does', async () => {
    await own('built', 'used_good');
    await own('boxed', 'sealed');
    expect(await runSetAnniversaries(e, now)).toEqual({ candidates: 2, sent: 2 });
    const bodies = Object.fromEntries(push.mock.calls.map(([, user, payload]) => [user, JSON.parse(payload).body]));
    expect(bodies.built).toBe('Bought for $100, now worth about $150: up $50.');
    expect(bodies.boxed).toBe('Bought for $100, now worth about $400: up $300.');
  });

  it('stays silent during quiet hours', async () => {
    await own('asleep', 'sealed');
    await db.prepare(`INSERT INTO user_prefs (user_id,notify_price_drops,quiet_hours,quiet_start,quiet_end,timezone) VALUES ('asleep',1,1,22,9,'UTC')`).run();
    expect((await runSetAnniversaries(e, now)).sent).toBe(0);
    expect(push).not.toHaveBeenCalled();
  });
});
