/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { env } from 'cloudflare:test';
import { beforeEach, describe, expect, it } from 'vitest';
import { applyTestTables } from './test-schema';
import { runTrainValueModel } from './jobs/train-value-model';
import { legacySignalsFor, valueSignalsV3 } from './lib/valuation-v3';
import { discoveryWantsUsed } from './jobs/valuate-select';
import { altRetailUsd, parseEnrichment } from './lib/brickset';

const db = (env as any).DB as D1Database;
const YEAR = new Date().getUTCFullYear();

async function insertSets(rows: Array<Record<string, unknown>>) {
  const stmts = rows.map((r) => {
    const keys = Object.keys(r).filter((k) => k !== 'bf');
    return db.prepare(`INSERT INTO lego_sets (${keys.join(',')}) VALUES (${keys.map((_, i) => `?${i + 1}`).join(',')})`)
      .bind(...keys.map((k) => r[k]));
  });
  // The model trains on Brickset's year/theme/pieces (brickset_facts), never
  // Rebrickable's: by default each test set has matching Brickset facts.
  for (const r of rows) {
    if (r.bf === false || !r.year) continue;
    stmts.push(db.prepare('INSERT INTO brickset_facts (set_num, year, theme, subtheme, pieces) VALUES (?, ?, ?, ?, ?)')
      .bind(r.set_num, r.year, r.theme ?? null, r.subtheme ?? null, r.pieces ?? null));
  }
  for (let i = 0; i < stmts.length; i += 50) await db.batch(stmts.slice(i, i + 50));
}

// Training sets: Star Wars sells at 2x retail, City at 1x, both 10 years old
// and retired, so the model has a clear theme effect to learn.
function trainingSets(n: number) {
  return Array.from({ length: n }, (_, i) => {
    const starWars = i % 2 === 0;
    return {
      set_num: `T${i}-1`, name: `Train ${i}`, year: YEAR - 10, retired: 1, pieces: 500,
      theme: starWars ? 'Star Wars' : 'City', retail_price: 50,
      bl_new_value: starWars ? 100 : 50, bl_new_qty: 8,
    };
  });
}

const modelValue = async (setNum: string) => (await db.prepare(
  'SELECT model_value, model_cached_at FROM set_market_ext WHERE set_num=?',
).bind(setNum).first<{ model_value: number | null; model_cached_at: string | null }>());

