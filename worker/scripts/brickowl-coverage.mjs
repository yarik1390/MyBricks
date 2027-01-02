// Brick Owl coverage check (manual, read-only). Run by .github/workflows/brickowl-check.yml.
//
// Inputs (env):
//   BRICKOWL_API_KEY  Brick Owl API key (never printed)
//   OUR_SETS_JSON     path to a JSON file: [{ set_num, category, retired, year,
//                     blended_value, blended_confidence, sold_anchor }]
//   GBP_USD           GBP->USD rate
//
// It uses two whole-catalogue calls (catalog/id_list and catalog/price_history_bulk)
// so the check costs 2 of Brick Owl's daily calls, not one per set.
//
// The repository and its Actions logs are PUBLIC, so this prints only counts and
// ratio percentiles. It never prints or saves a Brick Owl price for any set.
import { readFileSync } from 'node:fs';

const KEY = process.env.BRICKOWL_API_KEY;
if (!KEY) { console.error('BRICKOWL_API_KEY is not set'); process.exit(1); }
const UA = 'BricksVault-coverage-check/1.0 (+https://bricksvault.app)';
const BASE = 'https://api.brickowl.com/v1';
const GBP_USD = Number(process.env.GBP_USD) || 1.27;

async function call(path, params) {
  const qs = new URLSearchParams({ key: KEY, ...params });
  const res = await fetch(`${BASE}/${path}?${qs}`, { headers: { 'User-Agent': UA } });
  const text = await res.text();
  if (!res.ok) {
    // Error bodies are short messages; strip anything that looks like the key just in case.
    throw new Error(`${path}: HTTP ${res.status} ${text.slice(0, 200).split(KEY).join('***')}`);
  }
  return text;
}

// Minimal RFC 4180 CSV parser.
function parseCsv(text) {
  const rows = []; let row = []; let f = ''; let q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"') { if (text[i + 1] === '"') { f += '"'; i++; } else q = false; } else f += c;
    } else if (c === '"') q = true;
    else if (c === ',') { row.push(f); f = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(f); rows.push(row); row = []; f = '';
    } else f += c;
  }
  if (f !== '' || row.length) { row.push(f); rows.push(row); }
  return rows;
}

const describe = (v) => Array.isArray(v) ? `array(${v.length})` : v && typeof v === 'object' ? `object{${Object.keys(v).slice(0, 8).join(',')}}` : typeof v;

// 1) BOID -> set numbers
const idListRaw = await call('catalog/id_list', { type: 'Set', id_type: 'set_number' });
let idList; try { idList = JSON.parse(idListRaw); } catch { idList = null; }
const setsByBoid = new Map();
const addIds = (boid, ids) => {
  for (const x of [].concat(ids || [])) {
    const id = typeof x === 'string' ? x : x?.id;
    const type = typeof x === 'string' ? 'set_number' : (x?.type || 'set_number');
    if (id && /set/i.test(type)) {
      if (!setsByBoid.has(String(boid))) setsByBoid.set(String(boid), new Set());
      setsByBoid.get(String(boid)).add(String(id).includes('-') ? String(id) : `${id}-1`);
    }
  }
};
// Live shape (2026-12-28): { boids: { "<boid>": <ids> } }. <ids> may be a string, a list of
// strings, a list of { id, type } objects, or an object keyed by id type; accept them all.
const looksLikeSetNo = (x) => /^[0-9A-Za-z]+(-\d+)?$/.test(x);
function collectIds(v, typeHint, outIds) {
  if (v == null) return;
  if (typeof v === 'string' || typeof v === 'number') { if (!typeHint || /set/i.test(typeHint)) outIds.push(String(v)); return; }
  if (Array.isArray(v)) { for (const x of v) collectIds(x, typeHint, outIds); return; }
  if (typeof v === 'object') {
    if ('id' in v) { collectIds(v.id, v.type || v.id_type || typeHint, outIds); return; }
    for (const [k, x] of Object.entries(v)) collectIds(x, /^\d+$/.test(k) ? typeHint : k, outIds);
  }
}
const root = idList && typeof idList === 'object' && !Array.isArray(idList) && idList.boids ? idList.boids : idList;
const entries = Array.isArray(root) ? root.map((e) => [e.boid, e.ids ?? e.id ?? e.set_number]) : root && typeof root === 'object' ? Object.entries(root) : [];
const pairs = entries.map(([k, v]) => { const ids = []; collectIds(v, null, ids); return [String(k), ids]; });
for (const [boid, ids] of pairs) addIds(boid, ids.filter(looksLikeSetNo));
const sample = entries[0]?.[1];
console.log(`id_list: response shape ${describe(idList)}, first value ${describe(sample)}${Array.isArray(sample) ? ' of ' + describe(sample[0]) : ''}; mapped ${setsByBoid.size} BOIDs to set numbers`);

