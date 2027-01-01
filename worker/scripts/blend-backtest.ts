/**
 * Read-only backtest, run by .github/workflows/pricing-check.yml (mode=blend).
 *
 * Question: when a set has two or more sold families (PriceCharting's eBay
 * guide and Brick Owl's 6-month sale average) and they disagree, which way of
 * combining them lands closest to what the set really sells for?
 *
 * Truth: the last BrickLink NEW sold guide we stored (>= 5 lots). BrickLink is
 * switched off in the blend since 2026-11-27, so it never feeds the value being
 * scored; it is hidden from the input anyway. Caveat: the value model was
 * trained on those same BrickLink rows, so rules that use the model as a
 * tiebreak get a small in-sample advantage; rules without it get none.
 *
 * Public repo: prints counts and percentages only, never a set or a price.
 */
import type { PricingSignal, ValuationBasis } from '../src/lib/valuation-v3';
import { effectiveSignals, valueMarketSignals } from '../src/lib/market-sources';
import { applySourceConfig } from '../src/lib/source-config';
import type { Env } from '../src/types';

const ACCOUNT = process.env.CLOUDFLARE_ACCOUNT_ID!;
const TOKEN = process.env.CLOUDFLARE_API_TOKEN!;
const API = `https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}/d1/database`;

async function d1(dbId: string, sql: string, params: unknown[] = []): Promise<Record<string, unknown>[]> {
  for (let attempt = 1; ; attempt++) {
    const res = await fetch(`${API}/${dbId}/query`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ sql, params }),
    });
    const body = await res.json() as { success: boolean; result?: Array<{ results: Record<string, unknown>[] }>; errors?: unknown };
    if (res.ok && body.success) return body.result![0].results;
    if (attempt >= 5) throw new Error(`D1 query failed: ${res.status}`);
    await new Promise(r => setTimeout(r, attempt * 5000));
  }
}

const spread = (a: number, b: number) => Math.max(a, b) / Math.min(a, b);
const famWeight = (f: ValuationBasis) =>
  (0.7 + Math.min(f.sample_count, 20) / 50) * (f.fresh ? 1 : 0.5) * f.trust_multiplier
  * (f.sources.every(s => s === 'brickowl_history') ? 0.6 : 1);
