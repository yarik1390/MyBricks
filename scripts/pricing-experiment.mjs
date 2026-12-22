// Run freeze before looking at test labels. All inputs and outputs stay local.
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { contrast, family, hash, observation, predict, train } from './pricing-candidate.mjs';
import { score } from './pricing-audit.mjs';

const read = file => JSON.parse(readFileSync(file, 'utf8'));
const valid = n => Number.isFinite(n) && n > 0;
const digest = value => hash(JSON.stringify(value));
const segments = ['sealed', 'used', 'proxy'];
const byId = (a, b) => a.id.localeCompare(b.id);

export function loadCatalog(directory) {
  const dir = join(directory, 'pages');
  const pages = readdirSync(dir).filter(p => /^\d+\.json$/.test(p))
    .sort((a, b) => parseInt(a, 10) - parseInt(b, 10));
  const sets = new Map();
  let total;
  for (const page of pages) {
    const data = read(join(dir, page));
    total ??= data.total;
    if (parseInt(page, 10) !== sets.size || data.search_degraded || data.total !== total || !data.sets.length)
      throw Error('Incomplete or degraded catalog page ' + page);
    for (const set of data.sets) {
      if (!set.set_num || sets.has(set.set_num)) throw Error('Missing or duplicate catalog ID');
      sets.set(set.set_num, set);
    }
  }
  if (!total || total !== sets.size) throw Error('Catalog count mismatch');
  return sets;
}

function checkReferences(labels, exclude) {
  const ids = new Set(exclude);
  for (const [id, label] of Object.entries(labels)) {
    const key = family(id);
    if (ids.has(key)) throw Error('Repeated or overlapping set family ' + key);
    if (!/^.+-\d+$/.test(id) || !valid(label.eur) || !Number.isInteger(label.year) ||
        !['new', 'used'].includes(label.condition)) throw Error('Invalid reference ' + id);
    ids.add(key);
  }
  return ids;
}

export function freeze(catalog, training, year, fx) {
  if (!valid(fx) || !Number.isInteger(year)) throw Error('Invalid year or USD per EUR');
  const excluded = checkReferences(training, []);
  const models = {}, quotes = [];
  for (const segment of segments) {
    const input = [];
    for (const [id, label] of Object.entries(training)) {
      const set = catalog.get(id);
      if (set?.year !== label.year || (segment === 'sealed') !== (label.condition === 'new')) continue;
      const row = observation(set, segment, year, true);
      if (row) input.push({ ...row, reference: label.eur * fx });
    }
    const model = models[segment] = train(input);
    for (const set of catalog.values()) {
      if (excluded.has(family(set.set_num))) continue;
      const row = observation(set, segment, year);
      if (!row) continue;
      const { features, ...metadata } = row;
      quotes.push({ ...metadata, year: set.year, ...predict(model, row), ...contrast(set, row) });
    }
  }
  const data = { format: 1, year, fx, trainingHash: digest(training), excluded: [...excluded].sort(),
    models, quotes: quotes.sort(byId) };
  return { data, fingerprint: digest(data) };
}

const median = values => {
  const x = values.sort((a, b) => a - b);
  return (x[Math.floor((x.length - 1) / 2)] + x[Math.floor(x.length / 2)]) / 2;
};
const round = x => Math.round(x * 100) / 100;

// Paired bootstrap, sampling whole sets with replacement within a segment.
export function interval(rows, repeats = 2000) {
  if (rows.length < 2) return null;
  let seed = 12122026;
  const errors = rows.map(r => [r.baseline, r.candidate].map(p => Math.abs(p / r.reference - 1) * 100));
  const deltas = [];
  for (let b = 0; b < repeats; b++) {
    const before = [], after = [];
    for (let i = 0; i < errors.length; i++) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      const [x, y] = errors[Math.floor(seed / 4294967296 * errors.length)];
      before.push(x);
      after.push(y);
    }
    deltas.push(median(after) - median(before));
  }
  deltas.sort((a, b) => a - b);
  return [round(deltas[Math.floor(repeats * 0.025)]), round(deltas[Math.ceil(repeats * 0.975) - 1])];
}

function compare(rows) {
  const metrics = key => score(rows.map(r => ({ prediction: r[key], reference: r.reference })));
  const before = metrics('baseline'), after = metrics('candidate');
  const better = rows.filter(r => Math.abs(r.baseline - r.reference) > Math.abs(r.candidate - r.reference)).length;
  return { before, after, better, unchanged: rows.filter(r => r.baseline === r.candidate).length };
}