// 2) Whole-catalogue price history
const csv = parseCsv(await call('catalog/price_history_bulk', { type: 'set' }));
const header = csv.shift() || [];
console.log(`price_history_bulk: ${csv.length} rows; columns: ${header.join(', ')}`);
const col = (name) => header.indexOf(name);
const iBoid = col('boid');
// The id_list map could be keyed by BOID or by set number. Pick the direction whose
// BOIDs actually appear in the price CSV.
const csvBoids = new Set(csv.map((r) => String(r[iBoid])));
const keyHits = pairs.filter(([k]) => csvBoids.has(k)).length;
const valueHits = pairs.filter(([, ids]) => ids.some((x) => csvBoids.has(x))).length;
console.log(`id_list keys found as CSV BOIDs: ${keyHits}; values found as CSV BOIDs: ${valueHits}`);
if (valueHits > keyHits) {
  setsByBoid.clear();
  for (const [setNo, boids] of pairs) for (const b of boids) addIds(b, [setNo]);
  console.log(`using set-number -> BOID direction; mapped ${setsByBoid.size} BOIDs`);
}
const pick = ['6months_average_new', '2year_average_new', 'current_average_new', '6months_average_used', 'current_total_lots_new', '6months_qty_average_new', '2year_average_used', '6months_qty_average_used', 'current_total_lots_used'];
const bo = new Map(); // set_num -> { field: number }
for (const r of csv) {
  const sets = setsByBoid.get(String(r[iBoid]));
  if (!sets) continue;
  const v = {};
  for (const p of pick) { const i = col(p); const n = i >= 0 && r[i] !== '' ? Number(String(r[i]).replace(/,/g, '')) : NaN; v[p] = Number.isFinite(n) ? n : null; }
  for (const s of sets) bo.set(s, v);
}

// 3) Compare with our catalogue
const ours = JSON.parse(readFileSync(process.env.OUR_SETS_JSON, 'utf8'));
const pct = (arr, p) => { if (!arr.length) return null; const a = [...arr].sort((x, y) => x - y); return +a[Math.min(a.length - 1, Math.floor(p * a.length))].toFixed(2); };
const groups = new Map();
const g = (name) => { if (!groups.has(name)) groups.set(name, { sets: 0, matched: 0, sold6mNew: 0, sold2yNew: 0, askNow: 0, usedSold6m: 0, ratioVsOurValue: [], ratioVsSold: [] }); return groups.get(name); };
for (const s of ours) {
  const conf = s.blended_value > 0 ? (s.blended_confidence || 'unknown') : 'no value';
  const names = ['ALL', `confidence: ${conf}`, `${s.retired ? 'retired' : 'current'}`, `era: ${!s.year ? '?' : s.year < 2000 ? '<2000' : s.year < 2015 ? '2000-14' : '2015+'}`];
  if (s.category) names.push(`category: ${s.category}`);
  const v = bo.get(s.set_num);
  for (const n of names) {
    const x = g(n); x.sets++;
    if (!v) continue;
    x.matched++;
    if (v['6months_average_new'] > 0) x.sold6mNew++;
    if (v['2year_average_new'] > 0) x.sold2yNew++;
    if (v['current_average_new'] > 0 || v['current_total_lots_new'] > 0) x.askNow++;
    if (v['6months_average_used'] > 0) x.usedSold6m++;
    const boUsd = (v['6months_average_new'] || v['2year_average_new'] || 0) * GBP_USD;
    if (boUsd > 0 && s.blended_value > 0) x.ratioVsOurValue.push(boUsd / s.blended_value);
    if (boUsd > 0 && s.sold_anchor > 0) x.ratioVsSold.push(boUsd / s.sold_anchor);
  }
}
const table = {};
for (const [name, x] of [...groups].sort((a, b) => b[1].sets - a[1].sets)) {
  if (x.sets < 20 && name !== 'ALL') continue;
  table[name] = {
    sets: x.sets, matched: x.matched, 'new sold 6m': x.sold6mNew, 'new sold 2y': x.sold2yNew, 'listed now': x.askNow, 'used sold 6m': x.usedSold6m,
    'BO/our p25': pct(x.ratioVsOurValue, 0.25), 'BO/our median': pct(x.ratioVsOurValue, 0.5), 'BO/our p75': pct(x.ratioVsOurValue, 0.75),
    'BO/sold median': pct(x.ratioVsSold, 0.5), 'sold pairs': x.ratioVsSold.length,
  };
}
console.log(`GBP->USD ${GBP_USD}. Ratios use Brick Owl new 6-month average (2-year if no 6-month) vs our value / our sold anchor (BrickLink, PriceCharting or eBay new sold).`);
console.table(table);
// 4) Used prices: which of our used conditions does Brick Owl's "_used" match?
// PriceCharting complete-in-box feeds used_complete, loose feeds loose. Ratios
// and counts only; no per-set prices.
const used = { bo6m: 0, bo2yOnly: 0, boUsedNoOtherSold: 0, boUsedNoUsedValue: 0,
  boVsCib: [], boVsLoose: [], boVsBoNew: [], boVsOurUsed: [], cibVsPcNew: [], looseVsPcNew: [], boQtyVsAvg: [], boCloserToCib: 0, boCloserToLoose: 0, bothPairs: 0 };
