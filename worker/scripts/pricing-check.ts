/**
 * Read-only pricing experiment, run by .github/workflows/pricing-check.yml.
 *
 * mode=ebay-ask: does the eBay asking price (current listings, eBay Browse API)
 * make our values more accurate? For every set with sold evidence, the sold
 * signals are hidden and the set is valued from everything else twice, with
 * and without the eBay ask; both are scored against the sold value. It also
 * counts how many live headlines, ranges and flags change without the ask.
 *
 * This repo is public: the script prints counts and percentages only, never a
 * price for an individual set.
 */
import type { PricingSignal } from '../src/lib/valuation-v3';
import { effectiveSignals, valueMarketSignals } from '../src/lib/market-sources';
import { applySourceConfig, getSourceConfig } from '../src/lib/source-config';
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
    if (attempt >= 5) throw new Error(`D1 query failed: ${res.status} ${JSON.stringify(body.errors)}`);
    await new Promise(r => setTimeout(r, attempt * 5000));
  }
}

const isEbayAsk = (s: PricingSignal) => s.signal_type === 'asking' && s.source.startsWith('ebay');

const pct = (a: number, b: number) => (b ? `${(100 * a / b).toFixed(1)}%` : 'n/a');

async function main() {
  const dbs = await (await fetch(`${API}?name=brickvault`, { headers: { Authorization: `Bearer ${TOKEN}` } })).json() as { result: Array<{ uuid: string }> };
  const dbId = dbs.result[0].uuid;

  const cfgRow = (await d1(dbId, "SELECT value FROM app_settings WHERE key='source_config'"))[0];
  // Same weights the Worker applies on every request (defaults merged with
  // the admin overrides; disabled sources weigh 0 and are dropped).
  const fakeEnv = { DB: { prepare: () => ({ bind: () => ({ first: async () => (cfgRow ? { value: String(cfgRow.value) } : null) }) }) } } as unknown as Env;
  await applySourceConfig(fakeEnv);
  const cfg = await getSourceConfig(fakeEnv);
  console.log('Pricing sources off:', ['bricklink', 'ebay', 'brickeconomy', 'pricecharting', 'brickowl', 'amazon']
    .filter(n => { const t = cfg[n as keyof typeof cfg]; return !t.enabled || t.weight <= 0; }).join(', ') || 'none');

  const extra = new Map<string, PricingSignal[]>();
  for (let last = ''; ;) {
    const rows = await d1(dbId, `SELECT rowid AS rid, * FROM pricing_signals WHERE match_status IN ('verified','manual') AND condition='new_sealed'
      AND rowid > ? ORDER BY rowid LIMIT 5000`, [last || 0]);
    if (!rows.length) break;
    last = String(rows[rows.length - 1].rid);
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

  // D1 caps a result set at 100 columns and lego_sets already has 100, so
  // the side table is read separately and merged by set_num.
  const extBySet = new Map<string, Record<string, unknown>>();
  for (let last = ''; ;) {
    const rows = await d1(dbId, `SELECT set_num, bl_thin_value, bl_thin_qty, bl_ask_value, bl_ask_qty, bl_fallback_cached_at,
        model_value, model_cached_at, bs_retail_alt, bundle_value
      FROM set_market_ext WHERE set_num > ? ORDER BY set_num LIMIT 5000`, [last]);
    if (!rows.length) break;
    last = String(rows[rows.length - 1].set_num);
    for (const r of rows) extBySet.set(String(r.set_num), r);
    if (rows.length < 5000) break;
  }
  const sets: Record<string, unknown>[] = [];
  for (let last = ''; ;) {
    const rows = await d1(dbId, `SELECT * FROM lego_sets WHERE set_num > ? ORDER BY set_num LIMIT 3000`, [last]);
    if (!rows.length) break;
    last = String(rows[rows.length - 1].set_num);
    // PR #281 (v678) is deleting the scraped eBay sold columns tonight; value
    // every set as it will be once that finishes.
    for (const r of rows) {
      for (const k of Object.keys(r)) if (/^ebay_(new|used)_/.test(k) || k === 'ebay_value') r[k] = null;
      const ext = extBySet.get(String(r.set_num));
      if (ext) for (const [k, v] of Object.entries(ext)) if (k !== 'set_num') r[k] = v;
      sets.push(r);
    }
    if (rows.length < 3000) break;
  }
  console.log(`Sets read: ${sets.length}`);

  const value = (row: Record<string, unknown>, extraSignals: PricingSignal[], keep: (s: PricingSignal) => boolean = () => true) =>
    valueMarketSignals('new_sealed', effectiveSignals(row, extraSignals).filter(keep));
  const usesEbayAsk = (row: Record<string, unknown>, extraSignals: PricingSignal[]) => effectiveSignals(row, extraSignals).some(isEbayAsk);

  // Backtest: hide sold, value from the rest with and without the eBay ask.
  const newAcc = () => ({ priced: 0, hit: 0, logErr: 0 });
  const newBt = () => ({ n: 0, withAsk: newAcc(), noAsk: newAcc(), differ: 0, askBetter: 0, askWorse: 0, both: 0 });
  // Truth 1: today's live sold evidence (PriceCharting, Brick Owl 6-month average).
  // Truth 2: the last BrickLink NEW sold average we stored (BrickLink is off
  // in the blend since 2026-11-27, so it never feeds the estimate being scored).
  const bts = { live_sold: newBt(), bricklink_stored: newBt() };
  // Live effect: full signals with and without the eBay ask.
  const live = { sets: 0, withAsk: 0, valueChanged: 0, valueLost: 0, confChanged: 0, rangeChanged: 0, conflictFlag: 0, soldLed: 0, soldLedChanged: 0 };
  const hidden = { bl_new_value: null, pc_new_value: null, used_value: null } as const;

  for (const row of sets) {
    const ext = (extra.get(String(row.set_num)) || []).filter(s => s.condition === 'new_sealed');
    const full = value(row, ext);
    if (full.fair_value) live.sets++;
    if (usesEbayAsk(row, ext)) {
      live.withAsk++;
      const without = value(row, ext, s => !isEbayAsk(s));
      const soldLed = full.basis.some(f => f.signal_type === 'sold');
      if (soldLed) live.soldLed++;
      if (full.fair_value !== without.fair_value) { live.valueChanged++; if (soldLed) live.soldLedChanged++; }
      if (full.fair_value && !without.fair_value) live.valueLost++;
      if (full.confidence !== without.confidence) live.confChanged++;
      if (full.low !== without.low || full.high !== without.high) live.rangeChanged++;
      if (full.flags.includes('source_conflict') && !without.flags.includes('source_conflict')) live.conflictFlag++;
    }

    const blind = { ...row, ...hidden };
    const notSold = (s: PricingSignal) => s.signal_type !== 'sold';
    if (!effectiveSignals(blind, ext).filter(notSold).some(isEbayAsk)) continue;
    const truths = {
      live_sold: value(row, ext, s => s.signal_type === 'sold').fair_value,
      bricklink_stored: Number(row.bl_new_qty) >= 3 && Number(row.bl_new_value) > 0 ? Number(row.bl_new_value) : null,
    };
    let a: number | null | undefined;
    let b: number | null | undefined;
    for (const [name, truth] of Object.entries(truths) as Array<[keyof typeof bts, number | null]>) {
      if (!truth) continue;
      const bt = bts[name];
      // The ask's plausibility gate reads the sold columns; they are blanked
      // so the hidden truth cannot decide which asks survive.
      a ??= value(blind, ext, notSold).fair_value;
      b ??= value(blind, ext, s => notSold(s) && !isEbayAsk(s)).fair_value;
      bt.n++;
      const score = (v: number | null, acc: ReturnType<typeof newAcc>) => {
        if (!v) return null;
        acc.priced++;
        if (v >= truth * 0.8 && v <= truth * 1.25) acc.hit++;
        const e = Math.abs(Math.log(v / truth));
        acc.logErr += e;
        return e;
      };
      const ea = score(a, bt.withAsk);
      const eb = score(b, bt.noAsk);
      if (a !== b) bt.differ++;
      if (ea != null && eb != null) {
        bt.both++;
        if (ea < eb - 1e-9) bt.askBetter++;
        else if (eb < ea - 1e-9) bt.askWorse++;
      }
    }
  }

  for (const [name, bt] of Object.entries(bts)) {
    console.log(`\n== Backtest vs ${name}: sets with that truth AND a usable eBay ask; sold hidden, valued from the rest ==`);
    console.log(`Sets: ${bt.n}; value differs with/without ask: ${bt.differ}`);
    for (const [label, acc] of [['with eBay ask', bt.withAsk], ['without eBay ask', bt.noAsk]] as const) {
      console.log(`${label}: priced ${acc.priced} (${pct(acc.priced, bt.n)}), within -20%/+25% ${pct(acc.hit, acc.priced)}, mean log error ${(acc.logErr / (acc.priced || 1)).toFixed(3)}`);
    }
    console.log(`Priced both ways: ${bt.both}; closer with ask ${bt.askBetter}, closer without ${bt.askWorse}`);
  }

  console.log('\n== Live effect of removing the eBay ask ==');
  console.log(`Priced sets: ${live.sets}; sets with an eBay ask in use: ${live.withAsk}`);
  console.log(`Headline changes: ${live.valueChanged} (sold-led sets: ${live.soldLedChanged} of ${live.soldLed}); would lose their value: ${live.valueLost}`);
  console.log(`Confidence changes: ${live.confChanged}; range changes: ${live.rangeChanged}; source_conflict raised only by the ask: ${live.conflictFlag}`);
}

main().catch(e => { console.error(e); process.exit(1); });