function diagnostics(rows) {
  const adjusted = rows.map(r => ({ ...r, candidate: r.comparison }));
  return { ...compare(adjusted), interval: interval(adjusted),
    affected: compare(adjusted.filter(r => r.reason !== 'unchanged')) };
}

export function summarize(rows) {
  const sorted = [...rows].sort(byId);
  const groups = {};
  for (const key of ['segment', 'status', 'theme', 'liquidity', 'ageBand', 'source', 'confidence', 'risk']) {
    const readKey = r => key === 'ageBand' ? (r.age < 5 ? '0-4' : r.age < 15 ? '5-14' : '15+') : r[key];
    groups[key] = Object.fromEntries([...new Set(rows.map(readKey))].sort().map(k =>
      [k, compare(rows.filter(r => readKey(r) === k))]));
  }
  const misses = key => rows.toSorted((a, b) =>
    Math.abs(b[key] / b.reference - 1) - Math.abs(a[key] / a.reference - 1)).slice(0, 10);
  return { ...compare(sorted), interval: interval(sorted), contrast: diagnostics(sorted), groups,
    ids: hash(rows.map(r => r.id).sort().join('\n')), topBaseline: misses('baseline'), topCandidate: misses('candidate') };
}

export function evaluate(snapshot, cohorts, market = {}) {
  const { data, fingerprint } = snapshot;
  if (data.format !== 1 || digest(data) !== fingerprint) throw Error('Frozen data changed');
  const lookup = new Map(data.quotes.map(r => [r.id + '/' + r.segment, r]));
  const result = { fingerprint, reports: {} };
  let excluded = new Set([...data.excluded, ...Object.keys(market)]);
  for (const [name, labels] of Object.entries(cohorts)) {
    excluded = checkReferences(labels, excluded);
    const rows = [], skipped = [];
    for (const [id, label] of Object.entries(labels)) {
      const row = label.condition === 'new' ? lookup.get(id + '/sealed')
        : lookup.get(id + '/used') ?? lookup.get(id + '/proxy');
      if (!row || row.year !== label.year) { skipped.push(id); continue; }
      rows.push({ ...row, reference: label.eur * data.fx });
    }
    const parts = Object.fromEntries(segments.map(k => [k, summarize(rows.filter(r => r.segment === k))]));
    result.reports[name] = { labels: Object.keys(labels).length, skipped,
      direct: summarize(rows.filter(r => r.segment !== 'proxy')), ...parts };
  }
  // eBay shares source exposure with BricksVault. Use only as a transfer check.
  result.transfer = {};
  for (const segment of ['sealed', 'used']) {
    const rows = [];
    for (const [base, sale] of Object.entries(market)) {
      const row = lookup.get(base + '-1/' + segment);
      const [reference, count] = sale[segment] ?? [];
      if (row && base !== '42233' && valid(reference) && Number.isInteger(count) && count >= 5)
        rows.push({ ...row, reference });
    }
    result.transfer[segment] = summarize(rows);
  }
  return result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [action, file, directory, ...args] = process.argv.slice(2);
  if (action === 'freeze' && args.length === 2) {
    const snapshot = freeze(loadCatalog(directory), read(join(directory, 'bn.json')), Number(args[0]), Number(args[1]));
    writeFileSync(file, JSON.stringify(snapshot), { flag: 'wx', mode: 0o600 });
    console.log(JSON.stringify({ fingerprint: snapshot.fingerprint, models: Object.fromEntries(
      Object.entries(snapshot.data.models).map(([k, m]) => [k, { chosen: m.chosen, validation: m.validation }])) }, null, 2));
  } else if (action === 'score' && args.length) {
    const snapshot = read(file);
    if (snapshot.data.trainingHash !== digest(read(join(directory, 'bn.json')))) throw Error('Wrong training file');
    const cohorts = Object.fromEntries(args.map((path, i) => ['sample' + (i + 1), read(path)]));
    console.log(JSON.stringify(evaluate(snapshot, cohorts, read(join(directory, 'market.json'))), null, 2));
  } else {
    throw Error('Use freeze FILE SNAPSHOT YEAR USD_PER_EUR or score FILE SNAPSHOT SAMPLE.json [...]');
  }
}
