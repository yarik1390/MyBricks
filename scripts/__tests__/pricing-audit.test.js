import test from 'node:test';
import assert from 'node:assert/strict';
import { score, match, sample, beforeSales, replay } from '../pricing-audit.mjs';

const sealed = { completeness: 'sealed', fair_value: 108.2, basis: [], confidence: 'estimated' };
const used = { completeness: 'unknown', fair_value: null, basis: [], confidence: 'estimated' };
const row = { set_num: '42-1', year: 2019, market_value: 108.2,
  valuation: { read_enabled: true, currency: 'USD', new: sealed, used } };
const ext = { year: 2019, eur: 100, condition: 'new' };

test('signed errors do not cancel out absolute errors, missing ranges stay separate', () => {
  const result = score([{ prediction: 90, reference: 100, low: 85, high: 100 },
    { prediction: 130, reference: 100 }]);
  assert.deepEqual(result, { n: 2, medianAbsPct: 20, medianSignedPct: 10, p90AbsPct: 30,
    within10: 1, ranges: 1, inside: 1 });
  assert.deepEqual(score([]), { n: 0 });
  assert.throws(() => score([{ prediction: 1, reference: 0 }]));
});

test('sample is order independent, respects quotas and rejects duplicates and shortfalls', () => {
  const rows = ['1', '2', '3'].map(id => ({ id, status: id === '1' ? 'other' : 'retired' }));
  const quotas = { retired: 1, other: 1 };
  const selected = sample(rows, quotas);
  assert.deepEqual(selected, sample([...rows].reverse(), quotas));
  assert.deepEqual(selected.map(r => r.status), ['retired', 'other']);
  assert.throws(() => sample([...rows, rows[1]], quotas), /Repeated/);
  assert.throws(() => sample(rows, { inStock: 1 }), /Insufficient/);
});

test('separate venues and conditions, convert once, and never impute a market quote', () => {
  assert.equal(score([match(row, ext, 1.082)]).medianAbsPct, 0);
  assert.equal(match(row, { ...ext, year: 2020 }, 1), null);
  assert.equal(match(row, { ...ext, condition: 'used' }, 1), null);
  assert.equal(match({ ...row, value_withheld: true }, ext, 1), null);
  const overlap = { ...sealed, basis: [{ sources: ['brick_owl'] }] };
  assert.throws(() => match({ ...row, valuation: { ...row.valuation, new: overlap } }, ext, 1), /Overlapping/);
});

test('exclude post-window snapshots and reject misidentified history', () => {
  const h = { set_num: '42-1', condition: 'new_sealed', currency: 'USD',
    history: [{ snapshot_date: '2026-08-27', fair_value: 100 }] };
  assert.equal(beforeSales(h, '42-1', 'sealed'), undefined);
  h.history.push({ snapshot_date: '2026-08-26', fair_value: 77 });
  assert.equal(beforeSales(h, '42-1', 'sealed'), 77);
  assert.throws(() => beforeSales(h, '42-1', 'used'), /mismatch/);
  assert.throws(() => beforeSales(h, '42-2', 'sealed'), /mismatch/);
});

test('reject sealed substitution and expose offline drift even when card and vault agree', () => {
  const result = replay([row], new Map([['42-1', { market_value: 20 }]]));
  assert.equal(result.catalogMismatch, 0);
  assert.equal(result.missingUsed, 1);
  assert.equal(result.sealedFallback, 0);
  assert.equal(result.offlineOver10, 1);
  assert.equal(result.diagnostics.sealed.vaultMismatch, 0);
});

test('repeat benchmark rejects any overlap with either calibration source', async () => {
  const { evaluate, calibration } = await import('../pricing-holdout.mjs');
  const sell = { '9': { used: [60, 10], sealed: [100, 12] }, '13': { used: [99, 3], sealed: [100, 4] } };
  const catalog = new Map();
  assert.equal(calibration(catalog, {}, sell).ratio, 0.6);
  assert.throws(() => evaluate(catalog, {}, sell, { '9-1': ext }), /overlap/);
  assert.throws(() => evaluate(catalog, { '11-1': ext }, sell, { '11-1': ext }), /overlap/);
});
