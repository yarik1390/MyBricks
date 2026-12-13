import assert from 'node:assert/strict';
import { test } from 'node:test';
import { resaleInventory, resaleScope, resaleScenario } from '../lib/resale.js';
import { gainersAndLosers, recordCompleteness, vaultTotals } from '../lib/vault-insights.js';

const mixed = {
  set_num: '1-1', quantity: 3, theme: 'City', market_value: 100, purchase_price: 40,
  copy_groups: [
    { condition: 'sealed', quantity: 2, known: 1, paid: 80, value: 100, basis: 'sealed' },
    { condition: 'used_good', quantity: 1, known: 1, paid: 0, value: 60, basis: 'used_estimate' },
  ],
};
const scopeFor = (items, options) => resaleScope(resaleInventory(items).rows, options);

test('mixed conditions keep missing costs separate from gifts and preserve the headline value', () => {
  const t = vaultTotals([mixed]);
  assert.deepEqual([t.value, t.paid, t.pricedValue, t.costUnits, t.matchedUnits, t.paperGain, t.gainPct],
    [300, 80, 160, 2, 2, 80, 100]);
  assert.equal(gainersAndLosers([mixed]).gainers[0].gain, 80);
  assert.deepEqual(recordCompleteness([mixed]).missingCost, [mixed]);
  const s = scopeFor([mixed]);
  assert.deepEqual([s.units, s.matchedUnits, s.value, s.proxyValue, s.matchedValue, s.paid], [3, 2, 260, 60, 160, 80]);
  assert.equal(s.gaps[0].value, 100);
  assert.equal(s.gaps[0].tracked, true);
  assert.equal(s.largest[0].share, 100);
  const a = resaleScenario(s, { change: 25, fee: 10, shipping: 5 });
  assert.deepEqual([a.gross, a.fees, a.postage, a.net, a.matchedNet, a.gain, a.roi, a.breakEven],
    [325, 32.5, 15, 277.5, 170, 90, 112.5, 100]);
  const sealed = scopeFor([mixed], { includeProxies: false });
  assert.deepEqual([sealed.units, sealed.value, sealed.matchedUnits, sealed.skipped], [2, 200, 1, 1]);
  assert.equal(resaleScenario(sealed).gain, 20);
});

test('missing quotes retain spending without recording a paper loss', () => {
  const items = [{}, { market_value: 120, value_withheld: true }, { coming_soon: true, retail_price: 60 },
    { market_value: 50, missing_pieces: 2 }, { market_value: 50, is_complete: 0 }]
    .map((item, i) => ({ set_num: String(i), purchase_price: 20, ...item }));
  const t = vaultTotals(items);
  assert.deepEqual([t.paid, t.matchedPaid, t.matchedUnits, t.paperGain, t.gainPct], [100, 0, 0, null, null]);
  assert.deepEqual(gainersAndLosers(items), { gainers: [], losers: [] });
  assert.equal(scopeFor(items).skipped, 5);
  assert.equal(resaleScenario(scopeFor(items)), null);
  const partial = vaultTotals([...items, mixed]);
  assert.deepEqual([partial.paid, partial.matchedPaid, partial.paperGain], [180, 80, 80]);
});

test('inactive rows are absent and stale copy groups cannot invent a cost or a sale', () => {
  for (const change of [{ deleted_at: 1 }, { sold_at: 1 }, { _pendingCollectionNew: true }, { quantity: -1 }, { quantity: 1.1 }])
    assert.equal(resaleInventory([{ ...mixed, ...change }]).rows.length, 0);
  for (const change of [{ quantity: 4 }, { copy_groups: [null] }, { copy_groups: [{ quantity: 3, known: 4, paid: 10 }] }]) {
    const row = { ...mixed, ...change };
    assert.equal(scopeFor([row]).units, 0);
    assert.equal(vaultTotals([row]).paperGain, null);
  }
});

test('filtering by theme and ranking exposures combine set IDs and order missing values', () => {
  const items = [mixed, ...[150, 100, 50, 40].map((market_value,i) => ({
    set_num: String(i + 2), market_value, theme: 'Space', purchase_price: ' ',
  }))];
  const all = scopeFor(items);
  assert.deepEqual(all.largest.map(r => r.value), [260, 150, 100]);
  assert.equal(all.concentration, 85);
  assert.deepEqual(all.gaps.map(r => r.value), [150, 100, 100]);
  const s = scopeFor(items, { theme: 'Space' });
  assert.deepEqual([s.units, s.value, s.matchedUnits], [4, 340, 0]);
  const a = resaleScenario(s, { fee: 5 });
  assert.deepEqual([a.net, a.gain, a.roi, a.breakEven], [323, null, null, null]);
});

test('postage can exceed proceeds, zero cost has no percentage and invalid inputs have no result', () => {
  const s = scopeFor([{ set_num: '1', quantity: 2, market_value: 10, purchase_price: 0 }]);
  const a = resaleScenario(s, { change: -50, shipping: 6 });
  assert.deepEqual([a.gross, a.net, a.gain, a.roi, a.breakEven], [10, -2, -2, null, 12]);
  for (const options of [{ fee: -1 }, { fee: 100 }, { shipping: -1 }, { change: 51 }, { change: -51 }, { fee: NaN }, { shipping: Infinity }])
    assert.equal(resaleScenario(s, options), null);
});
