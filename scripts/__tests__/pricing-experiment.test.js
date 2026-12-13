import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { contrast, observation, predict, train } from '../pricing-candidate.mjs';
import { evaluate, freeze, interval, loadCatalog } from '../pricing-experiment.mjs';

const signal = (source, value, completeness, signal_type = 'sold') => ({
  sources: [source], value, completeness, signal_type, identity_verified: true,
});
function item(id) {
  return { set_num: id, theme: 'Space', year: 2011, pieces: 250, retired: true, sales_volume: 99,
    valuation: { read_enabled: true, currency: 'USD',
      new: { condition: 'new_sealed', completeness: 'sealed', fair_value: 100, independent_family_count: 1,
        basis: [signal('pricecharting', 100, 'sealed'), signal('value_model', 40, 'sealed', 'estimate')] },
      used: { condition: 'used_complete', completeness: 'complete', fair_value: 60, independent_family_count: 1,
        basis: [signal('pricecharting', 60, 'complete'), signal('pricecharting', 25, 'unknown')] },
    } };
}
const label = (condition = 'new', eur = 80) => ({ year: 2011, condition, eur });

test('rejects withheld, upcoming, ungraded, mismatched and overlapping evidence', () => {
  const set = item('1-1');
  for (const patch of [{ value_withheld: true }, { coming_soon: true }, { year: 2030 },
    { valuation: { ...set.valuation, currency: 'EUR' } }, { valuation: { ...set.valuation, read_enabled: false } }]) {
    assert.equal(observation({ ...set, ...patch }, 'sealed', 2026), null);
  }
  set.valuation.used.completeness = 'unknown';
  assert.equal(observation(set, 'used', 2026), null);
  assert.equal(observation(set, 'proxy', 2026), null);
  set.valuation.used.basis[0].sources = ['brick_owl'];
  assert.throws(() => observation(set, 'sealed', 2026), /Benchmark/);
});

test('missing-used training is blind to every used quote and never replaces an existing sale', () => {
  const set = item('1-1');
  const masked = observation(set, 'proxy', 2026, true);
  assert.equal(masked.baseline, 59);
  assert.equal(observation(set, 'proxy', 2026), null);
  set.valuation.used = null;
  assert.deepEqual(observation(set, 'proxy', 2026), masked);
  set.ebay_used_value = 40;
  assert.equal(observation(set, 'proxy', 2026), null);
  assert.equal(contrast(set, masked).comparison, 59);
});

test('guide discrepancy adjustment requires one verified guide and one independent model estimate', () => {
  const set = item('1-1');
  const row = observation(set, 'sealed', 2026);
  assert.deepEqual(contrast(set, row), { comparison: 73.68, reason: 'guideGap' });
  set.valuation.new.basis[1].value = 1;
  assert.equal(contrast(set, row).comparison, 66.67);
  set.valuation.new.basis[0].sources.push('ebay_sold_new');
  assert.equal(contrast(set, row).comparison, 100);
  set.valuation.new.basis[0].sources.pop();
  set.valuation.new.independent_family_count = 2;
  assert.equal(contrast(set, row).comparison, 100);
});

test('mixed-used diagnostic cannot alter a sealed price and ignores doubtful identity or inverted anchors', () => {
  const set = item('1-1');
  const row = observation(set, 'used', 2026);
  assert.equal(contrast(set, row).reason, 'mixedUsed');
  assert.equal(set.valuation.used.fair_value, 60);
  assert.equal(set.valuation.new.fair_value, 100);
  set.valuation.used.basis[1].identity_verified = false;
  assert.equal(contrast(set, row).comparison, 60);
  set.valuation.used.basis[1] = signal('pricecharting', 62, 'unknown');
  assert.equal(contrast(set, row).comparison, 60);
});

test('training is order independent, bounded and rejects duplicate editions or cross-grade scoring', () => {
  const rows = Array.from({ length: 60 }, (_, i) => ({
    ...observation(item(i + '-1'), 'sealed', 2026), reference: 250,
  }));
  const model = train(rows);
  assert.deepEqual(train(rows.toReversed()), model);
  assert.equal(predict(model, rows[0]).candidate, 150);
  assert.equal(model.validation.full.n, 60);
  assert.throws(() => train([...rows, { ...rows[0], id: '0-2' }]), /distinct/);
  assert.throws(() => predict(model, { ...rows[0], segment: 'used' }), /Mismatched/);
  assert.throws(() => train(rows.slice(0, 10)), /50/);
});

test('freeze and compare on identical IDs, reject leakage and tampering, preserve missing coverage', () => {
  const training = {}, catalog = new Map();
  for (let i = 1; i <= 105; i++) {
    const id = i + '-1';
    if (i <= 100) training[id] = label(i <= 50 ? 'new' : 'used', i <= 50 ? 50 : 30);
    catalog.set(id, item(id));
  }
  catalog.get('103-1').valuation.used = null;
  const snapshot = freeze(catalog, training, 2026, 2);
  assert.equal(snapshot.data.quotes.length, 10);
  assert.ok(snapshot.data.quotes.every(r => !Object.hasOwn(r, 'reference') && !training[r.id]));
  const labels = { '101-1': label(), '102-1': label('used', 30), '103-1': label('used', 29.5),
    '104-1': { ...label(), year: 2012 }, '999-1': label() };
  const market = { 105: { sealed: [100, 5], used: [60, 4] }, 1: { sealed: [70, 5] } };
  const result = evaluate(snapshot, { first: labels }, market);
  const first = result.reports.first;
  assert.equal(first.direct.before.n, 2);
  assert.equal(first.direct.after.n, 2);
  assert.equal(first.sealed.before.medianAbsPct, 37.5);
  assert.equal(first.proxy.before.medianAbsPct, 0);
  assert.deepEqual(first.skipped, ['104-1', '999-1']);
  assert.equal(result.transfer.sealed.before.n, 1);
  assert.equal(result.transfer.used.before.n, 0);
  for (const id of ['1-2', '101-2', '105-1']) {
    assert.throws(() => evaluate(snapshot, { first: labels, second: { [id]: label() } }, market), /overlapping/);
  }
  assert.throws(() => evaluate(snapshot, { bad: { '101-1': label('new', 0) } }), /Invalid/);
  snapshot.data.quotes[0].candidate = 12;
  assert.throws(() => evaluate(snapshot, {}), /changed/);
});

test('bootstrap pairs prices by set and expresses the change in percentage points', () => {
  const rows = [50, 100, 200].map(reference => ({ baseline: 1.5 * reference, candidate: 1.25 * reference, reference }));
  assert.deepEqual(interval(rows), [-25, -25]);
  assert.equal(interval(rows.slice(0, 1)), null);
});

test('rejects missing pages, duplicate identities and degraded catalog snapshots', t => {
  const dir = mkdtempSync(join(tmpdir(), 'bv-pricing-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'pages'));
  const write = data => writeFileSync(join(dir, 'pages', '0.json'), JSON.stringify(data));
  write({ sets: [item('1-1')], total: 2 });
  assert.throws(() => loadCatalog(dir), /count mismatch/);
  write({ sets: [item('1-1'), item('1-1')], total: 2 });
  assert.throws(() => loadCatalog(dir), /duplicate/);
  write({ sets: [item('1-1')], total: 1, search_degraded: true });
  assert.throws(() => loadCatalog(dir), /degraded/);
});
