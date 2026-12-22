/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { env } from 'cloudflare:test';
import { describe, expect, it, vi } from 'vitest';
import { applyTestTables } from './test-schema';
import { parseReferenceRates, receiptReport, runReceiptCalibration, shadowQuote, type ReceiptInput } from './lib/receipt-calibration';

const asOf = '2027-03-01';
const ago = (d: number) => new Date(Date.parse(asOf) - d * 86400000).toISOString().slice(0,10);
function sample(n = 200): ReceiptInput[] {
  return Array.from({length: n}, (_,i) => ({
    seller: 'secret-' + i%10, set_num: (12345 + i) + '-1', condition: i%2 ? 'sealed' : 'used_good',
    theme: 'Space', market: 'US', currency: 'USD', subtotal_cents: 20000, quantity: 2,
    sold_at: ago(i < 100 ? 40 : 10), quoted: ago(i < 100 ? 41 : 11), quote: 120, anchor: 80,
  }));
}
const score = (rows: ReceiptInput[]) => receiptReport(rows, asOf, new Map());
const xml = (date: string) => `<gesmes:Envelope><Cube><Cube time='${date}'>
  <Cube currency="USD" rate="1.25"/><Cube currency='GBP' rate='0.8'/>
  <Cube currency='CAD' rate='1.5'/><Cube currency='AUD' rate='1.6'/>
</Cube></Cube></gesmes:Envelope>`;

