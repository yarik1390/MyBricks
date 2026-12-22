// Private, offline prospective validation. No D1 writes or provider calls.
// See docs/sales-pilot.md for the evidence and review protocol.
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { observation, family } from './pricing-candidate.mjs';
import { loadCatalog } from './pricing-experiment.mjs';
import { score } from './pricing-audit.mjs';
import { reviewQuote } from '../worker/src/lib/pricing-reliability.ts';

const digest = value => createHash('sha256').update(value).digest('hex');
const fingerprint = obj => digest(JSON.stringify(obj));
const day = 86400000;
const today = () => new Date().toISOString().slice(0, 10);
const validDay = d => /^\d{4}-\d\d-\d\d$/.test(d) && Number.isFinite(Date.parse(d)) &&
  new Date(d).toISOString().slice(0, 10) === d;
const token = s => /^[a-f0-9]{32}$/.test(s);
const money = s => /^(0|[1-9]\d{0,7})(\.\d{1,2})?$/.test(s);
const gradeNames = ['sealed', 'used_complete'];
const markets = ['FR','DE','NL','US','GB','CA','AU'];
const cells = gradeNames.flatMap(g => ['thin','comparison'].map(v => g + '/' + v));
const target = 50;
const fields = {
  sales: 'order,seller,set_num,grade,sold_on,market,venue,quantity,currency,subtotal,shipping,tax,fees,usd_per_unit,fx_date,fx_source,status,lot',
  consent: 'seller,valid_from,valid_until,status',
  reviews: 'fingerprint,reviewer,reviewed_on,decision',
};

// Strict CSV subset. Each field is a single token, optionally double-quoted.
// Reject unexpected columns rather than copying names, addresses or notes.
function readTable(dir, name) {
  const keys = fields[name].split(',');
  const lines = readFileSync(join(dir, name + '.csv'), 'utf8').replace(/^\uFEFF/, '').trimEnd().split(/\r?\n/);
  const rows = lines.map((line, i) => {
    const values = line.split(',').map(s => s.replace(/^"([^"]*)"$/, '$1'));
    if (values.length !== keys.length || values.some(s => !/^[a-zA-Z0-9_.-]*$/.test(s))) {
      throw Error('Invalid columns or characters in ' + name + ' line ' + (i + 1));
    }
    return Object.fromEntries(keys.map((key, j) => [key, values[j]]));
  });
  if (Object.values(rows.shift()).join(',') !== fields[name]) throw Error('Unexpected header in ' + name);
  return rows;
}

// Hash the actual redacted documents. A human must still verify authenticity,
// ownership, grade and settlement. File presence cannot confer approval.
function proof(dir, id) {
  if (!token(id)) return null;
  const path = join(dir, id + '.pdf');
  if (!existsSync(path)) return null;
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.size > 20000000) return null;
  const bytes = readFileSync(path);
  return bytes.subarray(0, 5).toString() === '%PDF-' && bytes.subarray(-1024).includes('%%EOF') ? digest(bytes) : null;
}

export function freezeQuotes(catalog, date) {
  if (!validDay(date) || date > today()) throw Error('Invalid freeze date');
  const quotes = [];
  for (const [id, set] of catalog) {
    for (const grade of gradeNames) {
      const sealed = grade === 'sealed';
      if (!observation(set, sealed ? 'sealed' : 'used', Number(date.slice(0, 4)))) continue;
      const v = set.valuation[sealed ? 'new' : 'used'];
      if (!Number.isFinite(Date.parse(v.as_of)) || Date.parse(v.as_of) >= Date.parse(date) + day) continue;
      if (!Array.isArray(v.basis) || !v.basis.length || v.basis.some(b => !b.provider_family)) continue;
      // Do not archive partner-specific prices, identities or URLs.
      const families = [...new Set(v.basis.map(b => b.sources.some(s => /^(pricecharting|ebay)/i.test(s))
        ? 'ebay_market' : b.provider_family))].sort();
      if (families.some(f => /^(bricklink|brickowl|brickpicker|stockx|brickeconomy)/i.test(f))) continue;
      const volume = set.pc_sales_volume;
      const liquidity = Number.isInteger(volume) && volume > 0 ? (volume < 20 ? 'thin' : 'comparison') : 'unknown';
      const review = reviewQuote({ ...v, basis_json: JSON.stringify(v.basis), annual: volume,
        sealed: set.valuation.new?.fair_value }, Date.parse(date) + day - 1);
      quotes.push({ id, grade, liquidity, prediction: v.fair_value, low: v.low, high: v.high,
        families, score: review.score, stale: review.stale, as_of: v.as_of });
    }
  }
  if (!quotes.length) throw Error('No eligible quotes');
  return { version: 1, date, sets: catalog.size, quotes };
}

