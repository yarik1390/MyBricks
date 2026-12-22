/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { env } from 'cloudflare:test';
import { beforeEach, describe, expect, it } from 'vitest';
import app from './index';
import { applyTestTables } from './test-schema';

const db = (env as { DB: D1Database }).DB;
const secret = 'sales-test-secret-at-least-32-characters!!';
const OWNER = 'sales-owner';
const ctx = { waitUntil: (p: Promise<unknown>) => { p.catch(() => {}); }, passThroughOnException: () => {} } as any;

async function token(userId: string): Promise<string> {
  const encode = (value: unknown) => btoa(JSON.stringify(value)).replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
  const unsigned = `${encode({ alg: 'HS256', typ: 'JWT' })}.${encode({
    sub: userId, role: 'authenticated', aud: 'authenticated',
    iss: 'https://supabase.mock.io/auth/v1', exp: Math.floor(Date.now() / 1000) + 3600,
  })}`;
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const signature = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(unsigned));
  return `${unsigned}.${btoa(String.fromCharCode(...new Uint8Array(signature))).replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_')}`;
}
const jpeg = '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAMCAgICAgMCAgIDAwMDBAYEBAQEBAgGBgUGCQgKCgkICQkKDA8MCgsOCwkJDRENDg8QEBEQCgwSExIQEw8QEBD/wAALCAAoACgBAREA/8QAFQABAQAAAAAAAAAAAAAAAAAAAAn/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/9oACAEBAAA/AKpgAAAAAAAP/9k=';
const input = { image: jpeg, market: 'FR', currency: 'USD', subtotal_cents: 7250, venue: 'shop',
  grade: 'sealed', consent: 'receipt-v1', settled: true, redacted: true };
const admin = 'reviewer';
const review = '/admin/sale-receipts';
const path = '/sale-receipts';
async function call(method: string, route: string, user = OWNER, body?: unknown) {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (user) headers.Authorization = 'Bearer ' + await token(user);
  const res = await app.fetch(new Request('https://example.test/api' + route, {
    method, headers, body: JSON.stringify(body),
  }), env as any, ctx);
  return { status: res.status, data: await res.json() as any, cache: res.headers.get('cache-control') };
}
const submit = (body = {}, user = OWNER, sale = 1) => call('POST', path + '/' + sale, user, { ...input, ...body });
const approve = (id: string) => call('POST', review + '/' + id, admin, { decision: 'verified', confirmed: true });

