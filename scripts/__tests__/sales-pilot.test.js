import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { addFreeze, audit, evaluate, freezeQuotes, initialize, runAudit } from '../sales-pilot.mjs';

// Fabricated fixtures only. Tests have no dependency on the private baseline.
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const id = n => digest(n).slice(0,32);
function set(i = 1) {
  function state(condition, completeness) {
    return { condition, completeness, fair_value: 100, low: 85, high: 120, as_of: '2025-01-01',
      basis: [{ provider_family: 'ebay_market', signal_type: 'sold', sources: ['pricecharting'],
        identity_verified: true, fresh: true, completeness, value: 103 }] };
  }
  return { set_num: i + '-1', year: 2010, pc_sales_volume: i%2 ? 19 : 20,
    valuation: { read_enabled: true, currency: 'USD', new: state('new_sealed','sealed'), used: state('used_complete','complete') } };
}

function fixture(n = 1) {
  const snapshot = freezeQuotes(new Map(Array.from({ length:n }, (_, i) => [(i+1)+'-1',set(i+1)])), '2025-01-02');
  const consent = Array.from({ length:5 }, (_,i) => ({
    seller: id(i), valid_from: '2024-12-01', valid_until: '2025-12-31', status: 'active', proof: digest('consent'+i),
  }));
  const sales = Array.from({ length:n }, (_,i) => ({
    order: id(i+1000), seller: id(i%5), set_num: (i+1)+'-1', grade: i%4 < 2 ? 'sealed' : 'used_complete',
    sold_on: '2025-01-04', market: 'FR', venue: 'shop', quantity: '2', currency: 'EUR', subtotal: '160.00',
    shipping: '9', tax: '12', fees: '2', usd_per_unit: '1.25', fx_date: '2025-01-03', fx_source: 'ECB',
    status: 'settled', lot: 'single_set', proof: digest('proof'+i),
  }));
  return { snapshots:[snapshot], pins:[digest(snapshot)], date:'2025-01-20', consent, sales, reviews:[] };
}
function approve(f) {
  f.reviews = [];
  f.reviews = evaluate(f).queue.filter(q => q.status === 'needs_review').map(q => ({
    fingerprint: q.fingerprint, reviewer: id('reviewer'), reviewed_on: '2025-01-18', decision: 'verified',
  }));
  return evaluate(f);
}

test('freezes grade-specific app prices and excludes raw guide values, withheld sets and estimates for incomplete sets', () => {
  const catalog = new Map([['1-1',set()],['2-1',{...set(2),value_withheld:true}]]);
  catalog.get('1-1').valuation.used.completeness = 'unknown';
  const shot = freezeQuotes(catalog,'2025-01-02');
  assert.equal(shot.quotes.length,1);
  assert.equal(shot.quotes[0].prediction,100);
  assert.equal(JSON.stringify(shot).includes('103'),false);
  assert.equal(shot.quotes[0].liquidity,'thin');
  const f = fixture();
  f.snapshots[0].quotes[0].score++;
  assert.throws(() => evaluate(f), /Invalid or duplicate freeze/);
});

test('counts only independently reviewed receipts, binds the entire sale and consent and keeps prices out of review', () => {
  const f = fixture();
  assert.equal(evaluate(f).report.verified,0);
  assert.deepEqual(Object.keys(evaluate(f).queue[0]), ['line','fingerprint','status']);
  const result = approve(f);
  assert.equal(result.selected[0].reference,100);
  assert.equal(result.report.overall,null);
  assert.equal(result.report.byGrade.sealed,null);
  assert.equal(JSON.stringify(result.report).includes(id(0)),false);
  f.sales[0].subtotal = '155';
  assert.equal(evaluate(f).report.reasons.needs_review,1);
  approve(f);
  f.sales[0].proof = digest('replacement');
  assert.equal(evaluate(f).report.verified,0);
  approve(f);
  f.consent[0].proof = digest('updated');
  assert.equal(evaluate(f).report.verified,0);
  approve(f);
  f.consent[0].status = 'withdrawn';
  assert.equal(evaluate(f).report.reasons.permission,1);
  assert.equal(evaluate(f).selected.length,0);
});

test('does not silently accept ambiguous orders, dates, currency conversions or source overlap', () => {
  for (const [patch, problem] of [
    [{status:'refunded'},'unsettled_or_bundle'], [{status:'pending'},'unsettled_or_bundle'],
    [{lot:'mixed'},'unsettled_or_bundle'], [{grade:'used_good'},'grade_or_market'],
    [{market:''},'grade_or_market'], [{quantity:'0'},'amount'], [{subtotal:'1e2'},'amount'],
    [{proof:null},'missing_evidence'], [{fx_date:'2025-01-05'},'fx'], [{usd_per_unit:'0'},'fx'],
    [{currency:'USD'},'fx'], [{sold_on:'2025-01-21'},'sale_date'], [{sold_on:'2025-01-00'},'sale_date'],
    [{sold_on:'2025-01-02',fx_date:'2025-01-02'},'no_prior_quote'],
    [{sold_on:'2025-01-17',fx_date:'2025-01-17'},'no_prior_quote'],
    [{venue:'ebay_market'},'shared_source'], [{set_num:'1-2'},'no_prior_quote'],
  ]) {
    const f = fixture();
    Object.assign(f.sales[0],patch);
    const result = approve(f);
    assert.equal(result.report.reasons[problem],1,JSON.stringify(patch));
    assert.deepEqual(result.selected,[]);
  }
});

