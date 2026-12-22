// Re-run with the original snapshot directory and a separate, normalized
// Bricknumber file. Never fit a parameter on the second file.
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { match, sample, score, replay } from './pricing-audit.mjs';
import { calibratedRange, conditionQuote } from '../public/js/lib/condition-pricing.js';
import { holdingValue } from '../public/js/lib/pure-core.js';

const read = path => JSON.parse(readFileSync(path, 'utf8'));
const ids = rows => createHash('sha256').update(rows.map(r => r.id).sort().join('\n')).digest('hex');
const fx = 1.082;
const order = (a, b) => a - b;

export function calibration(catalog, training, sales) {
  const ratios = Object.entries(sales).filter(([id, s]) => id !== '42233' && !training[id + '-1'] &&
    s.sealed?.[1] >= 5 && s.used?.[1] >= 5 && s.sealed[0] > 0 && s.used[0] > 0)
    .map(([, s]) => s.used[0] / s.sealed[0]).sort(order);
  if (!ratios.length) throw Error('Missing comparable pairs');
  const widths = {};
  for (const [id, ext] of Object.entries(training)) {
    const row = match(catalog.get(id), ext, fx);
    if (!row || !['medium', 'low'].includes(row.confidence)) continue;
    const state = catalog.get(id).valuation[ext.condition];
    if (state.independent_family_count !== 1) continue;
    const key = ext.condition === 'used' ? 'used' : row.confidence;
    (widths[key] ??= []).push(Math.abs(row.reference / row.prediction - 1));
  }
  const n = ratios.length;
  const median = (ratios[Math.floor((n - 1) / 2)] + ratios[Math.floor(n / 2)]) / 2;
  const bands = Object.fromEntries(Object.entries(widths).map(([key, values]) => {
    const radius = values.sort(order)[Math.ceil(0.75 * values.length) - 1];
    return [key, { n: values.length, radius, floor: Math.ceil(radius * 20) / 20 }];
  }));
  return { pairs: n, median, ratio: Math.round(median * 100) / 100, bands };
}

export function evaluate(catalog, training, sales, holdout) {
  const sealed = [], used = [], masked = [], missing = [];
  for (const [id, ext] of Object.entries(holdout)) {
    if (Object.hasOwn(training, id) || Object.hasOwn(sales, id.split('-')[0])) throw Error('Holdout overlaps original data');
    const set = catalog.get(id);
    if (!set || set.year !== ext.year || set.value_withheld || set.coming_soon) continue;
    const row = match(set, ext, fx);
    if (row) (ext.condition === 'new' ? sealed : used).push(row);
    if (ext.condition !== 'used' || !set.valuation?.read_enabled || set.valuation.currency !== 'USD') continue;
    const price = holdingValue(set, 'sealed');
    if (!(price > 0)) continue;
    const item = { id, prediction: price, reference: ext.eur * fx };
    if (row) masked.push(item);
    else if (!set.ebay_used_value && !set.used_value && !set.valuation.used?.fair_value) missing.push(item);
  }
  function report(rows, condition) {
    const after = rows.map(r => {
      const { low, high } = calibratedRange(catalog.get(r.id).valuation[condition]);
      return { ...r, low, high };
    });
    return { before: score(rows), after: score(after), themes: new Set(rows.map(r => r.theme)).size, ids: ids(rows) };
  }
  const compareFallback = rows => ({ sealed: score(rows), estimated: score(rows.map(r => ({
    ...r, prediction: conditionQuote('used_good', r.prediction, 0).value,
  }))) });
  const selected = sample(sealed);
  return { sealed: report(selected, 'new'), allSealed: score(sealed),
    used: report(used, 'used'), masked: compareFallback(masked), missing: compareFallback(missing),
    confidence: Object.fromEntries(['medium', 'low', 'estimated'].map(c =>
      [c, report(selected.filter(r => r.confidence === c), 'new')])),
    status: Object.fromEntries(['retired', 'inStock', 'other'].map(s =>
      [s, score(selected.filter(r => r.status === s))])) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [directory, secondFile] = process.argv.slice(2);
  const pages = join(directory, 'pages');
  const rows = readdirSync(pages).filter(p => /^\d+\.json$/.test(p)).flatMap(p => read(join(pages, p)).sets);
  const catalog = new Map(rows.map(r => [r.set_num, r]));
  if (!rows.length || rows.length !== catalog.size) throw Error('Missing or duplicate catalog');
  const training = read(join(directory, 'bn.json')), sales = read(join(directory, 'market.json'));
  const fit = calibration(catalog, training, sales);
  if (conditionQuote('used_good', 100, 0).value !== fit.ratio * 100) throw Error('Used reference differs from calibration');
  for (const [key, { floor }] of Object.entries(fit.bands)) {
    const band = calibratedRange({ condition: key === 'used' ? 'used_complete' : 'new_sealed',
      confidence: key === 'used' ? 'low' : key, fair_value: 100, low: 99, high: 101, independent_family_count: 1 });
    if (band.high !== 100 + 100 * floor) throw Error('Width differs from calibration for ' + key);
  }
  const result = evaluate(catalog, training, sales, read(secondFile));
  const offline = read(new URL('../public/data/seed-catalog.json', import.meta.url));
  const check = replay(rows, new Map(offline.sets.map(r => [r.set_num, r])));
  console.log(JSON.stringify({ fit, ...result, check }, null, 2));
}