function quoteIndex(snapshots, pins, date) {
  if (!pins.length || pins.length !== snapshots.length) throw Error('Missing freeze digest');
  const dates = new Set(), byKey = new Map();
  for (const [i, shot] of snapshots.entries()) {
    if (!/^[a-f0-9]{64}$/.test(pins[i]) || fingerprint(shot) !== pins[i] || shot.version !== 1 ||
        !validDay(shot.date) || shot.date > date || dates.has(shot.date)) throw Error('Invalid or duplicate freeze');
    dates.add(shot.date);
    const seen = new Set();
    for (const q of shot.quotes) {
      const key = q.id + '/' + q.grade;
      if (seen.has(key)) throw Error('Duplicate frozen quote');
      seen.add(key);
      if (!byKey.has(key)) byKey.set(key, []);
      byKey.get(key).push({ ...q, frozen: shot.date, pin: pins[i] });
    }
  }
  for (const series of byKey.values()) series.sort((a,b) => b.frozen.localeCompare(a.frozen));
  return byKey;
}

function unique(rows, key) {
  const map = new Map();
  for (const row of rows) {
    if (map.has(row[key])) throw Error('Conflicting or duplicate ' + key + ' records');
    map.set(row[key], row);
  }
  return map;
}

function reason(r, consent, date) {
  if (!token(r.seller) || !token(r.order) || !/^[a-zA-Z0-9._-]{1,64}$/.test(r.set_num)) return 'identity';
  if (!consent || consent.status !== 'active' || !validDay(consent.valid_from) || !validDay(consent.valid_until) ||
      r.sold_on < consent.valid_from || date > consent.valid_until || !consent.proof) return 'permission';
  if (!validDay(r.sold_on) || r.sold_on > date) return 'sale_date';
  if (r.status !== 'settled' || r.lot !== 'single_set') return 'unsettled_or_bundle';
  if (!gradeNames.includes(r.grade) || !markets.includes(r.market)) return 'grade_or_market';
  if (!['direct','shop','ebay_market','bricklink'].includes(r.venue)) return 'venue';
  if (!/^[1-9]\d{0,4}$/.test(r.quantity) || ![r.subtotal,r.shipping,r.tax,r.fees].every(money) ||
      Number(r.subtotal) <= 0) return 'amount';
  if (!['USD','EUR','GBP','CAD','AUD'].includes(r.currency)) return 'currency';
  if (r.currency === 'USD') {
    if (r.usd_per_unit !== '1' || r.fx_date !== r.sold_on || r.fx_source !== 'USD') return 'fx';
  } else if (!/^(0|[1-9]\d?)(\.\d{1,10})?$/.test(r.usd_per_unit) || Number(r.usd_per_unit) <= 0 ||
      !validDay(r.fx_date) || r.fx_date > r.sold_on || Date.parse(r.sold_on)-Date.parse(r.fx_date) > 7*day ||
      r.fx_source !== 'ECB') return 'fx';
  return null;
}