describe('runTrainValueModel', () => {
  beforeEach(async () => {
    await applyTestTables(db, ['lego_sets', 'set_market_ext', 'app_settings', 'brickset_facts']);
  });

  it('trains only on Brickset facts, never on the Rebrickable catalog fields', async () => {
    // Catalog (Rebrickable) says every training set is City; Brickset says half
    // are Star Wars. The learned uplift must follow Brickset.
    await insertSets(trainingSets(240).map((r) => ({ ...r, theme: 'City', bf: false })));
    const facts = trainingSets(240).map((r) => db.prepare(
      'INSERT INTO brickset_facts (set_num, year, theme, pieces) VALUES (?, ?, ?, ?)').bind(r.set_num, r.year, r.theme, r.pieces));
    await db.batch(facts);
    // Sets with no Brickset facts are not trained on at all.
    await insertSets(Array.from({ length: 50 }, (_, i) => ({
      set_num: `NOBF${i}-1`, name: 'x', year: YEAR - 10, retired: 1, pieces: 500, theme: 'City', retail_price: 50, bl_new_value: 500, bl_new_qty: 8, bf: false,
    })));
    await insertSets([
      // Scored with its Brickset theme when it has one, else the catalog theme.
      { set_num: 'SW-NEW-1', name: 'SW', year: YEAR - 10, retired: 1, pieces: 500, theme: 'Rebrickable Name', retail_price: 80 },
    ]);
    await db.prepare("UPDATE brickset_facts SET theme = 'Star Wars' WHERE set_num = 'SW-NEW-1'").run();
    const result = await runTrainValueModel(env as any);
    expect(result.trained).toBe(240);
    expect((await modelValue('SW-NEW-1'))!.model_value!).toBeGreaterThan(150);
  });

  it('waits for Brickset facts before training', async () => {
    await insertSets(trainingSets(240).map((r) => ({ ...r, bf: false })));
    const result = await runTrainValueModel(env as any);
    expect(result).toMatchObject({ trained: 0, written: 0 });
    expect(result.skipped).toMatch(/Brickset facts/);
  });

  it('learns theme uplifts from BrickLink-priced sets and estimates unpriced ones', async () => {
    await insertSets([
      ...trainingSets(240),
      { set_num: 'SW-NEW-1', name: 'Unpriced SW', year: YEAR - 10, retired: 1, pieces: 500, theme: 'Star Wars', retail_price: 80 },
      { set_num: 'CITY-NEW-1', name: 'Unpriced City', year: YEAR - 10, retired: 1, pieces: 500, theme: 'City', retail_price: 80 },
      { set_num: 'NO-RETAIL-1', name: 'No retail', year: YEAR - 10, retired: 1, pieces: 500, theme: 'City' },
      // A retail price that only echoes the BrickEconomy scrape is not an anchor.
      { set_num: 'ECHO-1', name: 'Echoed retail', year: YEAR - 10, retired: 1, pieces: 0, theme: 'Gear', retail_price: 501499, be_retail: 501499, be_value_new: 2500 },
    ]);

    const result = await runTrainValueModel(env as any);

    expect(result.trained).toBe(240);
    const sw = (await modelValue('SW-NEW-1'))!.model_value!;
    const city = (await modelValue('CITY-NEW-1'))!.model_value!;
    // 120 sets per theme is plenty, so shrinkage barely bites: ~2x and ~1x.
    expect(sw).toBeGreaterThan(150);
    expect(sw).toBeLessThanOrEqual(162);
    expect(city).toBeGreaterThanOrEqual(78);
    expect(city).toBeLessThan(90);
    expect((await modelValue('SW-NEW-1'))!.model_cached_at).toBeTruthy();
    // No retail price, no estimate.
    expect(await modelValue('NO-RETAIL-1')).toBeNull();
    expect(await modelValue('ECHO-1')).toBeNull();
  });

  it('never estimates a set launched in the last 6 months below its retail price', async () => {
    const day = (d: number) => new Date(Date.now() - d * 86400000).toISOString().slice(0, 10);
    await insertSets([
      ...trainingSets(240).map((t) => ({ ...t, year: YEAR, retired: 0, bl_new_value: t.theme === 'City' ? 35 : t.bl_new_value })),
      { set_num: 'LAUNCH-1', name: 'Just out', year: YEAR, retired: 0, pieces: 500, theme: 'City', retail_price: 100, launch_date: day(5) },
      { set_num: 'OLDER-1', name: 'Out a year', year: YEAR, retired: 0, pieces: 500, theme: 'City', retail_price: 100, launch_date: day(300) },
      { set_num: 'GONE-1', name: 'Retired early', year: YEAR, retired: 1, pieces: 500, theme: 'City', retail_price: 100, launch_date: day(5) },
      { set_num: 'SOON-1', name: 'Announced', year: YEAR, retired: 0, pieces: 500, theme: 'City', retail_price: 100, launch_date: day(-40) },
      { set_num: 'NEXT-1', name: 'Next year', year: YEAR + 1, retired: 0, pieces: 500, theme: 'City', retail_price: 100 },
    ]);
    await runTrainValueModel(env as any);
    expect((await modelValue('LAUNCH-1'))!.model_value).toBe(100);
    expect((await modelValue('OLDER-1'))!.model_value!).toBeLessThan(80);
    expect((await modelValue('GONE-1'))!.model_value!).toBeLessThan(100);
    expect((await modelValue('SOON-1'))!.model_value).toBe(100);
    expect((await modelValue('NEXT-1'))!.model_value).toBe(100);
  });

  it('blends in the BrickLink used guide when one exists', async () => {
    await insertSets([
      // Used sells at half the new price across the training sets.
      ...trainingSets(240).map((s) => ({ ...s, used_value: Number(s.bl_new_value) / 2, bl_used_qty: 4 })),
      { set_num: 'USED-1', name: 'Has used', year: YEAR - 10, retired: 1, pieces: 500, theme: 'City', retail_price: 50, used_value: 150, bl_used_qty: 6 },
    ]);
    await runTrainValueModel(env as any);
    // Retail model says ~$50 (City sells at 1x); used x2 says $300; with the
    // used anchor at 65% in log space that is 50^0.35 x 300^0.65 ~= $160.
    const v = (await modelValue('USED-1'))!.model_value!;
    expect(v).toBeGreaterThan(150);
    expect(v).toBeLessThan(170);
  });

  it('learns how long a set has been retired, and trains on vintage sets up to 40x retail', async () => {
    // Same theme, age and size: retired 8 years ago sells at 2x, retired 1 year ago at 1x.
    const rows = Array.from({ length: 240 }, (_, i) => {
      const long = i % 2 === 0;
      return {
        set_num: `R${i}-1`, name: `R ${i}`, year: YEAR - 10, retired: 1, retired_year: long ? YEAR - 8 : YEAR - 1,
        pieces: 500, theme: 'City', retail_price: 50, bl_new_value: long ? 100 : 50, bl_new_qty: 8,
      };
    });
    await insertSets([
      ...rows,
      { set_num: 'OLD-RET-1', name: 'Long gone', year: YEAR - 10, retired: 1, retired_year: YEAR - 8, pieces: 500, theme: 'City', retail_price: 80 },
      { set_num: 'NEW-RET-1', name: 'Just gone', year: YEAR - 10, retired: 1, retired_year: YEAR - 1, pieces: 500, theme: 'City', retail_price: 80 },
      // A 1980s set selling at 30x its old retail is real, not bad data.
      { set_num: 'VINTAGE-1', name: 'Vintage', year: YEAR - 40, retired: 1, pieces: 300, theme: 'Castle', retail_price: 10, bl_new_value: 300, bl_new_qty: 6 },
    ]);
    const result = await runTrainValueModel(env as any);
    expect(result.trained).toBe(241);
    const oldRet = (await modelValue('OLD-RET-1'))!.model_value!;
    const newRet = (await modelValue('NEW-RET-1'))!.model_value!;
    expect(oldRet).toBeGreaterThan(newRet * 1.6);
  });

  it('does not train on too little ground truth', async () => {
    await insertSets(trainingSets(20));
    const result = await runTrainValueModel(env as any);
    expect(result.written).toBe(0);
    expect(result.skipped).toMatch(/fewer than 200/);
  });

  it('leaves sets with a nonsense retail price out of training', async () => {
    await insertSets([
      ...trainingSets(240),
      // A motor listed at $0.11 retail selling for $68 would drag the whole
      // theme to the 20x clamp if it were trained on.
      ...Array.from({ length: 6 }, (_, i) => ({
        set_num: `BAD${i}-1`, name: `Motor ${i}`, year: YEAR - 10, retired: 1, pieces: 500,
        theme: 'City', retail_price: 0.11, bl_new_value: 68, bl_new_qty: 9,
      })),
      { set_num: 'CITY-NEW-1', name: 'Unpriced City', year: YEAR - 10, retired: 1, pieces: 500, theme: 'City', retail_price: 80 },
    ]);
    const result = await runTrainValueModel(env as any);
    expect(result.trained).toBe(240);
    const city = (await modelValue('CITY-NEW-1'))!.model_value!;
    expect(city).toBeGreaterThanOrEqual(78);
    expect(city).toBeLessThan(90);
  });

  it('never estimates from a BrickEconomy-echo retail, and clears old estimates made from one', async () => {
    await insertSets([
      ...trainingSets(240),
      // Echoed retail, plausible for 500 pieces: still not an anchor.
      { set_num: 'ECHO-OK-1', name: 'Echo ok', year: YEAR - 10, retired: 1, pieces: 500, theme: 'City', retail_price: 80, be_retail: 80 },
      // An estimate left from before the switch is cleared.
      { set_num: 'ECHO-OLD-1', name: 'Echo old', year: YEAR - 10, retired: 1, pieces: 500, theme: 'City', retail_price: 60, be_retail: 60 },
    ]);
    await db.prepare('INSERT INTO set_market_ext (set_num, model_value, model_cached_at) VALUES (?, ?, datetime(\'now\'))').bind('ECHO-OLD-1', 61).run();
    const result = await runTrainValueModel(env as any);
    expect(result.trained).toBe(240);
    expect(result.cleared).toBe(1);
    expect(await modelValue('ECHO-OK-1')).toBeNull();
    expect((await modelValue('ECHO-OLD-1'))!.model_value).toBeNull();
  });

  it('scores sets without a real piece count in the unknown piece bucket', async () => {
    await insertSets([
      ...trainingSets(240),
      // Real 3-piece sets (key chains, figures) sell far above retail.
      ...Array.from({ length: 30 }, (_, i) => ({
        set_num: `TINY${i}-1`, name: `Tiny ${i}`, year: YEAR - 10, retired: 1, pieces: 3,
        theme: 'City', retail_price: 5, bl_new_value: 40, bl_new_qty: 8,
      })),
      // Old Duplo with a broken 3-piece count and a multi-pack with none.
      { set_num: 'DUPLO-3P-1', name: 'Tiny', year: YEAR - 10, retired: 1, pieces: 3, theme: 'Duplo', retail_price: 24.99, brickset_msrp: 24.99 },
      { set_num: 'PACK-1', name: 'Value Pack', year: YEAR - 10, retired: 1, pieces: 0, theme: 'City', retail_price: 59.99, brickset_msrp: 59.99 },
    ]);
    await runTrainValueModel(env as any);
    // A 3-piece count must not put it in the tiny-set bucket that sells at 8x.
    const duplo = (await modelValue('DUPLO-3P-1'))!.model_value!;
    expect(duplo).toBeGreaterThan(20);
    // Well under the 8x tiny-set level (shrunk leftovers of the tiny sets reach
    // the shared retirement and rating groups, so not exactly 1x either).
    expect(duplo).toBeLessThan(60);
    expect((await modelValue('PACK-1'))!.model_value!).toBeGreaterThan(50);
  });

  it('leaves a bundle priced from its contents alone', async () => {
    await insertSets([
      ...trainingSets(240),
      { set_num: 'PACK-2', name: 'Super Pack', year: YEAR - 10, retired: 1, pieces: 0, theme: 'City', retail_price: 59.99, be_retail: 59.99 },
    ]);
    await db.prepare('INSERT INTO set_market_ext (set_num, bundle_value, model_value) VALUES (?, ?, ?)').bind('PACK-2', 140, 140).run();
    await runTrainValueModel(env as any);
    expect((await modelValue('PACK-2'))!.model_value).toBe(140);
  });

  it('gives merchandise no estimate and clears old ones', async () => {
    await insertSets([
      ...trainingSets(240),
      { set_num: 'CLOG-1', name: 'Brick Clog', year: YEAR - 1, retired: 1, pieces: 3, theme: 'Gear', retail_price: 149.99, brickset_msrp: 149.99 },
      { set_num: 'BOOK-1', name: 'Ideas Book', year: YEAR - 5, retired: 1, pieces: 7, theme: 'Books', retail_price: 24.99, brickset_msrp: 24.99 },
    ]);
    await db.prepare("INSERT INTO set_market_ext (set_num, model_value, model_cached_at) VALUES ('BOOK-1', 18, datetime('now'))").run();
    const result = await runTrainValueModel(env as any);
    expect(await modelValue('CLOG-1')).toBeNull();
    expect((await modelValue('BOOK-1'))!.model_value).toBeNull();
    expect(result.cleared).toBe(1);
  });

  it('learns only from real retail prices, and still estimates sets whose only price is the piece-count placeholder', async () => {
    await insertSets([
      ...trainingSets(240),
      // City sets carrying only the import placeholder (500 x $0.11 x 1.2 = $66)
      // that sell at $264, 4x it: with real retail they would teach City = 4x.
      ...Array.from({ length: 60 }, (_, i) => ({
        set_num: `PH${i}-1`, name: `Placeholder ${i}`, year: YEAR - 10, retired: 1, pieces: 500,
        theme: 'City', retail_price: 66, bl_new_value: 264, bl_new_qty: 8,
      })),
      { set_num: 'CITY-NEW-1', name: 'Unpriced City', year: YEAR - 10, retired: 1, pieces: 500, theme: 'City', retail_price: 80 },
      { set_num: 'PH-TARGET-1', name: 'Placeholder only', year: YEAR - 10, retired: 1, pieces: 1000, theme: 'City', retail_price: 132 },
    ]);
    const result = await runTrainValueModel(env as any);
    expect(result.trained).toBe(240);
    const city = (await modelValue('CITY-NEW-1'))!.model_value!;
    expect(city).toBeGreaterThanOrEqual(78);
    expect(city).toBeLessThan(90);
    expect((await modelValue('PH-TARGET-1'))!.model_value!).toBeGreaterThan(0);
  });

  it('anchors on the Brickset UK/DE/CA price when there is no US one', async () => {
    await insertSets([
      ...trainingSets(240),
      { set_num: 'EU-ONLY-1', name: 'Europe only', year: YEAR - 10, retired: 1, pieces: 500, theme: 'City' },
    ]);
    await db.prepare('INSERT INTO set_market_ext (set_num, bs_retail_alt) VALUES (?, ?)').bind('EU-ONLY-1', 80).run();

    await runTrainValueModel(env as any);

    const city = (await modelValue('EU-ONLY-1'))!.model_value!;
    expect(city).toBeGreaterThan(75);
    expect(city).toBeLessThanOrEqual(85);
  });
});

