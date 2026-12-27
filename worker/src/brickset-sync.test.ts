/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { env } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { bricksetSyncRoute } from './routes/brickset-sync';
import { applyTestTables } from './test-schema';

const secret = 'brickset-sync-test-secret-at-least-32-characters';
const user = 'bs-owner';
const db = (env as { DB: D1Database }).DB;
const ctx = { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext;

async function jwt(subject: string): Promise<string> {
  const encode = (value: unknown) => btoa(JSON.stringify(value)).replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
  const unsigned = `${encode({ alg: 'HS256', typ: 'JWT' })}.${encode({
    sub: subject, role: 'authenticated', aud: 'authenticated',
    iss: 'https://supabase.mock.io/auth/v1', exp: Math.floor(Date.now() / 1000) + 3600,
  })}`;
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const signature = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(unsigned));
  return `${unsigned}.${btoa(String.fromCharCode(...new Uint8Array(signature))).replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_')}`;
}

describe('Brickset sync', () => {
  beforeEach(async () => {
    (env as any).SUPABASE_JWT_SECRET = secret;
    (env as any).SUPABASE_URL = 'https://supabase.mock.io';
    (env as any).BRICKSET_API_KEY = 'bs-key';
    await applyTestTables(db, ['lego_sets', 'user_collection', 'user_prefs', 'realized_sales', 'holding_copies']);
    await db.batch([
      ...['75192-1', '21318-1', '10497-1', '60000-1'].map((n) => db.prepare('INSERT INTO lego_sets (set_num, name) VALUES (?, ?)').bind(n, n)),
      db.prepare("INSERT INTO user_prefs (user_id, brickset_user_hash) VALUES (?, 'hash-1234')").bind(user),
      db.prepare("INSERT INTO user_collection (user_id, set_num, quantity, purchase_price) VALUES (?, '75192-1', 1, 700)").bind(user),
      db.prepare("INSERT INTO user_collection (user_id, set_num, quantity, purchase_price, sold_price, sold_at, deleted_at) VALUES (?, '10497-1', 1, 50, 90, '2026-01-02', '2026-01-02')").bind(user),
    ]);
  });
  afterEach(() => { vi.unstubAllGlobals(); });

  it('imports every page with quantities and keeps an earlier sale in the ledger', async () => {
    // The v3 answer nests the member's own data under `collection`.
    const own = (number: string, qtyOwned = 1, owned = true) => ({ number, numberVariant: 1, name: number, collection: { owned, qtyOwned } });
    const filler = Array.from({ length: 498 }, (_, i) => own(String(900000 + i)));
    const pages = [[own('75192'), own('21318', 3), ...filler], [own('10497'), own('60000', 1, false)]];
    const asked: number[] = [];
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
      const page = JSON.parse(new URLSearchParams(String(init.body)).get('params')!).pageNumber as number;
      asked.push(page);
      return Response.json({ status: 'success', matches: 502, sets: pages[page - 1] ?? [] });
    }));

    const res = await bricksetSyncRoute.fetch(new Request('http://local/sync', {
      method: 'POST', headers: { Authorization: `Bearer ${await jwt(user)}` },
    }), env as any, ctx);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ added: 2, already: 1, unknown: 498, total: 501 });
    expect(asked).toEqual([1, 2]);
    const { results } = await db.prepare('SELECT set_num, quantity, sold_at, deleted_at FROM user_collection WHERE user_id = ? ORDER BY set_num').bind(user).all();
    expect(results).toEqual([
      { set_num: '10497-1', quantity: 1, sold_at: null, deleted_at: null },
      { set_num: '21318-1', quantity: 3, sold_at: null, deleted_at: null },
      { set_num: '75192-1', quantity: 1, sold_at: null, deleted_at: null },
    ]);
    expect((await db.prepare('SELECT set_num, sold_price, cost_basis FROM realized_sales WHERE user_id = ?').bind(user).all()).results)
      .toEqual([{ set_num: '10497-1', sold_price: 90, cost_basis: 50 }]);
  });
});
