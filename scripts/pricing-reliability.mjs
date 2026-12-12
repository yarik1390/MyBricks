// Offline replay against the archived public catalog. It lacks seller data,
// per-provider timestamps and history. Never use these scores for a live set.
import { readFileSync } from 'node:fs';
import { loadCatalog } from './pricing-experiment.mjs';
import { family, observation } from './pricing-candidate.mjs';
import { reviewQuote } from '../worker/src/lib/pricing-reliability.ts';

const [directory, date, usdPerEur, ...files] = process.argv.slice(2);
const now = Date.parse(date + 'T23:59:59Z');
const fx = Number(usdPerEur);
if (!files.length || !Number.isFinite(now) || !Number.isFinite(fx) || fx <= 0) {
  throw Error('Expected catalog directory, YYYY-MM-DD, USD per EUR and reference file(s)');
}
const catalog = loadCatalog(directory);
const rows = new Map(), counts = {};
for (const [id, set] of catalog) {
  for (const [key, grade] of [['new', 'sealed'], ['used', 'used']]) {
    if (!observation(set, grade, new Date(now).getUTCFullYear())) continue;
    const q = set.valuation[key];
    const review = reviewQuote({
      ...q, basis_json: JSON.stringify(q.basis),
      annual: set.pc_sales_volume, sealed: set.valuation.new?.fair_value,
    }, now);
    const band = review.score >= 70 ? 'high' : review.score >= 50 ? 'mid' : 'low';
    for (const metric of ['quotes', band, ...review.flags, ...(review.stale ? ['stale'] : [])]) {
      const field = key + '-' + metric;
      counts[field] = (counts[field] || 0) + 1;
    }
    rows.set(id + '/' + key, { band, flagged: !!review.flags.length, price: q.fair_value });
  }
}
const seen = new Set();
const samples = files.map(file => {
  const groups = {};
  for (const [id, label] of Object.entries(JSON.parse(readFileSync(file, 'utf8')))) {
    if (seen.has(family(id)) || !['new', 'used'].includes(label.condition) ||
        !Number.isFinite(label.eur) || label.eur <= 0 || !Number.isInteger(label.year)) {
      throw Error('Repeated set family or invalid reference ' + id);
    }
    seen.add(family(id));
    const row = rows.get(id + '/' + label.condition);
    if (!row || catalog.get(id).year !== label.year) continue;
    for (const key of [row.band, 'total', row.flagged ? 'flagged' : 'clear']) {
      const bucket = groups[label.condition + '-' + key] ??= [];
      bucket.push(Math.abs(row.price / (label.eur * fx) - 1) * 100);
    }
  }
  return Object.fromEntries(Object.entries(groups).map(([key, values]) => {
    values.sort((a, b) => a - b);
    const n = values.length;
    const median = (values[Math.floor(n / 2)] + values[Math.floor((n - 1) / 2)]) / 2;
    return [key, { n, medianAbsDifferencePct: Number(median.toFixed(2)) }];
  }));
});
console.log(JSON.stringify({ sets: catalog.size, counts, samples }, null, 2));
