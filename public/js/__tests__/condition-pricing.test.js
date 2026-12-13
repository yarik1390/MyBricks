import { test } from 'node:test';
import assert from 'node:assert/strict';
import { calibratedRange, conditionQuote } from '../lib/condition-pricing.js';
import { holdingValue } from '../lib/pure-core.js';
import { marketValueForCondition } from '../lib/pure.js';
import { vaultTotals } from '../lib/vault-insights.js';

test('opened estimate uses separate anchors and defers to the existing cap', () => {
  assert.deepEqual(conditionQuote('new', 100, 60), { value: 80, basis: 'opened_midpoint' });
  assert.equal(conditionQuote('new', 100, 60, 75).value, 75);
  assert.equal(conditionQuote('new', 100, 120).value, 100);
  assert.equal(conditionQuote('new', 100, 0).basis, 'sealed_reference');
  assert.equal(marketValueForCondition({ market_value: 100, used_value: 60 }, 'new'), null);
});
test('estimate counts separately in the vault and cannot become a deal recommendation', () => {
  const row = { set_num: 'A', market_value: 100, condition: 'used_good', quantity: 2 };
  assert.equal(holdingValue(row), 59);
  assert.equal(holdingValue({ ...row, value_withheld: true }), 0);
  assert.equal(marketValueForCondition(row, 'used_good'), null);
  const totals = vaultTotals([row, { ...row, used_value: 70, quantity: 1 }], holdingValue);
  assert.equal(totals.value, 188);
  assert.equal(totals.proxyValue, 118);
});
test('calibration never narrows an anomaly band, creates a missing range or changes a point estimate', () => {
  const state = { condition: 'new_sealed', fair_value: 100, low: 85, high: 115, independent_family_count: 1, confidence: 'medium' };
  assert.deepEqual(calibratedRange(state), { ...state, low: 70, high: 130 });
  assert.equal(calibratedRange({ ...state, condition: 'used_complete' }).low, 60);
  assert.equal(calibratedRange({ ...state, confidence: 'low' }).high, 135);
  for (const changes of [{ low: 40, high: 160 }, { low: null }, { independent_family_count: 2 }, { confidence: 'estimated' }]) {
    const original = { ...state, ...changes };
    assert.deepEqual(calibratedRange(original), original);
  }
});