for (const s of ours) {
  const v = bo.get(s.set_num);
  if (!v) continue;
  const u6 = v['6months_average_used'] > 0 ? v['6months_average_used'] * GBP_USD : 0;
  const u2 = v['2year_average_used'] > 0 ? v['2year_average_used'] * GBP_USD : 0;
  if (s.pc_cib > 0 && s.pc_new > 0) used.cibVsPcNew.push(s.pc_cib / s.pc_new);
  if (s.pc_loose > 0 && s.pc_new > 0) used.looseVsPcNew.push(s.pc_loose / s.pc_new);
  if (!u6) { if (u2) used.bo2yOnly++; continue; }
  used.bo6m++;
  if (!(s.used_sold_families > 0)) used.boUsedNoOtherSold++;
  if (!(s.our_used > 0)) used.boUsedNoUsedValue++;
  if (s.pc_cib > 0) used.boVsCib.push(u6 / s.pc_cib);
  if (s.pc_loose > 0) used.boVsLoose.push(u6 / s.pc_loose);
  if (s.pc_cib > 0 && s.pc_loose > 0) {
    used.bothPairs++;
    if (Math.abs(Math.log(u6 / s.pc_cib)) <= Math.abs(Math.log(u6 / s.pc_loose))) used.boCloserToCib++; else used.boCloserToLoose++;
  }
  if (v['6months_average_new'] > 0) used.boVsBoNew.push(v['6months_average_used'] / v['6months_average_new']);
  if (s.our_used > 0) used.boVsOurUsed.push(u6 / s.our_used);
  if (v['6months_qty_average_used'] > 0) used.boQtyVsAvg.push(v['6months_qty_average_used'] / v['6months_average_used']);
}
const q = (arr) => ({ n: arr.length, p25: pct(arr, 0.25), median: pct(arr, 0.5), p75: pct(arr, 0.75) });
console.log(`USED: sets with BO used 6m avg ${used.bo6m}; 2y only ${used.bo2yOnly}; of the 6m sets, without any other used sold family ${used.boUsedNoOtherSold}, without a used value now ${used.boUsedNoUsedValue}`);
console.log(`USED: of ${used.bothPairs} sets with PC CIB and PC loose, BO used is closer to CIB on ${used.boCloserToCib}, to loose on ${used.boCloserToLoose}`);
console.table({
  'BO used / PC complete (CIB)': q(used.boVsCib),
  'BO used / PC loose': q(used.boVsLoose),
  'BO used / BO new (6m)': q(used.boVsBoNew),
  'BO used / our used value': q(used.boVsOurUsed),
  'PC CIB / PC new': q(used.cibVsPcNew),
  'PC loose / PC new': q(used.looseVsPcNew),
  'BO used qty-avg / avg': q(used.boQtyVsAvg),
});
const quota = await call('user/quota', {}).catch((e) => String(e.message));
console.log('quota response shape:', (() => { try { return describe(JSON.parse(quota)); } catch { return 'text'; } })());
