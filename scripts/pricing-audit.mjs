// Offline only. Input contract and sampling limitations in docs/pricing-audit-2026-12-12.md.
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { displayValueOf, holdingValue, marketValueForCondition, valuationConfidencePresentation } from '../public/js/lib/pure.js';
import { vaultTotals } from '../public/js/lib/vault-insights.js';

const digest = s => createHash('sha256').update(s).digest('hex');
const valid = n => Number.isFinite(n) && n > 0;
const differs = (a, b) => Math.round(100 * a) !== Math.round(100 * b);
const overTen = (a, b) => Math.abs(a - b) > 0.1 * b + 1e-8;
const status = s => s.retired ? 'retired' : s.lego_in_stock === 1 ? 'inStock' : 'other';
const count = (rows, predicate) => rows.filter(predicate).length;
const round = n => Math.round(n * 100) / 100;

export function score(rows) {
  if (!rows.length) return { n: 0 };
  const signed = rows.map(({ prediction, reference }) => {
    if (!valid(prediction) || !valid(reference)) throw Error('Expected positive comparable prices');
    return 100 * (prediction - reference) / reference;
  }).sort((a, b) => a - b);
  const errors = signed.map(Math.abs).sort((a, b) => a - b);
  const n = rows.length;
  const median = xs => round((xs[Math.floor((n - 1) / 2)] + xs[Math.floor(n / 2)]) / 2);
  const ranges = rows.filter(r => valid(r.low) && valid(r.high) && r.high >= r.low);
  return {
    n, medianAbsPct: median(errors), medianSignedPct: median(signed),
    p90AbsPct: round(errors[Math.ceil(0.9 * n) - 1]),
    within10: count(rows, r => !overTen(r.prediction, r.reference)),
    ranges: ranges.length, inside: count(ranges, r => r.low <= r.reference && r.reference <= r.high),
  };
}

// Fixed quotas approximate the status mix of the December catalog. Never rank by error.
export function sample(rows, quotas = { retired: 394, inStock: 35, other: 71 }) {
  if (new Set(rows.map(r => r.id)).size !== rows.length) throw Error('Repeated set');
  const ranked = rows.map(r => ({ ...r, rank: digest('BV-20261212/' + r.id) }))
    .sort((a, b) => a.rank.localeCompare(b.rank));
  return Object.entries(quotas).flatMap(([group, n]) => {
    const pool = ranked.filter(r => r.status === group);
    if (pool.length < n) throw Error('Insufficient matches for ' + group);
    return pool.slice(0, n);
  });
}

function summarize(rows) {
  const groups = {};
  for (const key of ['status', 'confidence', 'tier', 'signal']) {
    groups[key] = Object.fromEntries([...new Set(rows.map(r => r[key]))].sort()
      .map(value => [value, score(rows.filter(r => r[key] === value))]));
  }
  return {
    ...score(rows), themes: new Set(rows.map(r => r.theme)).size,
    idsSha256: digest(rows.map(r => r.id).sort().join('\n')), ...groups,
  };
}

export function match(row, ext, fx) {
  if (!row || row.value_withheld || row.coming_soon || row.year !== ext.year ||
      !row.valuation?.read_enabled || row.valuation.currency !== 'USD') return null;
  if (!valid(ext.eur) || !valid(fx)) throw Error('Invalid EUR reference or FX');
  const state = row.valuation[ext.condition];
  const required = { new: 'sealed', used: 'complete' }[ext.condition];
  if (!required || state?.completeness !== required || !valid(state.fair_value)) return null;
  if (/brick[ _-]?owl/i.test(JSON.stringify(state.basis))) throw Error('Overlapping benchmark source');
  const has = type => state.basis.some(b => b.signal_type === type && b.completeness === required);
  const reference = ext.eur * fx;
  return {
    id: row.set_num, status: status(row), theme: ext.theme, prediction: state.fair_value, reference,
    confidence: state.confidence, low: state.low, high: state.high,
    tier: reference < 50 ? 'under50' : reference < 200 ? '50to199' : '200plus',
    signal: has('sold') ? 'soldOrGuide' : has('asking') ? 'askingNoSold' : 'noSoldOrAsk',
  };
}