// Two-way pigeonhole bootstrap. Resample whole seller and set-family clusters
// independently and weight each row by the product of their multiplicities.
function interval(rows) {
  const sellers = [...new Set(rows.map(r => r.seller))], sets = [...new Set(rows.map(r => family(r.id)))];
  if (sets.length < 5 || sellers.length < 5 || rows.length < 20) return null;
  let seed = 20261213;
  function weights(ids) {
    const w = new Map();
    for (let i=0; i<ids.length; i++) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      const id = ids[Math.floor(seed / 4294967296 * ids.length)];
      w.set(id, (w.get(id) || 0) + 1);
    }
    return w;
  }
  const estimates = [];
  for (let i=0; i<1000; i++) {
    const a = weights(sellers), b = weights(sets), sample = [];
    for (const r of rows) {
      const n = (a.get(r.seller) || 0) * (b.get(family(r.id)) || 0);
      for (let j=0; j<n; j++) sample.push(r);
    }
    if (sample.length) estimates.push(score(sample).medianAbsPct);
  }
  estimates.sort((a,b) => a-b);
  return estimates.length < 950 ? null : [estimates[Math.floor(estimates.length*.025)], estimates[Math.ceil(estimates.length*.975)-1]];
}

function metrics(rows) {
  if (rows.length < 20 || new Set(rows.map(r => r.seller)).size < 5) return null;
  const m = score(rows);
  return { ...m, within10Pct: Math.round(1000*m.within10/m.n)/10, medianAbsPct95: interval(rows) };
}

export function evaluate({ snapshots, pins, sales, consent, reviews, date }) {
  if (!validDay(date) || date > today()) throw Error('Invalid audit day');
  const frozen = quoteIndex(snapshots, pins, date);
  const grants = unique(consent, 'seller'), approvals = unique(reviews, 'fingerprint');
  const counts = new Map(), queue = [], eligible = [], reasons = {};
  // Reject every occurrence, even if a later record is a refund, or if the
  // same receipt came in through two partners. Never prefer the nicer price.
  for (const r of sales) for (const key of [r.order, r.proof].filter(Boolean)) counts.set(key, (counts.get(key) || 0)+1);
  let verified = 0, matched = 0;
  for (const [i, r] of sales.entries()) {
    const grant = grants.get(r.seller);
    let status = reason(r, grant, date);
    if (!status && (!r.proof || r.proof === grant.proof)) status = 'missing_evidence';
    if (!status && (counts.get(r.order) !== 1 || counts.get(r.proof) !== 1)) status = 'duplicate';
    const key = fingerprint([r,grant]);
    const check = approvals.get(key);
    if (!status && (!check || !token(check.reviewer) || check.reviewer === r.seller ||
        !validDay(check.reviewed_on) || check.reviewed_on < r.sold_on || check.reviewed_on > date ||
        check.decision !== 'verified')) status = check?.decision === 'rejected' ? 'rejected' : 'needs_review';
    if (!status) {
      verified++;
      const series = frozen.get(r.set_num + '/' + r.grade) || [];
      const q = series.find(v => v.frozen < r.sold_on && Date.parse(r.sold_on)-Date.parse(v.frozen) <= 14*day);
      if (!q) status = 'no_prior_quote';
      else if (q.families.includes(r.venue)) status = 'shared_source';
      else if (q.liquidity === 'unknown') status = 'unknown_volume';
      else {
        matched++;
        eligible.push({ ...q, ...r, fingerprint: key, reviewer: check.reviewer, reviewed_on: check.reviewed_on,
          reference: Number(r.subtotal) * Number(r.usd_per_unit) / Number(r.quantity),
          rank: digest('BV-sales-pilot-v1/' + r.order) });
      }
    }
    if (status) reasons[status] = (reasons[status] || 0) + 1;
    queue.push({ line: i+2, fingerprint: key, status: status || 'eligible' });
  }
  const selected = [], progress = {};
  eligible.sort((a,b) => a.rank.localeCompare(b.rank));
  for (const cell of cells) {
    const pool = eligible.filter(r => r.grade + '/' + r.liquidity === cell);
    const chosen = pool.slice(0, target);
    selected.push(...chosen);
    progress[cell] = { available: pool.length, selected: chosen.length, remaining: target-chosen.length, metrics: metrics(chosen) };
  }
  const groups = (keys, pick) => Object.fromEntries(keys.map(key => [key, metrics(selected.filter(r => pick(r) === key))]));
  const enoughSellers = [...new Set(selected.map(r => r.market))].every(m =>
    new Set(selected.filter(r => r.market === m).map(r => r.seller)).size >= 5);
  const complete = selected.length === target*cells.length && enoughSellers && cells.every(c => progress[c].metrics);
  const report = { date, pins, submitted: sales.length, verified, matched, reasons, progress,
    target: target*cells.length, selected: selected.length, complete,
    marketSellerMinimumMet: selected.length > 0 && enoughSellers,
    matchPct: verified ? Math.round(1000 * matched/verified)/10 : null,
    abstentionPct: verified ? Math.round(1000 * (reasons.no_prior_quote || 0)/verified)/10 : null,
    overall: complete ? metrics(selected) : null,
    byGrade: groups(gradeNames,r => r.grade), byMarket: groups(markets,r => r.market),
    bySupport: groups(['below50','50to69','70plus'],r => r.score < 50 ? 'below50' : r.score < 70 ? '50to69' : '70plus') };
  return { report, selected, queue };
}

