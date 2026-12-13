// Offline experiment only. Coefficients and third-party labels never enter the app.
import { createHash } from 'node:crypto';
import { score } from './pricing-audit.mjs';
import { holdingQuote } from '../public/js/lib/pure-core.js';

export const hash = value => createHash('sha256').update(value).digest('hex');
export const family = id => id.replace(/-\d+$/, '');
const positive = x => Number.isFinite(x) && x > 0;
const clip = (x, bound) => Math.min(bound, Math.max(-bound, x));
const logRatio = (a, b) => positive(a) && positive(b) ? clip(Math.log(a / b), 2) : 0;
const fold = id => Number.parseInt(hash('BV-round3/' + family(id)).slice(0, 8), 16) % 5;
const cents = v => Math.max(0.01, Math.round(v * 100) / 100);
const segments = ['sealed', 'used', 'proxy'];

// Build features from the catalog alone. In particular, price bands, theme and
// volume must never come from the reference venue. Mask all used evidence when
// learning a proxy, even if a used quote was available for that training set.
export function observation(set, segment, year, mask = false) {
  if (!segments.includes(segment)) throw Error('Unknown segment');
  const v = set?.valuation;
  if (!set || set.value_withheld || set.coming_soon || !v?.read_enabled || v.currency !== 'USD' ||
      !Number.isInteger(year) || !Number.isInteger(set.year) || set.year > year) return null;
  const used = segment === 'used';
  const proxy = segment === 'proxy';
  const state = used ? v.used : v.new;
  if (!state || state.completeness !== (used ? 'complete' : 'sealed') ||
      state.condition !== (used ? 'used_complete' : 'new_sealed') || !positive(state.fair_value)) return null;
  if (/brick[ _-]?owl/i.test(JSON.stringify([v.new?.basis, v.used?.basis]))) throw Error('Benchmark source in valuation');
  const holding = holdingQuote(set, used || proxy ? 'used_good' : 'sealed');
  if (proxy && !mask && holding.basis !== 'used_estimate') return null;
  const price = state.fair_value;
  const baseline = proxy && mask
    ? holdingQuote({ valuation: { read_enabled: true, new: v.new } }, 'used_good').value
    : holding.value;
  if (!positive(baseline) || (!proxy && baseline !== price)) return null;
  const age = year - set.year;
  const status = set.retired ? 'retired' : set.lego_in_stock === 1 ? 'stock' : 'other';
  const volume = positive(set.sales_volume) ? set.sales_volume : null;
  const liquidity = !volume ? 'unknown' : volume < 20 ? 'under20' : volume < 100 ? '20to99' : '100plus';
  const source = state.basis?.some(b => b.sources?.includes(used ? 'ebay_sold_used' : 'ebay_sold_new'))
    ? 'soldFeed' : state.basis?.some(b => b.sources?.includes('pricecharting')) ? 'guide' : 'other';
  const theme = set.theme || 'unknown';
  const features = {
    intercept: 1, price: logRatio(price, 80), age: Math.log1p(age) - 2,
    retired: Number(status === 'retired'), stock: Number(status === 'stock'),
    mature: Number(age >= 15), pieces: logRatio(set.pieces, 400),
    figs: Math.log1p(Math.max(0, set.minifigs || 0)) - 1,
    retailGap: logRatio(set.retail_price, price), noRetail: Number(!positive(set.retail_price)),
    otherGrade: proxy ? 0 : logRatio(used ? v.new?.fair_value : v.used?.fair_value, price),
    noOther: proxy ? 0 : Number(!positive(used ? v.new?.fair_value : v.used?.fair_value)),
    ['theme/' + theme]: 1,
    'evidence/volume': logRatio(volume, 60), 'evidence/noVolume': Number(!volume),
    'evidence/score': (Number(state.confidence_score || 0) - 50) / 50,
    'evidence/stale': Number(!!state.flags?.includes('stale_source')),
    ['evidence/' + source]: 1,
  };
  return { id: set.set_num, segment, baseline, age, status, theme, liquidity, source,
    confidence: state.confidence, features };
}

// Penalized robust regression in log space. Each pass solves a weighted ridge
// problem by coordinate descent. Large residuals have bounded influence.
function fit(rows, variant, target = r => Math.log(r.reference / r.baseline)) {
  const columns = new Map();
  const residual = rows.map(target);
  if (!residual.every(Number.isFinite)) throw Error('Invalid target');
  rows.forEach(({ features }, i) => {
    for (const [key, x] of Object.entries(features)) {
      if (!Number.isFinite(x)) throw Error('Invalid feature ' + key);
      if (!x || (key.startsWith('theme/') && variant === 'structure') ||
          (key.startsWith('evidence/') && variant !== 'full')) continue;
      if (!columns.has(key)) columns.set(key, []);
      columns.get(key).push([i, x]);
    }
  });
  const weights = {};
  for (let pass = 0; pass < 6; pass++) {
    const w = residual.map(e => Math.min(1, 0.18 / Math.max(1e-8, Math.abs(e))));
    for (let step = 0; step < 35; step++) {
      let largest = 0;
      for (const [key, column] of columns) {
        const penalty = key === 'intercept' ? 1 : 16;
        const old = weights[key] ?? 0;
        let numerator = -penalty * old, denominator = penalty;
        for (const [i, x] of column) {
          numerator += w[i] * x * residual[i];
          denominator += w[i] * x * x;
        }
        const change = numerator / denominator;
        weights[key] = old + change;
        largest = Math.max(largest, Math.abs(change));
        for (const [i, x] of column) residual[i] -= change * x;
      }
      if (largest < 1e-7) break;
    }
  }
  return weights;
}