export function replay(rows, seed) {
  const priced = rows.filter(r => displayValueOf(r) > 0);
  const both = priced.filter(r => displayValueOf(seed.get(r.set_num)) > 0);
  const unquoted = priced.filter(r => !valid(r.valuation.used.fair_value) && !valid(r.ebay_used_value) && !valid(r.used_value));
  const mislabeled = (r, c) => r.valuation[c].confidence === 'estimated' &&
    valuationConfidencePresentation(r, c).label === 'Market price';
  const diagnostics = {};
  const signals = {};
  for (const r of priced) {
    const basis = r.valuation.new.basis;
    const ids = basis.flatMap(item => item.sources);
    const category = ids.includes('ebay_sold_new') ? 'soldFeed'
      : ids.includes('pricecharting') ? 'guideWithoutSoldFeed'
        : basis.some(b => b.signal_type === 'asking') ? 'askingWithoutSoldOrGuide' : 'other';
    signals[category] = (signals[category] || 0) + 1;
  }
  for (const c of ['sealed', 'new', 'used_good', 'used_acceptable']) {
    const headline = r => holdingValue(r, c);
    const calculator = r => marketValueForCondition(r, c);
    diagnostics[c] = {
      calculatorUnavailable: count(priced, r => !valid(calculator(r))),
      calculatorMismatch: count(priced, r => valid(calculator(r)) && differs(headline(r), calculator(r))),
      calculatorOver10: count(priced, r => valid(calculator(r)) && overTen(calculator(r), headline(r))),
      withheldLeak: count(rows, r => r.value_withheld && calculator(r) > 0),
      vaultMismatch: count(rows, r => differs(vaultTotals([{ ...r, condition: c, quantity: 2 }], holdingValue).value, 2 * headline(r))),
    };
  }
  return {
    total: rows.length, priced: priced.length, withheld: count(rows, r => r.value_withheld),
    catalogMismatch: count(rows, r => differs(displayValueOf(r), holdingValue(r, 'sealed'))),
    missingSealed: count(priced, r => !valid(r.valuation.new.fair_value)),
    missingUsed: unquoted.length,
    sealedFallback: count(unquoted, r => holdingValue(r, 'used_good') === holdingValue(r, 'sealed')),
    openedEqualsSealed: count(priced, r => holdingValue(r, 'new') === holdingValue(r, 'sealed')),
    usedAboveSealed: count(priced, r => r.valuation.used.fair_value > holdingValue(r, 'sealed')),
    estimatedAsMarket: count(priced, r => mislabeled(r, 'new')),
    missingUsedAsMarket: count(unquoted, r => mislabeled(r, 'used')),
    offlineBoth: both.length,
    offlineOver10: count(both, r => overTen(displayValueOf(seed.get(r.set_num)), displayValueOf(r))),
    offlineWithheld: count(rows, r => r.value_withheld && displayValueOf(seed.get(r.set_num)) > 0),
    signals, diagnostics,
  };
}

export function beforeSales(history, id, kind) {
  const condition = kind === 'sealed' ? 'new_sealed' : 'used_complete';
  if (history.set_num !== id || history.currency !== 'USD' || history.condition !== condition)
    throw Error('History identity mismatch');
  return history.history.find(r => r.snapshot_date === '2026-08-26')?.fair_value;
}

function ebay(read, catalog, seed) {
  const output = {};
  for (const kind of ['sealed', 'used']) {
    const july = [], august = [], current = [];
    let observations = 0;
    for (const [number, item] of Object.entries(read('market.json'))) {
      if (!item[kind] || number === '42233') continue; // Mystery box vs specific model.
      const [reference, sales] = item[kind];
      if (!Number.isInteger(sales) || sales < 5 || !valid(reference)) throw Error('Invalid sold median');
      const id = number + '-1';
      observations++;
      const add = (group, prediction) => { if (valid(prediction)) group.push({ prediction, reference }); };
      if (kind === 'sealed') add(july, displayValueOf(seed.get(id)));
      add(august, beforeSales(read('hist/' + number + '-' + kind + '.json'), id, kind));
      const row = catalog.get(id);
      if (row && !row.value_withheld) {
        const c = row.valuation[kind === 'sealed' ? 'new' : 'used'];
        if (c.completeness === (kind === 'sealed' ? 'sealed' : 'complete')) add(current, c.fair_value);
      }
    }
    output[kind] = { observations, july: score(july), august: score(august), current: score(current) };
  }
  return output;
}

export function run(directory) {
  const read = path => JSON.parse(readFileSync(join(directory, path), 'utf8'));
  const pages = readdirSync(join(directory, 'pages')).filter(f => /^\d+\.json$/.test(f)).map(f => read('pages/' + f));
  const rows = pages.flatMap(p => p.sets);
  const index = list => new Map(list.map(r => [r.set_num, r]));
  const catalog = index(rows);
  if (!rows.length || catalog.size !== rows.length || pages.some(p => p.search_degraded || p.total !== rows.length))
    throw Error('Incomplete or duplicate catalog');
  const seed = index(read('seed.json').sets);
  const data = Object.entries(read('bn.json'));
  const compare = kind => data.filter(([, ext]) => ext.condition === kind)
    .map(([id, ext]) => match(catalog.get(id), ext, 1.082)).filter(Boolean);
  const sealed = compare('new');
  const selected = sample(sealed);
  return {
    replay: replay(rows, seed), eligible: score(sealed), sealed: summarize(selected),
    used: score(compare('used')), ebay: ebay(read, catalog, seed),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  console.log(JSON.stringify(run(process.argv[2]), null, 2));