describe('private receipt replay', () => {
  it('uses only prior quotes, caps movement and keeps unadjusted pairs in the denominator', () => {
    expect(shadowQuote(100, 1000)).toBe(110);
    expect(shadowQuote(100, 1)).toBe(90);
    expect(shadowQuote(100, null)).toBe(100);
    const rows = sample();
    for (const r of rows.slice(0,101)) r.anchor = null;
    const out = score(rows);
    expect(out).toMatchObject({ verified: 200, matched: 200, anchored: 99, overall: { shadow: { median: 20 } } });
    expect(out.blockers).toContain('coverage');
  });

  it('scores per unit, detects both directions and only recommends independent review for repeated gains', () => {
    const rows = sample();
    const out = score(rows);
    expect(out).toMatchObject({
      decision: 'independent_review', promotion_allowed: false, blockers: [], matched: 200,
      overall: { sales: 200, baseline: { median: 20, p90: 20, bias: 20, within10: 0, flag: 'high' },
        shadow: { median: 10, p90: 10, within10: 100 } },
    });
    expect(out.groups.condition.visible).toHaveLength(2);
    expect(out.groups.theme.visible[0].label).toBe('Space');
    expect(out.groups.market.visible[0].label).toBe('US');
    expect(out.groups.band.visible[0].label).toBe('$50–149.99');
    expect(JSON.stringify(out)).not.toMatch(/12345-1|secret-|subtotal_cents/);
    for (const r of rows) { r.quote = 80; r.anchor = 50; }
    expect(score(rows).overall?.baseline.flag).toBe('low');
    expect(score(rows).blockers).toEqual(expect.arrayContaining(['gain','regression','repeat']));
  });

  it('holds a better median with a worse tail, a failing subgroup or a missing repeat window', () => {
    const rows = sample();
    for (const r of rows.slice(0,25)) { r.theme = 'City'; r.anchor = 200; }
    const report = score(rows);
    expect(report.overall?.shadow.median).toBe(10);
    expect(report.overall?.shadow.p90).toBe(32);
    expect(report.blockers).toEqual(expect.arrayContaining(['regression','gain','repeat']));
    const split = sample();
    for (const r of split.slice(0,20)) { r.theme = 'City'; r.anchor = 180; }
    expect(score(split).blockers).toContain('regression');
    expect(score(sample(100)).blockers).toEqual(expect.arrayContaining(['sample','repeat']));
    const pre = sample().map(r => ({ ...r, sold_at: '2026-12-10', quoted: '2026-12-09' }));
    expect(receiptReport(pre,'2026-12-13',new Map()).blockers).toContain('prospective');
  });

  it('suppresses sparse groups, groups variants by family and blocks concentrated sellers', () => {
    const rows = sample();
    rows[0].theme = 'Hidden theme';
    rows[0].market = 'FR';
    expect(JSON.stringify(score(rows))).not.toContain('Hidden theme');
    expect(score(rows).blockers).toContain('breadth');
    expect(score(rows.slice(0,19)).overall).toBeNull();
    expect(score(rows.map((r,i) => ({...r,set_num:'12345-'+i}))).overall).toBeNull();
    expect(score(rows.map(r => ({ ...r, seller: 'same' }))).overall).toBeNull();
    for (const r of rows.slice(0,50)) r.seller = 'same';
    expect(score(rows).blockers).toContain('concentration');
  });

  it('rejects invalid proof inputs, same-day, future and stale predictions and incomplete sale days', () => {
    const rows = sample(10);
    rows[0].quoted = rows[0].sold_at;
    rows[1].quoted = ago(39);
    rows[2].quoted = ago(55);
    rows[3].quoted = ago(54);
    rows[4].quantity = 0;
    rows[5].condition = 'loose';
    rows[6].sold_at = asOf;
    rows[7].sold_at = ago(71);
    rows[8].quote = null;
    rows[9].currency = 'EUR';
    expect(score(rows)).toMatchObject({ verified: 8, matched: 1, overall: null,
      excluded: { quote: 4, invalid: 2, fx: 1 }, decision: 'hold' });
  });

  it('converts original amounts through EUR using only the preceding seven days and rejects broken feeds', () => {
    const rows = sample(40);
    for (const [i,r] of rows.entries()) {
      r.currency = i%2 ? 'GBP' : 'EUR';
      r.subtotal_cents = i%2 ? 12800 : 16000;
    }
    const replay = (delta: number) => receiptReport(rows, asOf, parseReferenceRates(xml(ago(40+delta))));
    expect(replay(7).overall?.baseline.median).toBeCloseTo(20);
    expect(replay(0).matched).toBe(40);
    expect(replay(8).excluded.fx).toBe(40);
    expect(replay(-1).excluded.fx).toBe(40);
    expect(parseReferenceRates(xml(ago(40)).replace('1.25','0')).size).toBe(0);
    expect(parseReferenceRates(xml(ago(40)).slice(0,-5)).size).toBe(0);
    expect(parseReferenceRates(xml(ago(40))+xml(ago(40))).size).toBe(0);
    expect(score(rows).blockers).toContain('fx');
  });

  it('matches exact historical editions and grades and never discloses sale data to the rate service', async () => {
    const db = (env as any).DB as D1Database;
    await applyTestTables(db, ['lego_sets','realized_sales','sale_receipts','set_valuation_history_v2']);
    await db.prepare(`INSERT INTO lego_sets(set_num,name,theme) VALUES ('11000-1','Synthetic','City')`).run();
    await db.prepare(`INSERT INTO realized_sales(id,user_id,set_num,condition,sold_price,sold_at,value_at_sale,value_snapshot_date)
      VALUES (1,'private','11000-1','used_good',100,date('now','-2 days'),120,date('now','-4 days'))`).run();
    await db.prepare(`INSERT INTO sale_receipts
      (id,sale_id,user_id,market,venue,currency,subtotal_cents,image_hash,consent_version,expires_at,reviewed_at,status)
      VALUES ('id',1,'private','FR','direct','EUR',8000,'hash','receipt-v1',datetime('now','+1 day'),datetime('now'),'verified')`).run();
    await db.prepare(`INSERT INTO set_valuation_history_v2 (set_num,condition,snapshot_date,fair_value,model_version) VALUES
      ('11000-1','used_complete',date('now','-4 days'),120,'v3'),
      ('11000-1','new_sealed',date('now','-12 days'),100,'v3'),
      ('11000-2','used_complete',date('now','-12 days'),100,'v3'),
      ('11000-1','used_complete',date('now','-10 days'),100,'v3'),
      ('11000-1','used_complete',date('now','-33 days'),100,'v3'),
      ('11000-1','used_complete',date('now','-1 day'),100,'v3')`).run();
    const original = globalThis.fetch;
    try {
      const fx = vi.fn(async () => new Response(xml(new Date(Date.now()-3*86400000).toISOString().slice(0,10))));
      globalThis.fetch = fx as typeof fetch;
      expect(await runReceiptCalibration(db)).toMatchObject({ matched: 1, anchored: 0 });
      expect(fx).toHaveBeenCalledWith('https://www.ecb.europa.eu/stats/eurofxref/eurofxref-hist-90d.xml',
        { redirect: 'error', signal: expect.anything() });
      await db.prepare("UPDATE set_valuation_history_v2 SET snapshot_date=date('now','-11 days') WHERE snapshot_date=date('now','-10 days')").run();
      expect(await runReceiptCalibration(db)).toMatchObject({ matched: 1, anchored: 1 });
      globalThis.fetch = vi.fn(async () => new Response('offline',{ status: 503 })) as typeof fetch;
      expect(await runReceiptCalibration(db)).toMatchObject({ matched: 0, excluded: { fx: 1 } });
      await db.prepare('UPDATE realized_sales SET value_at_sale=999').run();
      expect(await runReceiptCalibration(db)).toMatchObject({ matched: 0, excluded: { quote: 1 } });
      await db.prepare("UPDATE sale_receipts SET consent_version='obsolete'").run();
      expect(await runReceiptCalibration(db)).toMatchObject({ verified: 0 });
    } finally { globalThis.fetch = original; }
  });
});