const dot = (weights, row) => Object.entries(row.features)
  .reduce((sum, [key, x]) => sum + x * (weights[key] ?? 0), 0);
function adjust(weights, row) {
  return cents(row.baseline * Math.exp(clip(dot(weights, row), Math.log(1.5))));
}

export function train(input) {
  const rows = [...input].sort((a, b) => a.id.localeCompare(b.id));
  if (rows.length < 50 || new Set(rows.map(r => family(r.id))).size !== rows.length ||
      new Set(rows.map(r => r.segment)).size !== 1 || rows.some(r => !positive(r.reference) || !positive(r.baseline)))
    throw Error('Need at least 50 distinct valid training sets per segment');
  const splits = Array.from({ length: 5 }, (_, i) => ({
    fit: rows.filter(r => fold(r.id) !== i), test: rows.filter(r => fold(r.id) === i),
  }));
  if (splits.some(s => s.test.length === 0)) throw Error('Empty validation fold');
  const variants = ['baseline', 'structure', 'themes', 'full'];
  const validation = {};
  let chosen, loss = Infinity, outOfFold;
  for (const name of variants) {
    const predictions = splits.flatMap(split => {
      const weights = name === 'baseline' ? {} : fit(split.fit, name);
      return split.test.map(row => ({ ...row, prediction: name === 'baseline' ? row.baseline : adjust(weights, row) }));
    });
    const m = validation[name] = score(predictions);
    const objective = m.medianAbsPct + 0.25 * m.p90AbsPct;
    if (objective < loss) {
      chosen = name;
      loss = objective;
      outOfFold = predictions;
    }
  }
  // Estimate risk using errors made without fitting the corresponding label.
  // This is a relative ranking, never a probability or a price range.
  const risk = fit(outOfFold, 'full', r => Math.abs(Math.log(r.prediction / r.reference)));
  const ranks = outOfFold.map(r => dot(risk, r)).sort((a, b) => a - b);
  return { segment: rows[0].segment, chosen, validation, risk,
    thresholds: [ranks[Math.floor(rows.length / 3)], ranks[Math.floor(2 * rows.length / 3)]],
    weights: chosen === 'baseline' ? {} : fit(rows, chosen) };
}

export function predict(model, row) {
  if (row.segment !== model.segment) throw Error('Mismatched condition');
  const rank = dot(model.risk, row);
  return { candidate: model.chosen === 'baseline' ? row.baseline : adjust(model.weights, row),
    risk: rank < model.thresholds[0] ? 'lower' : rank < model.thresholds[1] ? 'middle' : 'higher' };
}

// Secondary diagnostic for cross-venue benchmarks. A mixed used category and
// a verified complete set are different targets. Do not serve this as a quote.
export function contrast(set, row) {
  const { baseline, segment } = row;
  const unchanged = { comparison: baseline, reason: 'unchanged' };
  const state = segment === 'sealed' ? set.valuation.new : set.valuation.used;
  if (segment === 'proxy' || state.independent_family_count !== 1) return unchanged;
  const basis = state.basis ?? [];
  const single = (source, grade, signal) => {
    const matches = basis.filter(b => b.sources?.length === 1 && b.sources[0] === source &&
      b.completeness === grade && b.signal_type === signal && b.identity_verified === true && positive(b.value));
    return matches.length === 1 ? matches[0].value : null;
  };
  if (segment === 'sealed') {
    // Limit extreme discrepancies when one guide alone supplies the price.
    const estimate = single('value_model', 'sealed', 'estimate');
    const guide = single('pricecharting', 'sealed', 'sold');
    if (guide !== baseline || !estimate || guide < 2 * estimate) return unchanged;
    return { comparison: cents(guide * Math.max(2 / 3, Math.cbrt(estimate / guide))), reason: 'guideGap' };
  }
  const loose = single('pricecharting', 'unknown', 'sold');
  if (!loose || loose >= baseline || !basis.some(b => b.completeness === 'complete' &&
    b.signal_type === 'sold' && b.sources?.includes('pricecharting') && b.identity_verified === true)) return unchanged;
  return { comparison: cents(baseline * Math.max(2 / 3, Math.cbrt(loose / baseline))), reason: 'mixedUsed' };
}