// Replace only this tool's own private output. A revoked sale must not live
// on in a run history or remain selected if the next validation fails.
export function runAudit(dir, pins, date) {
  const path = join(dir, 'pilot-results.json');
  const tag = 'BricksVault-private-pilot-1';
  if (existsSync(path) && (!lstatSync(path).isFile() || JSON.parse(readFileSync(path,'utf8')).format !== tag)) {
    throw Error('Unexpected results file');
  }
  function save(result) {
    const tmp = path + '.' + process.pid + '.tmp';
    write(tmp, JSON.stringify({ format:tag, ...result }, null, 2) + '\n');
    renameSync(tmp, path);
  }
  save({ invalid: true });
  const result = audit(dir, pins, date);
  save(result);
  return result.report;
}

function write(path, content) {
  writeFileSync(path, content, { mode: 0o600, flag: 'wx' });
}

export function addFreeze(dir, catalog, date) {
  const shot = freezeQuotes(catalog, date);
  const pin = fingerprint(shot);
  write(join(dir, pin + '.json'), JSON.stringify(shot));
  return { date, pin, sets: shot.sets, quotes: shot.quotes.length };
}

export function initialize(dir) {
  mkdirSync(dir, { mode: 0o700 });
  for (const folder of ['receipts','permissions']) mkdirSync(join(dir,folder), { mode: 0o700 });
  for (const name of Object.keys(fields)) write(join(dir,name + '.csv'),fields[name] + '\n');
}

export function audit(dir, pins, date) {
  if (pins.some(pin => !/^[a-f0-9]{64}$/.test(pin))) throw Error('Invalid pin');
  const snapshots = pins.map(pin => JSON.parse(readFileSync(join(dir, pin + '.json'), 'utf8')));
  const sales = readTable(dir, 'sales').map(r => ({ ...r, proof: proof(join(dir,'receipts'), r.order) }));
  const consent = readTable(dir, 'consent').map(r => ({ ...r, proof: proof(join(dir,'permissions'), r.seller) }));
  return evaluate({ snapshots, pins, sales, consent, reviews: readTable(dir, 'reviews'), date });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [action, root, ...args] = process.argv.slice(2);
  if (!root || !args.length || !['init','freeze','audit'].includes(action)) {
    throw Error('Use init DIR CATALOG, freeze DIR CATALOG or audit DIR PIN [PIN ...]');
  }
  const dir = resolve(realpathSync(dirname(resolve(root))), basename(resolve(root)));
  const repo = fileURLToPath(new URL('../', import.meta.url));
  const rel = relative(repo, dir);
  if (!rel.startsWith('..' + sep) || (existsSync(dir) && lstatSync(dir).isSymbolicLink())) {
    throw Error('Use a private working directory outside the repository');
  }
  if (action === 'audit') {
    console.log(JSON.stringify(runAudit(dir, args, today()),null,2));
  } else {
    if (args.length !== 1) throw Error('Expected one catalog directory');
    const catalog = loadCatalog(args[0]);
    if (action === 'init') initialize(dir);
    console.log(JSON.stringify(addFreeze(dir,catalog,today())));
  }
}