describe('voluntary sale evidence', () => {
  beforeEach(async () => {
    Object.assign(env, { SUPABASE_JWT_SECRET: secret, SUPABASE_URL: 'https://supabase.mock.io',
      SUPABASE_ANON_KEY: 'fixture-anon-key', ADMIN_USER_ID: admin });
    await applyTestTables(db, ['lego_sets','realized_sales','sale_receipts','admin_audit_log','set_valuation_history_v2']);
    await db.prepare(`INSERT INTO realized_sales (id,user_id,set_num,condition,sold_price,sold_at,sale_market) VALUES
      (1,?1,'10300-1','sealed',72.5,date('now','-1 day'),'FR'),
      (2,?1,'21300-1','used_good',34,date('now'),NULL),
      (3,?1,'10000-1','sealed',72.5,date('now','-365 days'),NULL),
      (4,?2,'10300-1','sealed',72.5,date('now'),'FR')`).bind(OWNER,admin).run();
  });
  it('restricts aggregate replays to admins and removes withdrawn approvals on the next read', async () => {
    const route = '/admin/pricing/receipt-calibration';
    const report = () => call('GET', route, admin);
    expect((await call('GET', route, '')).status).toBe(401);
    expect((await call('GET', route)).status).toBe(403);
    await db.prepare(`UPDATE realized_sales SET value_at_sale=80,value_snapshot_date=date('now','-2 days') WHERE id=1`).run();
    await db.prepare(`INSERT INTO set_valuation_history_v2(set_num,condition,snapshot_date,fair_value,model_version)
      VALUES ('10300-1','new_sealed',date('now','-2 days'),80,'v3')`).run();
    const { data } = await submit();
    expect((await report()).data.verified).toBe(0);
    expect((await approve(data.id)).status).toBe(200);
    const approved = await report();
    expect(approved.cache).toContain('no-store');
    expect(approved.data).toMatchObject({ verified: 1, matched: 1, overall: null, promotion_allowed: false });
    expect(JSON.stringify(approved.data)).not.toMatch(/10300-1|sales-owner|image_hash|subtotal_cents/);
    await call('DELETE',path+'/'+data.id);
    expect((await report()).data).toMatchObject({ verified: 0, matched: 0 });
  });
  it('requires membership, ownership, narrow consent and matching details', async () => {
    expect((await call('GET',path,'')).status).toBe(401);
    expect((await call('GET',path)).data.sales.map((r: any) => r.sale_id)).toEqual([2,1]);
    for (const bad of [{ consent: null }, { redacted: false }, { settled: 1 }, { grade: ['sealed'] },
      { image: 'fake' }, { image: btoa(atob(jpeg)+'tail') }, { subtotal_cents: 0 }, { currency: 'BTC' }]) {
      expect((await submit(bad)).status).toBe(400);
    }
    for (const bad of [{ grade: 'used_complete' }, { market: 'US' }, { subtotal_cents: 7251 }]) {
      expect((await submit(bad)).status).toBe(409);
    }
    expect((await submit({}, 'stranger')).status).toBe(409);
    expect((await submit({}, OWNER, 3)).status).toBe(409);
    expect((await submit({ image: 'A'.repeat(360000) })).status).toBe(413);
  });
  it('strips metadata, suppresses exact duplicates, protects evidence and discards pixels on approval', async () => {
    const bytes = atob(jpeg);
    const image = btoa(bytes.slice(0,2)+'\xff\xfe\x00\x08SECRET'+bytes.slice(2));
    const { data, status } = await submit({ image, status: 'verified' });
    expect(status).toBe(201);
    expect(data.status).toBe('pending');
    expect((await submit({ grade: 'used_complete', currency: 'EUR' }, OWNER, 2)).status).toBe(409);
    const url = review + '/' + data.id;
    expect((await call('GET',url)).status).toBe(403);
    expect((await call('GET',review,'')).status).toBe(401);
    const list = await call('GET',review,admin);
    expect(list.data.counts.pending).toBe(1);
    expect(list.data.rows[0]).not.toHaveProperty('image');
    expect(list.data.rows[0]).not.toHaveProperty('user_id');
    expect((await call('GET',path)).data.sales[0]).not.toHaveProperty('image');
    const proof = await call('GET',url,admin);
    expect(proof.cache).toContain('no-store');
    expect(atob(proof.data.image)).not.toContain('SECRET');
    expect((await call('POST',url,admin,{ decision: 'verified' })).status).toBe(400);
    expect((await approve(data.id)).status).toBe(200);
    expect((await approve(data.id)).status).toBe(409);
    expect((await call('GET',url,admin)).status).toBe(404);
    expect(await db.prepare('SELECT status,image FROM sale_receipts').first()).toEqual({ status: 'verified', image: null });
    expect((await call('GET',review+'?status=verified',admin)).data.rows).toHaveLength(1);
    expect((await call('DELETE',path+'/'+data.id)).status).toBe(200);
    expect((await call('GET',review+'?status=verified',admin)).data.rows).toHaveLength(0);
  });
  it('prevents self-review and stale decisions after withdrawal', async () => {
    const { data } = await submit({}, admin, 4);
    expect((await call('GET',review,admin)).data.rows).toHaveLength(0);
    expect((await call('GET',review+'/'+data.id,admin)).status).toBe(404);
    expect((await approve(data.id)).status).toBe(409);
    expect((await call('DELETE',path+'/'+data.id)).status).toBe(404);
    expect((await call('DELETE',path+'/'+data.id,admin)).status).toBe(200);
    const next = await submit();
    await call('DELETE',path+'/'+next.data.id);
    expect((await approve(next.data.id)).status).toBe(409);
    expect((await call('GET',path)).data.sales).toHaveLength(2);
  });
  it('hides expired proof before cleanup and removes rejected evidence and deleted sales', async () => {
    const { data } = await submit();
    await db.prepare("UPDATE sale_receipts SET expires_at=datetime('now','-1 minute')").run();
    expect((await call('GET',review+'/'+data.id,admin)).status).toBe(404);
    expect((await approve(data.id)).status).toBe(409);
    const next = await submit({ grade: 'used_complete', currency: 'EUR' }, OWNER, 2);
    expect((await call('POST',review+'/'+next.data.id,admin,{ decision: 'rejected' })).status).toBe(200);
    expect(await db.prepare('SELECT status,image FROM sale_receipts').first()).toEqual({ status: 'rejected', image: null });
    expect((await call('DELETE','/sales/2')).status).toBe(200);
    expect(await db.prepare('SELECT id FROM sale_receipts').first()).toBeNull();
  });
});