test('a later snapshot never replaces a pre-sale quote, including the 14-day boundary', () => {
  const f = fixture();
  const newer = structuredClone(f.snapshots[0]);
  newer.date = '2025-01-16';
  newer.quotes[0].prediction = 300;
  f.snapshots.unshift(newer);
  f.pins.unshift(digest(newer));
  Object.assign(f.sales[0], {sold_on:'2025-01-16',fx_date:'2025-01-16'});
  assert.equal(approve(f).selected[0].prediction,100);
  f.sales[0].sold_on = '2025-01-17';
  assert.equal(approve(f).selected[0].prediction,300);
  newer.quotes[0].liquidity = 'unknown';
  f.pins[0] = digest(newer);
  assert.equal(approve(f).report.reasons.unknown_volume,1);
});

test('rejects both sides of duplicate sales and honors later refunds even across sellers', () => {
  for (const key of ['order','proof']) {
    const f = fixture(2);
    f.sales[1][key] = f.sales[0][key];
    assert.equal(approve(f).report.reasons.duplicate,2);
    f.sales[1].status = 'refunded';
    assert.equal(approve(f).selected.length,0);
  }
  const f = fixture();
  f.consent.push(f.consent[0]);
  assert.throws(() => evaluate(f),/duplicate seller/);
});

test('fills four reproducible cells with 200 distinct orders, keeps misses, and suppresses thin seller groups', () => {
  const f = fixture(204);
  for (const r of f.sales) r.subtotal = '16';
  const { report, selected } = approve(f);
  assert.equal(report.complete,true);
  assert.equal(report.matched,204);
  assert.equal(report.selected,200);
  assert.equal(report.overall.medianAbsPct,900);
  assert.deepEqual(report.overall.medianAbsPct95,[900,900]);
  assert.equal(report.overall.within10Pct,0);
  assert.ok(Object.values(report.progress).every(p => p.selected === 50 && p.available === 51));
  f.sales.reverse();
  assert.deepEqual(evaluate(f).selected,selected);
  for (const r of f.sales) r.seller = id(0);
  const thin = approve(f);
  assert.equal(thin.report.complete,false);
  assert.equal(thin.report.overall,null);
  assert.equal(thin.report.byMarket.FR,null);
});

test('file workflow requires redacted evidence and authorization, never overwrites a freeze or accepts extra data columns', t => {
  const root = mkdtempSync(join(tmpdir(),'bv-pilot-'));
  t.after(() => rmSync(root,{recursive:true,force:true}));
  const dir = join(root,'private');
  initialize(dir);
  const catalog = new Map([['1-1',set()]]);
  const { pin } = addFreeze(dir,catalog,'2025-01-02');
  assert.throws(() => addFreeze(dir,catalog,'2025-01-02'),/EEXIST/);
  const run = () => audit(dir,[pin],'2025-01-10');
  assert.equal(run().report.submitted,0);
  const f = fixture();
  for (const table of ['sales','consent']) appendFileSync(join(dir,table+'.csv'),Object.values(f[table][0]).slice(0,-1).join(',')+'\n');
  assert.equal(run().report.reasons.permission,1);
  writeFileSync(join(dir,'permissions',id(0)+'.pdf'),'%PDF-test-consent%%EOF');
  assert.equal(run().report.reasons.missing_evidence,1);
  writeFileSync(join(dir,'receipts',id(1000)+'.pdf'),'%PDF-test-receipt%%EOF');
  const key = run().queue[0].fingerprint;
  appendFileSync(join(dir,'reviews.csv'),[key,id('reviewer'),'2025-01-05','verified'].join(',')+'\n');
  assert.equal(run().selected.length,1);
  const saved = () => JSON.parse(readFileSync(join(dir,'pilot-results.json'),'utf8'));
  const save = () => runAudit(dir,[pin],'2025-01-10');
  assert.equal(save().selected,1);
  assert.equal(saved().selected.length,1);
  rmSync(join(dir,'permissions',id(0)+'.pdf'));
  assert.equal(save().selected,0);
  assert.deepEqual(saved().selected,[]);
  appendFileSync(join(dir,'sales.csv'),'extra,personal,columns\n');
  assert.throws(save,/Invalid columns/);
  assert.equal(saved().invalid,true);
});