const median = (v: number[]) => { const s = [...v].sort((a, b) => a - b); const m = Math.floor(s.length / 2); return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const geo = (pts: Array<{ v: number; w: number }>) => Math.exp(pts.reduce((a, p) => a + p.w * Math.log(p.v), 0) / pts.reduce((a, p) => a + p.w, 0));

type Rule = (sold: ValuationBasis[], current: number, model: number | null, modelRecent: boolean) => number;
const RULES: Record<string, Rule> = {
  current: (_s, cur) => cur,
  geo_mean: (s) => geo(s.map(f => ({ v: f.value, w: famWeight(f) }))),
  plain_geo: (s) => geo(s.map(f => ({ v: f.value, w: 1 }))),
  // Disagreeing families (> 1.25x): median of the sold families plus our model.
  model_tiebreak_recent: (s, cur, m, recent) => (m && recent && spread(Math.max(...s.map(f => f.value)), Math.min(...s.map(f => f.value))) > 1.25)
    ? median([...s.map(f => f.value), m]) : cur,
  model_tiebreak_all: (s, cur, m) => (m && spread(Math.max(...s.map(f => f.value)), Math.min(...s.map(f => f.value))) > 1.25)
    ? median([...s.map(f => f.value), m]) : cur,
  median3: (s, cur, m) => m ? median([...s.map(f => f.value), m]) : geo(s.map(f => ({ v: f.value, w: 1 }))),
  geo_stale_half: (s) => geo(s.map(f => ({ v: f.value, w: f.fresh ? 1 : 0.5 }))),
  model_alone: (s, cur, m) => m ?? cur,
  plain_geo_then_model: (s, _c, m) => {
    const lo = Math.min(...s.map(f => f.value)); const hi = Math.max(...s.map(f => f.value));
    if (m && hi / lo > 1.6) return median([...s.map(f => f.value), m]);
    return geo(s.map(f => ({ v: f.value, w: 1 })));
  },
  plain_geo_then_model125: (s, _c, m) => {
    const lo = Math.min(...s.map(f => f.value)); const hi = Math.max(...s.map(f => f.value));
    if (m && hi / lo > 1.25) return median([...s.map(f => f.value), m]);
    return geo(s.map(f => ({ v: f.value, w: 1 })));
  },
  // Geometric mean, but the model picks the closer family when they disagree a lot (> 1.6x).
  geo_then_model: (s, _c, m, recent) => {
    const lo = Math.min(...s.map(f => f.value)); const hi = Math.max(...s.map(f => f.value));
    if (m && recent && hi / lo > 1.6) return median([...s.map(f => f.value), m]);
    return geo(s.map(f => ({ v: f.value, w: famWeight(f) })));
  },
};

async function main() {
  const dbs = await (await fetch(`${API}?name=brickvault`, { headers: { Authorization: `Bearer ${TOKEN}` } })).json() as { result: Array<{ uuid: string }> };
  const dbId = dbs.result[0].uuid;
  const cfgRow = (await d1(dbId, "SELECT value FROM app_settings WHERE key='source_config'"))[0];
  const fakeEnv = { DB: { prepare: () => ({ bind: () => ({ first: async () => (cfgRow ? { value: String(cfgRow.value) } : null) }) }) } } as unknown as Env;
  await applySourceConfig(fakeEnv);

  const extra = new Map<string, PricingSignal[]>();
  for (let last = 0; ;) {
    const rows = await d1(dbId, `SELECT rowid AS rid, * FROM pricing_signals WHERE match_status IN ('verified','manual') AND condition='new_sealed'
      AND rowid > ? ORDER BY rowid LIMIT 5000`, [last]);
    if (!rows.length) break;
    last = Number(rows[rows.length - 1].rid);
    for (const r of rows) {
      const s: PricingSignal = {
        source: String(r.source), provider_family: String(r.provider_family), condition: 'new_sealed',
        signal_type: r.signal_type as PricingSignal['signal_type'], currency: String(r.currency || 'USD'),
        value: Number(r.value), low: r.low as number | null, high: r.high as number | null,
        sample_count: r.sample_count as number | null, sales_volume: r.sales_volume as number | null,
        source_observed_at: r.source_observed_at as string | null, checked_at: r.checked_at as string | null,
        match_status: r.match_status as PricingSignal['match_status'],
        flags: (() => { try { return JSON.parse(String(r.flags_json || '[]')); } catch { return []; } })(),
      };
      const k = String(r.set_num);
      extra.set(k, [...(extra.get(k) || []), s]);
    }
    if (rows.length < 5000) break;
  }
  const ext = new Map<string, Record<string, unknown>>();
  for (let last = ''; ;) {
    const rows = await d1(dbId, `SELECT set_num, bl_thin_value, bl_thin_qty, bl_ask_value, bl_ask_qty, bl_fallback_cached_at,
        model_value, model_cached_at, bs_retail_alt, bundle_value FROM set_market_ext WHERE set_num > ? ORDER BY set_num LIMIT 5000`, [last]);
    if (!rows.length) break;
    last = String(rows[rows.length - 1].set_num);
    for (const r of rows) ext.set(String(r.set_num), r);
    if (rows.length < 5000) break;
  }
  const sets: Record<string, unknown>[] = [];
  for (let last = ''; ;) {
    const rows = await d1(dbId, `SELECT * FROM lego_sets WHERE set_num > ? ORDER BY set_num LIMIT 3000`, [last]);
    if (!rows.length) break;
    last = String(rows[rows.length - 1].set_num);
    for (const r of rows) {
      const e = ext.get(String(r.set_num));
      if (e) for (const [k, v] of Object.entries(e)) if (k !== 'set_num') r[k] = v;
      sets.push(r);
    }
    if (rows.length < 3000) break;
  }

  const nowYear = new Date().getUTCFullYear();
  type Acc = { n: number; hit: number; logErr: number; bias: number; sq: number };
  const acc = () => ({ n: 0, hit: 0, logErr: 0, bias: 0, sq: 0 });
  const segs = ['all', 'disagree>1.25x', 'disagree>1.6x', 'age0-3', 'age4-10', 'age11+'];
  const table: Record<string, Record<string, Acc>> = {};
  for (const r of Object.keys(RULES)) { table[r] = {}; for (const s of segs) table[r][s] = acc(); }
  const lone: Record<string, Acc> = {};
  let multi = 0; let staleMulti = 0; let truthN = 0; let pcWins = 0;
  const live = { multiSold: 0, changed: {} as Record<string, number> };

  for (const row of sets) {
    const signals = (extra.get(String(row.set_num)) || []);
    const blind = { ...row, bl_new_value: null, used_value: null, bl_thin_value: null, bl_ask_value: null };
    const state = valueMarketSignals('new_sealed', effectiveSignals(blind, signals));
    const sold = state.basis.filter(f => f.signal_type === 'sold' && f.identity_verified);
    if (sold.length === 1 && state.fair_value) {
      const t1 = Number(row.bl_new_qty) >= 5 && Number(row.bl_new_value) > 0 ? Number(row.bl_new_value) : null;
      if (t1) {
        const key = sold[0].sources.includes('pricecharting') ? 'lone_pc' : sold[0].sources.includes('brickowl_history') ? 'lone_bo' : 'lone_other';
        const m1 = Number(row.model_value) > 0 ? Number(row.model_value) : null;
        const ag = new Date().getUTCFullYear() - Number(row.year);
        const agKey = ag <= 3 ? '0-3' : ag <= 10 ? '4-10' : '11+';
        const v0 = state.fair_value;
        const variants: Record<string, number> = { as_is: v0 };
        if (m1) {
          variants.model = m1;
          variants.geo_with_model = Math.sqrt(v0 * m1);
          variants.geo_if_1_6x = spread(v0, m1) > 1.6 ? Math.sqrt(v0 * m1) : v0;
          variants.geo_if_2x = spread(v0, m1) > 2 ? Math.sqrt(v0 * m1) : v0;
        }
        for (const [vn, v] of Object.entries(variants)) for (const k2 of [`${key} ${vn}`, `${key}[${agKey}] ${vn}`]) {
          const a = lone[k2] ||= { n: 0, hit: 0, logErr: 0, bias: 0, sq: 0 };
          const e = Math.log(v / t1);
          a.n++; a.logErr += Math.abs(e); a.bias += e; a.sq += e * e;
          if (v >= t1 * 0.8 && v <= t1 * 1.25) a.hit++;
        }
      }
    }
    if (sold.length < 2 || !state.fair_value) continue;
    multi++;
    if (sold.some(f => !f.fresh)) staleMulti++;
    const model = Number(row.model_value) > 0 ? Number(row.model_value) : null;
    const year = Number(row.year);
    const recent = year > 1900 && nowYear - year <= 3;
    const lo = Math.min(...sold.map(f => f.value)); const hi = Math.max(...sold.map(f => f.value));
    const pc = sold.find(f => f.sources.includes('pricecharting'));
    if (pc && pc.value === state.fair_value) pcWins++;
    for (const [name, rule] of Object.entries(RULES)) {
      const v = rule(sold, state.fair_value, model, recent);
      if (Math.abs(v - state.fair_value) / state.fair_value > 0.02) live.changed[name] = (live.changed[name] || 0) + 1;
    }
    const truth = Number(row.bl_new_qty) >= 5 && Number(row.bl_new_value) > 0 ? Number(row.bl_new_value) : null;
    if (!truth) continue;
    truthN++;
    const age = nowYear - year;
    const segOf = ['all', ...(hi / lo > 1.25 ? ['disagree>1.25x'] : []), ...(hi / lo > 1.6 ? ['disagree>1.6x'] : []),
      age <= 3 ? 'age0-3' : age <= 10 ? 'age4-10' : 'age11+'];
    for (const [name, rule] of Object.entries(RULES)) {
      const v = rule(sold, state.fair_value, model, recent);
      const e = Math.log(v / truth);
      for (const s of segOf) {
        const a = table[name][s];
        a.n++; a.logErr += Math.abs(e); a.bias += e; a.sq += e * e;
        if (v >= truth * 0.8 && v <= truth * 1.25) a.hit++;
      }
    }
  }
  console.log(`Sets with 2+ sold families (BrickLink hidden): ${multi}; PriceCharting is the headline on ${multi ? (100 * pcWins / multi).toFixed(1) : 0}%`);
  console.log(`With a stale family: ${staleMulti}`);
  console.log(`Of those, with a stored BrickLink NEW sold guide (>=5 lots) as truth: ${truthN}`);
  console.log('Headlines that would move by >2%:', JSON.stringify(live.changed));
  console.log('\n== Lone sold family (info): within band | mean |log err| | bias | sd ==');
  for (const [k, a] of Object.entries(lone).sort(([x], [y]) => x.localeCompare(y))) {
    const sd = Math.sqrt(Math.max(0, a.sq / a.n - (a.bias / a.n) ** 2));
    console.log(`${k.padEnd(34)} n=${a.n} ${(100 * a.hit / a.n).toFixed(1)}%  ${(a.logErr / a.n).toFixed(3)}  ${(a.bias / a.n).toFixed(3)}  sd ${sd.toFixed(3)}`);
  }
  for (const s of segs) {
    console.log(`\n== ${s} (n=${table.current[s].n}) : within -20%/+25% | mean |log err| | median-ish bias (mean log) ==`);
    for (const name of Object.keys(RULES)) {
      const a = table[name][s];
      if (!a.n) continue;
      const sd = Math.sqrt(Math.max(0, a.sq / a.n - (a.bias / a.n) ** 2));
      console.log(`${name.padEnd(24)} ${(100 * a.hit / a.n).toFixed(1)}%  ${(a.logErr / a.n).toFixed(3)}  ${(a.bias / a.n >= 0 ? '+' : '')}${(a.bias / a.n).toFixed(3)}  sd ${sd.toFixed(3)}`);
    }
  }
}

main().catch(e => { console.error(String(e).slice(0, 200)); process.exit(1); });