describe('value model in the v3 blend', () => {
  const now = Date.now();
  const fresh = new Date(now - 3600_000).toISOString();

  it('replaces the formula as the no-evidence estimate', () => {
    const signals = legacySignalsFor({ valuation_method: 'formula_bulk', current_value: 40, cached_at: fresh, model_value: 65, model_cached_at: fresh });
    expect(signals.some((s) => s.source === 'formula')).toBe(false);
    const state = valueSignalsV3('new_sealed', signals, {}, now);
    expect(state.fair_value).toBe(65);
    expect(state.confidence).toBe('estimated');
  });

  it('never outranks a modeled or sold source', () => {
    const state = valueSignalsV3('new_sealed', legacySignalsFor({
      valuation_method: 'brickeconomy', be_value_new: 120, be_cached_at: fresh, brickset_msrp: 100,
      model_value: 300, model_cached_at: fresh,
    }), {}, now);
    expect(state.fair_value).toBe(120);
  });

  it('marks a lone sold figure contested when the model on a recent set disagrees 1.6x', () => {
    const row = {
      year: YEAR - 1, pieces: 600, retail_price: 99.99, brickset_msrp: 99.99,
      ebay_new_value: 31.22, ebay_new_qty: 6, ebay_new_cached_at: fresh, model_value: 66, model_cached_at: fresh,
    };
    const state = valueSignalsV3('new_sealed', legacySignalsFor(row), {}, now);
    expect(state.fair_value).toBe(31.22);
    expect(state.confidence).toBe('low');
    expect(state.flags).toContain('source_conflict');
    expect(state.high!).toBeGreaterThanOrEqual(49.95);
    // The model agreeing keeps it medium.
    const agree = valueSignalsV3('new_sealed', legacySignalsFor({ ...row, model_value: 36 }), {}, now);
    expect(agree.confidence).toBe('medium');
    expect(agree.flags).not.toContain('source_conflict');
    // Old sets: the model is no check (it backtests far worse on vintage sets).
    const old = valueSignalsV3('new_sealed', legacySignalsFor({ ...row, year: YEAR - 15 }), {}, now);
    expect(old.confidence).toBe('medium');
  });

  it('beats a lone listing price, which is never a fair value on its own', () => {
    const state = valueSignalsV3('new_sealed', legacySignalsFor({
      bl_ask_value: 150, bl_ask_qty: 3, bl_fallback_cached_at: fresh, model_value: 90, model_cached_at: fresh,
    }), {}, now);
    expect(state.fair_value).toBe(90);
  });
});

describe('discoveryWantsUsed', () => {
  const at = new Date('2026-10-13T00:00:00Z');
  it('asks for the used guide on retired or 4+ year old sets only', () => {
    expect(discoveryWantsUsed({ year: 2022, retired: 0 }, at)).toBe(true);
    expect(discoveryWantsUsed({ year: 2024, retired: 1 }, at)).toBe(true);
    expect(discoveryWantsUsed({ year: 2024, retired: 0 }, at)).toBe(false);
    expect(discoveryWantsUsed({ year: null, retired: 0 }, at)).toBe(false);
  });
});

describe('Brickset non-US retail price', () => {
  it('converts the first of DE, UK, CA at retail parity', () => {
    expect(altRetailUsd({ DE: { retailPrice: 99.99 }, UK: { retailPrice: 84.99 } })).toBe(99.99);
    expect(altRetailUsd({ UK: { retailPrice: 734.99 } })).toBeCloseTo(852.59, 2);
    expect(altRetailUsd({ CA: { retailPrice: 1049.99 } })).toBeCloseTo(850.49, 2);
    expect(altRetailUsd({ US: {} })).toBeNull();
  });

  it('is only kept when Brickset has no US price', () => {
    expect(parseEnrichment({ LEGOCom: { US: { retailPrice: 49.99 }, DE: { retailPrice: 59.99 } } }).msrpAltUsd).toBeNull();
    expect(parseEnrichment({ LEGOCom: { US: {}, DE: { retailPrice: 59.99 } } }).msrpAltUsd).toBe(59.99);
  });
});
