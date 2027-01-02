import { describe, it, before } from 'node:test';
import assert from 'node:assert/strict';
import {
  distinctHues, whatIfLaunch, nextRetiring,
  escapeHtml, fmtPct, clamp, themeHue, bricklinkBuyURL,
  computeDealScore, valuationTrust, valuationConfidencePresentation, catalogFilterSummary, classifyJobRun,
  annualizedROI, parseMarkdown, jwtSub, ebaySoldSummary, marketValueForCondition, openedCopyValue,
  jobProgressSummary, computeSpreadSignals, buyWindow, pricePerPiece, isStalledJobRun,
  parseCSVTable, parseCollectionCSV, sanitizeMoneyInput, activeCatalogFilterCount, activeFigFilterCount, figFilterSummary,
  liquidityLabel, classifyProviderHealth, validateSourceTuningInput, groupAdminJobRuns,
  formatRelativeTime, processRunBadge, isEstimatedValue, estMark, estimateAccuracyClass,
  displayValueOf, withDisplayValue, shouldUseKeyboardShell, classifyScanFailure, isCredentialAuthFailure, flipEconomics,
  cleanTagLabel, pluralize, manualScanTarget, cleanFacetList,
  computeStoreVerdict, computeSellSignal, scanResultHeading, adminJobStartFeedback,
  priceMovementSummary, isRepeatedSignup, wrappedYear,
} from '../lib/pure.js';
import { catalogFilterSummaryText, figFilterSummaryText } from '../lib/filter-summary.js';
import { biometricAvailable, verifyBiometricResult } from '../lib/native-biometric.js';
import { deriveSoldEvidence, soldEvidenceHTML } from '../lib/sold-evidence.js';
import { derivePartOutDecision, partOutDecisionHTML } from '../lib/part-out-decision.js';

describe('price movement summary', () => {
  const row = (snapshot_date, current_value, ebay_value = null, bl_value = null) => ({
    snapshot_date, current_value, ebay_value, bl_value,
  });

  it('reports a rise and matching resale evidence', () => {
    assert.deepEqual(priceMovementSummary([
      row('2026-05-01', 100, 90, 110),
      row('2026-05-31', 120, 108, 111),
    ]), { direction: 'up', pct: 20, days: 30, driver: 'resale' });
  });

  it('reports a fall and matching market-guide evidence', () => {
    assert.deepEqual(priceMovementSummary([
      row('2026-05-01', 200, 100, 210),
      row('2026-05-21', 160, 102, 168),
    ]), { direction: 'down', pct: 20, days: 20, driver: 'market' });
  });

  it('chooses the corroborating source closest to the displayed movement', () => {
    assert.equal(priceMovementSummary([
      row('2026-05-01', 100, 100, 100),
      row('2026-05-11', 120, 119, 110),
    ]).driver, 'resale');
  });

  it('uses resale as the deterministic tie-break', () => {
    assert.equal(priceMovementSummary([
      row('2026-05-01', 100, 100, 100),
      row('2026-05-11', 120, 115, 125),
    ]).driver, 'resale');
  });

  it('ignores sub-threshold moves and invalid history', () => {
    assert.equal(priceMovementSummary([
      row('2026-05-01', 100), row('2026-05-31', 104.99),
    ]), null);
    assert.equal(priceMovementSummary([
      row('bad-date', 100), row('also-bad', 120),
    ]), null);
    assert.equal(priceMovementSummary([
      row('2026-05-01', 0), row('2026-05-31', null),
    ]), null);
    assert.equal(priceMovementSummary([row('2026-05-01', 100)]), null);
  });

  it('suppresses backfill-artifact jumps beyond ±200% (rough-estimate headline guard)', () => {
    // Value "jumped" from a stale ~$258 formula baseline to real market data.
    assert.equal(priceMovementSummary([
      row('2026-06-01', 258), row('2026-07-30', 13945),
    ]), null);
    // Just over the cap is also suppressed; a legit large-but-plausible move stays.
    assert.equal(priceMovementSummary([
      row('2026-06-01', 100), row('2026-07-01', 305),
    ]), null);
    assert.deepEqual(priceMovementSummary([
      row('2026-06-01', 100, 100, 100), row('2026-07-01', 290, 290, 295),
    ]).direction, 'up');
  });
});

describe('part-out decision pricing card', () => {
  it('recommends parting out when parts are worth at least 15% more', () => {
    const result = derivePartOutDecision({
      market_value: 100,
      valuation: { part_out: { value: 120, coverage: 0.8 } },
    });

    assert.equal(result.verdict, 'partout');
    assert.ok(Math.abs(result.deltaPct - 0.2) < Number.EPSILON);
    assert.equal(result.coverage, 0.8);
  });

  it('recommends selling sealed when parts are worth at least 15% less', () => {
    const result = derivePartOutDecision({ market_value: 100, part_out_value: 80 });
    assert.equal(result.verdict, 'sealed');
  });

  it('calls values in between the thresholds about the same', () => {
    const result = derivePartOutDecision({ market_value: 100, part_out_value: 100 });
    assert.equal(result.verdict, 'same');
  });

  it('includes the exact 1.15 and 0.85 ratios in the outer verdicts', () => {
    assert.equal(derivePartOutDecision({ market_value: 100, part_out_value: 115 }).verdict, 'partout');
    assert.equal(derivePartOutDecision({ market_value: 100, part_out_value: 85 }).verdict, 'sealed');
  });

  it('returns null without positive part-out and whole-set values', () => {
    assert.equal(derivePartOutDecision({ market_value: 100 }), null);
    assert.equal(derivePartOutDecision({ market_value: 100, part_out_value: 0 }), null);
    assert.equal(derivePartOutDecision({ part_out_value: 120 }), null);
  });

  it('renders the verdict, both values, and positive delta', () => {
    const html = partOutDecisionHTML(
      { market_value: 100, valuation: { part_out: { value: 120 } } },
      (value) => `USD ${Number(value).toFixed(2)}`,
    );

    assert.match(html, /Parting out pays more/);
    assert.match(html, /USD 100\.00/);
    assert.match(html, /USD 120\.00/);
    assert.match(html, /\+20\.0% more than the sealed value/);
  });

  it('returns empty HTML when a decision cannot be derived', () => {
    assert.equal(partOutDecisionHTML({ part_out_value: 120 }), '');
  });

  it('shows coverage only when it is positive', () => {
    const withCoverage = partOutDecisionHTML({
      market_value: 100,
      valuation: { part_out: { value: 120, coverage: 0.75 } },
    });
    const withoutCoverage = partOutDecisionHTML({
      market_value: 100,
      valuation: { part_out: { value: 120, coverage: 0 } },
    });

    assert.match(withCoverage, /75\.0% of parts priced/);
    assert.doesNotMatch(withoutCoverage, /of parts priced/);
  });
});

describe('sold evidence pricing card', () => {
  const basis = (overrides = {}) => ({
    provider_family: 'ebay_market',
    sources: ['ebay_sold'],
    signal_type: 'sold',
    value: 120,
    sample_count: 4,
    fresh: true,
    identity_verified: true,
    trust_multiplier: 1,
    ...overrides,
  });

  it('combines conditions and counts independent marketplace families', () => {
    const result = deriveSoldEvidence({ valuation: {
      new: { basis: [basis(), basis({ provider_family: 'bricklink', value: 110, sample_count: 3 })] },
      used: { basis: [basis({ provider_family: 'bricklink', value: 75, sample_count: 2 })] },
    } });

    assert.equal(result.sampleCount, 9);
    assert.equal(result.familyCount, 2);
    assert.deepEqual(result.families.map((family) => family.providerFamily), ['ebay_market', 'bricklink']);
    assert.deepEqual(result.families[1].conditions.map((condition) => condition.condition), ['new_sealed', 'used_complete']);
  });

  it('takes condition from the parent valuation state, not from basis fields', () => {
    const result = deriveSoldEvidence({ valuation: {
      used: { basis: [basis({ condition: 'new_sealed', value: 72, sample_count: 2 })] },
    } });

    assert.equal(result.families[0].conditions[0].condition, 'used_complete');
  });

  it('deduplicates repeated family-condition basis without inventing sales', () => {
    const result = deriveSoldEvidence({ valuation: { new: { basis: [
      basis({ sources: ['pricecharting'], value: 130, sample_count: 6 }),
      basis({ sources: ['ebay_sold'], value: 120, sample_count: 4 }),
    ] } } });

    // Only the actual eBay observations are countable, not the guide weight.
    assert.equal(result.sampleCount, 4);
    assert.equal(result.familyCount, 1);
    assert.equal(result.families[0].conditions[0].value, 120);
  });

  it('never counts guide weights as individual sales across conditions', () => {
    const guide = { basis: [basis({ sources: ['pricecharting'], sample_count: 5 })] };
    const set = { valuation: { new: guide, used: guide } };
    assert.equal(deriveSoldEvidence(set).sampleCount, 0);
    const html = soldEvidenceHTML(set);
    assert.match(html, /PriceCharting/);
    assert.doesNotMatch(html, /verified sales|eBay/);
  });

  it('excludes asking, unverified, and invalid-value basis entries', () => {
    const result = deriveSoldEvidence({ valuation: { new: { basis: [
      basis({ signal_type: 'asking', sample_count: 50 }),
      basis({ provider_family: 'bricklink', identity_verified: false }),
      basis({ provider_family: 'pricecharting', identity_verified: undefined }),
      basis({ provider_family: 'unknown', value: 0 }),
    ] } } });

    assert.equal(result.sampleCount, 0);
    assert.equal(result.familyCount, 0);
    assert.deepEqual(result.families, []);
  });

  it('renders an honest no-data fallback', () => {
    const html = soldEvidenceHTML({ valuation: { new: { basis: [basis({ signal_type: 'asking' })] } } });
    assert.match(html, /No recent verified sales/);
    assert.match(html, /asking prices or market guides/);
  });

  it('says "sign in to see" when the signed-out API withheld the figures', () => {
    // Shape of publicSetDetail output: verified sold rows without value/sample_count.
    const strip = ({ value: _v, sample_count: _n, ...rest }) => rest;
    const html = soldEvidenceHTML({
      values_withheld: true,
      valuation: { new: { sample_count: 57, basis: [strip(basis()), strip(basis({ provider_family: 'bricklink' }))] } },
    });
    assert.match(html, /Sign in to see/);
    assert.doesNotMatch(html, /No recent verified sales/);
  });

  it('keeps the no-sales fallback for a guest when nothing sold was withheld', () => {
    const html = soldEvidenceHTML({ values_withheld: true, valuation: { new: { basis: [{ signal_type: 'asking', identity_verified: true }] } } });
    assert.match(html, /No recent verified sales/);
  });

  it('labels fresh and older evidence', () => {
    const html = soldEvidenceHTML({ valuation: { new: { basis: [
      basis(),
      basis({ provider_family: 'bricklink', fresh: false }),
    ] } } });
    assert.match(html, />Recent</);
    assert.match(html, />Older</);
  });

  it('pluralizes sales and marketplaces in the headline', () => {
    const singular = soldEvidenceHTML({ valuation: { new: { basis: [basis({ sample_count: 1 })] } } });
    assert.match(singular, /Based on 1 verified sale from 1 marketplace/);

    const plural = soldEvidenceHTML({ valuation: { new: { basis: [
      basis({ sample_count: 4 }),
      basis({ provider_family: 'bricklink', sample_count: 3 }),
    ] } } });
    assert.match(plural, /Based on 7 verified sales from 2 marketplaces/);
  });
});

describe('native biometric bridge', () => {
  it('uses Capacitor native internalAuthenticate and permits device credentials', async () => {
    let received;
    const win = {
      Capacitor: {
        isNativePlatform: () => true,
        Plugins: {
          BiometricAuthNative: {
            checkBiometry: async () => ({ isAvailable: false, deviceIsSecure: true }),
            internalAuthenticate: async (options) => { received = options; },
          },
        },
      },
    };

    assert.equal(await biometricAvailable(win), true);
    const result = await verifyBiometricResult('Enable app lock', win);
    assert.equal(result.ok, true);
    assert.equal(received.allowDeviceCredential, true);
    assert.equal(received.androidTitle, 'BricksVault');
  });

  it('surfaces actionable native enrollment errors', async () => {
    const win = {
      Capacitor: {
        isNativePlatform: () => true,
        Plugins: {
          BiometricAuthNative: {
            internalAuthenticate: async () => { throw { code: 'biometryNotEnrolled', message: 'native failure' }; },
          },
        },
      },
    };

    const result = await verifyBiometricResult('Unlock BricksVault', win);
    assert.equal(result.ok, false);
    assert.match(result.message, /Android settings/i);
  });
});

// Build a fake JWT (header.payload.signature) with base64url, no padding —
// matching how Supabase access tokens are encoded.
function fakeJwt(payloadObj) {
  const b64url = (obj) =>
    Buffer.from(JSON.stringify(obj)).toString('base64')
      .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  return `${b64url({ alg: 'HS256', typ: 'JWT' })}.${b64url(payloadObj)}.sig`;
}

describe('jwtSub', () => {
  it('extracts the sub claim from a base64url token (no padding)', () => {
    // 'a'.repeat(...) shifts payload length so the base64 needs padding —
    // verifies the decode tolerates missing '=' padding.
    const sub = 'abc-123-user';
    assert.equal(jwtSub(fakeJwt({ sub, role: 'authenticated' })), sub);
  });

  it('distinguishes two different accounts (the account-switch case)', () => {
    const a = jwtSub(fakeJwt({ sub: 'user-A', name: 'aaaa' }));
    const b = jwtSub(fakeJwt({ sub: 'user-B', name: 'bb' }));
    assert.equal(a, 'user-A');
    assert.equal(b, 'user-B');
    assert.notEqual(a, b);
  });

  it('returns null for missing or malformed tokens', () => {
    assert.equal(jwtSub(null), null);
    assert.equal(jwtSub(undefined), null);
    assert.equal(jwtSub(''), null);
    assert.equal(jwtSub('not-a-jwt'), null);
    assert.equal(jwtSub('only.two'), null);
    assert.equal(jwtSub(fakeJwt({ role: 'authenticated' })), null);
  });
});

describe('cleanTagLabel', () => {
  it('strips the scraper metadata suffix', () => {
    assert.equal(cleanTagLabel('Harry Potter|n'), 'Harry Potter');
    assert.equal(cleanTagLabel('Albus Dumbledore|n '), 'Albus Dumbledore');
  });
  it('leaves plain tags untouched', () => {
    assert.equal(cleanTagLabel('Castle'), 'Castle');
  });
  it('handles empties and non-strings without throwing', () => {
    assert.equal(cleanTagLabel(''), '');
    assert.equal(cleanTagLabel(null), '');
    assert.equal(cleanTagLabel(undefined), '');
    assert.equal(cleanTagLabel(42), '42');
  });
});

describe('pluralize', () => {
  it('uses the singular for exactly one', () => {
    assert.equal(pluralize(1, 'set'), '1 set');
  });
  it('adds s otherwise', () => {
    assert.equal(pluralize(0, 'set'), '0 sets');
    assert.equal(pluralize(2, 'alert'), '2 alerts');
  });
  it('accepts an irregular plural', () => {
    assert.equal(pluralize(3, 'entry', 'entries'), '3 entries');
  });
});

// Every service with a live probe must have a row to click it from. Both
// `turnstile` and `merge` sat in TESTABLE with no PROVIDER_GROUPS entry, so the
// probe existed, passed its own tests, and was unreachable in the console — the
// same shape of bug as an admin section with no tab.
describe('admin console service wiring', () => {
  it('renders a row for every testable service', async () => {
    const { TESTABLE, PROVIDER_GROUPS } = await import('../views/me-admin-config.js');
    const rendered = new Set(PROVIDER_GROUPS.flatMap(([, keys]) => keys));
    const orphans = [...TESTABLE].filter((key) => !rendered.has(key));
    assert.deepEqual(orphans, [], `testable services with no console row: ${orphans.join(', ')}`);
  });
});

describe('cleanFacetList', () => {
  it('drops junk placeholder values from real catalog facets', () => {
    const input = ['Star Wars', ':null', 'null', 'N/A', 'Unknown', 'Random', '{t.b.a.}', 'Technic', 'undefined', 'none', '-', '???'];
    assert.deepEqual(cleanFacetList(input), ['Star Wars', 'Technic']);
  });
  it('sorts A→Z when asked, keeping real values', () => {
    assert.deepEqual(
      cleanFacetList(['Technic', 'Star Wars', 'Icons', 'null'], { sort: true }),
      ['Icons', 'Star Wars', 'Technic'],
    );
  });
  it('preserves the given order by default (popularity)', () => {
    assert.deepEqual(cleanFacetList(['Technic', 'Star Wars', 'Icons']), ['Technic', 'Star Wars', 'Icons']);
  });
  it('de-dupes case-insensitively, keeping the first spelling', () => {
    assert.deepEqual(cleanFacetList(['City', 'city', 'CITY', 'Castle']), ['City', 'Castle']);
  });
  it('trims whitespace and tolerates non-arrays / non-strings', () => {
    assert.deepEqual(cleanFacetList(['  Space  ', 42, null, 'Space']), ['Space']);
    assert.deepEqual(cleanFacetList(null), []);
    assert.deepEqual(cleanFacetList(undefined), []);
  });
});

describe('escapeHtml', () => {
  it('escapes < > & " characters', () => {
    assert.equal(escapeHtml('<script>'), '&lt;script&gt;');
    assert.equal(escapeHtml('A & B'), 'A &amp; B');
    assert.equal(escapeHtml('"quoted"'), '&quot;quoted&quot;');
  });

  it("escapes single quotes so a single-quoted attribute stays safe", () => {
    assert.equal(escapeHtml("it's"), 'it&#39;s');
  });

  it('handles null / undefined gracefully', () => {
    assert.equal(escapeHtml(null), '');
    assert.equal(escapeHtml(undefined), '');
    assert.equal(escapeHtml(0), '0');
  });

  it('leaves clean strings untouched', () => {
    assert.equal(escapeHtml('hello world'), 'hello world');
  });
});

describe('fmtPct', () => {
  it('prefixes positive with +', () => {
    assert.equal(fmtPct(0.125), '+12.5%');
    assert.equal(fmtPct(0), '+0.0%');
  });

  it('negative has no + prefix', () => {
    assert.equal(fmtPct(-0.3), '-30.0%');
  });

  it('rounds to one decimal', () => {
    assert.equal(fmtPct(0.1234), '+12.3%');
  });
});

describe('clamp', () => {
  it('returns min when x is below range', () => assert.equal(clamp(-5, 0, 10), 0));
  it('returns max when x is above range', () => assert.equal(clamp(15, 0, 10), 10));
  it('returns x when within range', () => assert.equal(clamp(5, 0, 10), 5));
  it('handles equal bounds', () => assert.equal(clamp(3, 7, 7), 7));
});

describe('themeHue', () => {
  it('returns a number in [0, 360)', () => {
    const h = themeHue('Star Wars');
    assert.ok(h >= 0 && h < 360, `expected [0,360), got ${h}`);
  });

  it('returns same value for same input (deterministic)', () => {
    assert.equal(themeHue('City'), themeHue('City'));
    assert.equal(themeHue('Technic'), themeHue('Technic'));
  });

  it('different themes produce different hues (collision test on common themes)', () => {
    const themes = ['Star Wars', 'City', 'Technic', 'Friends', 'Harry Potter', 'Icons'];
    const hues = themes.map(themeHue);
    const unique = new Set(hues);
    assert.equal(unique.size, themes.length, `collisions among ${hues}`);
  });

  it('empty string returns 0', () => {
    assert.equal(themeHue(''), 0);
    assert.equal(themeHue(), 0);
  });
});

describe('bricklinkBuyURL', () => {
  it('appends -1 when no dash present', () => {
    assert.equal(bricklinkBuyURL('75192'), 'https://www.bricklink.com/v2/catalog/catalogitem.page?S=75192-1');
  });

  it('uses existing dash as-is', () => {
    assert.equal(bricklinkBuyURL('75192-1'), 'https://www.bricklink.com/v2/catalog/catalogitem.page?S=75192-1');
  });
});

describe('computeDealScore', () => {
  const activeSet = { current_value: 100, ebay_value: null, retired: false };
  const retiredSet = { current_value: 100, ebay_value: null, retired: true };

  it('returns null when no market value', () => {
    assert.equal(computeDealScore({ current_value: null, ebay_value: null, retired: false }, 80), null);
  });

  it('returns null when storePrice is zero', () => {
    assert.equal(computeDealScore(activeSet, 0), null);
  });

  it('great deal: active set ≥ 15% below market', () => {
    const r = computeDealScore(activeSet, 80);  // 20% below
    assert.equal(r.verdict, 'great');
    assert.ok(r.pct > 0);
    assert.ok(r.label.includes('below market'));
  });

  it('great deal threshold for retired set is 5% (lower bar)', () => {
    const r = computeDealScore(retiredSet, 94);  // 6% below market — great for retired, fair for active
    assert.equal(r.verdict, 'great');
    const rActive = computeDealScore(activeSet, 94);  // only 6% — not enough for active
    assert.equal(rActive.verdict, 'fair');
  });

  it('fair deal: within ±5% of market (active)', () => {
    const r = computeDealScore(activeSet, 97);  // 3% below — fair
    assert.equal(r.verdict, 'fair');
  });

  it('overpriced: storePrice > 5% above market', () => {
    const r = computeDealScore(activeSet, 110);  // 10% above
    assert.equal(r.verdict, 'over');
    assert.ok(r.pct < 0);
    assert.ok(r.label.includes('above market'));
  });

  it('prefers ebay_value over current_value when set', () => {
    const set = { current_value: 50, ebay_value: 100, retired: false };
    const r = computeDealScore(set, 80);  // 20% below eBay market
    assert.equal(r.verdict, 'great');
  });

  it('prefers condition-aware eBay sold comps over legacy values', () => {
    const set = { current_value: 50, ebay_value: 70, ebay_new_value: 100, ebay_used_value: 60, retired: false };
    assert.equal(marketValueForCondition(set, 'new'), 100);
    assert.equal(marketValueForCondition(set, 'sealed'), 100);
    assert.equal(marketValueForCondition(set, 'used_good'), 60);
    const r = computeDealScore(set, 80);
    assert.equal(r.verdict, 'great');
  });

  it('judges a price against the value the app shows, not an old eBay average', () => {
    const set = {
      year: 2015, current_value: 50, ebay_new_value: 300, ebay_used_value: 20, market_value: 200,
      valuation: { read_enabled: true, new: { fair_value: 200, confidence: 'medium' }, used: { fair_value: 104, confidence: 'estimated' } },
    };
    assert.equal(marketValueForCondition(set, 'new'), 200);
    assert.equal(marketValueForCondition(set, 'used_good'), 104);
    assert.equal(marketValueForCondition({ ...set, value_withheld: true }, 'new'), null);
    // No used price at all: a share of the sealed one, never all of it.
    const year = new Date().getFullYear();
    assert.equal(marketValueForCondition({ current_value: 100, year }, 'used_good'), 75);
    assert.equal(marketValueForCondition({ market_value: 100, year: year - 30 }, 'used_good'), 42);
  });

  it('pct is (market - store) / market', () => {
    const r = computeDealScore(activeSet, 70);  // 30% below
    assert.ok(Math.abs(r.pct - 0.3) < 0.0001, `expected 0.3, got ${r.pct}`);
  });
});

describe('eBay sold helpers', () => {
  it('summarizes new, used, counts, and timestamps', () => {
    const summary = ebaySoldSummary({
      ebay_new_value: 120,
      ebay_used_value: 75,
      ebay_new_qty: 8,
      ebay_used_qty: 4,
      ebay_new_cached_at: '2026-06-09 10:00:00',
      ebay_used_cached_at: '2026-06-09 11:00:00',
    });
    assert.equal(summary.newValue, 120);
    assert.equal(summary.usedValue, 75);
    assert.equal(summary.newSampleCount, 8);
    assert.equal(summary.usedSampleCount, 4);
    assert.equal(summary.legacy, false);
  });

  it('keeps legacy ebay_value readable until sold comps arrive', () => {
    const summary = ebaySoldSummary({ ebay_value: 99, ebay_cached_at: '2026-06-01 00:00:00' });
    assert.equal(summary.newValue, 99);
    assert.equal(summary.newUpdatedAt, '2026-06-01 00:00:00');
    assert.equal(summary.legacy, true);
  });
});

describe('displayValueOf', () => {
  it('returns null for a withheld value so surfaces show no price, not $0', () => {
    assert.equal(displayValueOf({ value_withheld: true, current_value: 257 }), null);
  });
  it('prefers market_value, then blended_value, then current_value', () => {
    assert.equal(displayValueOf({ market_value: 900, blended_value: 850, current_value: 800 }), 900);
    assert.equal(displayValueOf({ blended_value: 850, current_value: 800 }), 850);
    assert.equal(displayValueOf({ current_value: 800 }), 800);
    assert.equal(displayValueOf({}), 0);
  });
  it('ignores zero/negative values in the chain', () => {
    assert.equal(displayValueOf({ market_value: 0, blended_value: 850 }), 850);
    assert.equal(displayValueOf({ market_value: -5, blended_value: 0, current_value: 42 }), 42);
  });
});

describe('canonical pricing surfaces', () => {
  it('normalizes legacy wishlist math to the same fair value as set detail', () => {
    const item = withDisplayValue({ market_value: 357.47, blended_value: 360.2, current_value: 410, target_price: 350 });
    assert.equal(item.current_value, 357.47);
    assert.equal(item.target_price, 350);
  });
});

describe('mobile keyboard shell', () => {
  it('collapses fixed chrome for focused mobile inputs', () => {
    assert.equal(shouldUseKeyboardShell({ editable: true, compact: true, innerHeight: 800, viewportHeight: 800 }), true);
    assert.equal(shouldUseKeyboardShell({ editable: false, compact: true, innerHeight: 800, viewportHeight: 500 }), false);
    assert.equal(shouldUseKeyboardShell({ editable: true, compact: false, innerHeight: 800, viewportHeight: 500 }), true);
  });
});

describe('scanner failure states', () => {
  it('does not label provider setup failures as photo no-matches', () => {
    assert.deepEqual(classifyScanFailure('Sign in or add your own Gemini API key'), { kind: 'setup', label: 'Setup needed', retryable: false });
    assert.equal(classifyScanFailure('Quota exceeded (HTTP 429)').kind, 'limit');
    assert.equal(classifyScanFailure("Couldn't identify the set").kind, 'nomatch');
  });

  it('presents an explicit non-LEGO response distinctly from infrastructure failures', () => {
    assert.deepEqual(classifyScanFailure("Plot twist: that doesn't look like a LEGO set. Try pointing me at some bricks!"), {
      kind: 'notlego',
      label: 'Not LEGO',
      retryable: true,
    });
  });

  it('keeps genuine timeout and offline failures distinct from non-LEGO results', () => {
    assert.equal(classifyScanFailure('The scan timed out.').kind, 'timeout');
    assert.equal(classifyScanFailure('Network offline.').kind, 'offline');
  });
});

describe('authentication failure classification', () => {
  it('clears sessions only for credential failures', () => {
    assert.equal(isCredentialAuthFailure('Unauthorized: expired token'), true);
    assert.equal(isCredentialAuthFailure('Unauthorized: malformed token'), true);
    assert.equal(isCredentialAuthFailure('Could not verify the request'), false);
    assert.equal(isCredentialAuthFailure('Sign in or add your own Gemini API key'), false);
  });
});

describe('manual scanner input', () => {
  it('normalizes complete and bare LEGO set numbers', () => {
    assert.deepEqual(manualScanTarget('71043-1'), { kind: 'set', value: '71043-1' });
    assert.deepEqual(manualScanTarget(' 71043 '), { kind: 'set', value: '71043-1' });
  });

  it('keeps retail barcodes separate and rejects short noise', () => {
    assert.deepEqual(manualScanTarget('5 709 123 456 789'), { kind: 'barcode', value: '5709123456789' });
    assert.deepEqual(manualScanTarget('12-AB'), { kind: 'invalid', value: '' });
  });
});

describe('flipEconomics', () => {
  it('computes fees on the converted price and converts the fixed fee', () => {
    // 100 USD at rate 2 → gross 200; 10% marketplace = 20; 5% + $0.30×2 payment
    // = 10.60; shipping 5 + tax 1 → net = 200 − 36.60 = 163.40.
    const r = flipEconomics({ marketUsd: 100, rate: 2, feePct: 10, paymentPct: 5, shipping: 5, tax: 1 });
    assert.equal(r.gross, 200);
    assert.equal(r.marketplaceFee, 20);
    assert.equal(Math.round(r.paymentFee * 100) / 100, 10.6);
    assert.equal(Math.round(r.net * 100) / 100, 163.4);
  });
  it('returns null with no usable market value and never goes negative', () => {
    assert.equal(flipEconomics({ marketUsd: 0 }), null);
    assert.equal(flipEconomics({}), null);
    const r = flipEconomics({ marketUsd: 1, feePct: 500 });
    assert.equal(r.net, 0);
  });
  it('defaults rate to 1 (USD passthrough)', () => {
    const r = flipEconomics({ marketUsd: 100, feePct: 13.25, paymentPct: 2.9 });
    assert.equal(r.gross, 100);
    assert.equal(Math.round(r.paymentFee * 100) / 100, 3.2);
  });
});

describe('isEstimatedValue / estMark', () => {
  it('flags formula, local, AI and unknown methods as estimates', () => {
    assert.equal(isEstimatedValue({ valuation_method: 'formula_bulk', current_value: 120 }), true);
    assert.equal(isEstimatedValue({ valuation_method: 'local', current_value: 50 }), true);
    assert.equal(isEstimatedValue({ valuation_method: 'ai', current_value: 80 }), true);
    assert.equal(isEstimatedValue({ current_value: 10 }), true);
    assert.equal(estMark({ valuation_method: 'formula_bulk' }), '~');
  });
  it('never flags market-derived values', () => {
    assert.equal(isEstimatedValue({ valuation_method: 'market', current_value: 120 }), false);
    assert.equal(isEstimatedValue({ valuation_method: 'formula_bulk', market_value: 900 }), false);
    assert.equal(isEstimatedValue({ valuation_method: 'formula_bulk', blended_value: 900 }), false);
    assert.equal(estMark({ valuation_method: 'market' }), '');
  });
  it('marks an engine value that is only our estimate, per condition', () => {
    const set = {
      market_value: 200, valuation_method: 'market',
      valuation: { read_enabled: true, new: { fair_value: 200, confidence: 'medium' }, used: { fair_value: 128, confidence: 'estimated', flags: ['used_estimate'] } },
    };
    assert.equal(estMark(set), '');
    assert.equal(estMark(set, 'used_good'), '~');
    assert.equal(estMark({ ...set, condition: 'used_good' }), '~'); // a saved used copy
    assert.equal(valuationConfidencePresentation(set, 'used').label, 'Rough estimate');
    assert.match(valuationConfidencePresentation(set, 'used').detail, /sealed price/);
    const guess = { market_value: 90, valuation: { read_enabled: true, new: { fair_value: 90, confidence: 'estimated' } } };
    assert.equal(estMark(guess), '~');
    assert.equal(valuationConfidencePresentation(guess).label, 'Rough estimate');
    assert.equal(estMark({ blended_value: 90, blended_confidence: 'estimated' }), '~');
  });
  it('treats coming-soon retail as a fact, not an estimate', () => {
    assert.equal(isEstimatedValue({ coming_soon: true, valuation_method: 'formula_bulk' }), false);
  });
});

describe('valuationTrust', () => {
  it('marks expired market values as an older price', () => {
    const trust = valuationTrust({ freshness: 'expired', confidence: 'medium', valuation_method: 'market' });
    assert.equal(trust.tone, 'warn');
    assert.equal(trust.label, 'Older price');
  });

  it('marks formula bulk values as estimates', () => {
    const trust = valuationTrust({ valuation_method: 'formula_bulk', cached_at: new Date().toISOString() });
    assert.equal(trust.tone, 'warn');
    assert.equal(trust.label, 'Estimate');
  });

  it('marks fresh high-confidence values as high confidence', () => {
    const trust = valuationTrust({ freshness: 'fresh', confidence: 'high', primary_value_source: 'brickeconomy' });
    assert.equal(trust.tone, 'ok');
    assert.equal(trust.label, 'High confidence');
  });

  it('defaults an uncorroborated BrickEconomy row to low confidence, never "Market price"', () => {
    // No explicit confidence from the API (offline/legacy row): a lone scrape
    // must not wear the ok-tone "Market price" badge.
    const trust = valuationTrust({ valuation_method: 'brickeconomy', freshness: 'fresh' });
    assert.equal(trust.tone, 'warn');
    assert.equal(trust.label, 'Low confidence');
  });

  it('flags AI-estimated values as an AI estimate, not a market price', () => {
    const trust = valuationTrust({ valuation_method: 'ai', confidence: 'medium', freshness: 'fresh' });
    assert.equal(trust.tone, 'warn');
    assert.equal(trust.label, 'AI estimate');
  });
});

describe('valuationConfidencePresentation', () => {
  it('gives the catalog card and the set page the SAME label for one row', () => {
    // Regression: the card badge said "Market price" while the detail chip said
    // "Good estimate" for the identical medium-confidence set.
    const set = { valuation_method: 'market', confidence: 'medium', freshness: 'fresh' };
    assert.equal(valuationConfidencePresentation(set).label, 'Good estimate');
  });

  it('labels high confidence as a reliable price', () => {
    assert.equal(valuationConfidencePresentation({ confidence: 'high' }).label, 'Reliable price');
  });

  it('labels formula and AI values as estimates, never a market price', () => {
    assert.equal(valuationConfidencePresentation({ valuation_method: 'formula_bulk' }).label, 'Rough estimate');
    assert.equal(valuationConfidencePresentation({ valuation_method: 'ai', confidence: 'medium' }).label, 'Estimated');
  });

  it('keeps an uncorroborated BrickEconomy row out of the market-price wording', () => {
    assert.equal(valuationConfidencePresentation({ valuation_method: 'brickeconomy' }).label, 'Rough estimate');
  });

  it('prefers the v3 valuation confidence when the read path is enabled', () => {
    const set = { valuation: { read_enabled: true, new: { confidence: 'high' } }, confidence: 'low' };
    assert.equal(valuationConfidencePresentation(set).label, 'Reliable price');
  });

  it('shows coming-soon sets as announced retail, not an estimate', () => {
    assert.equal(valuationConfidencePresentation({ coming_soon: 1 }).label, 'Coming soon');
  });
});

describe('catalogFilterSummary', () => {
  it('returns semantic data rather than assembled UI prose', () => {
    assert.deepEqual(catalogFilterSummary({}), { count: 0, parts: [] });
  });

  it('summarizes search, theme, retired state, and ranges', () => {
    const summary = catalogFilterSummary({
      catalogQ: 'falcon',
      catalogTheme: 'Star Wars',
      catalogRetired: true,
      catalogRanges: { min_year: 2010, max_year: 2020, min_value: 100, max_value: 250 }
    });
    assert.deepEqual(summary, {
      count: 7,
      parts: [
        { kind: 'search', value: 'falcon' },
        { kind: 'value', value: 'Star Wars' },
        { kind: 'status', value: 'retired' },
        { kind: 'range', field: 'year', min: 2010, max: 2020 },
        { kind: 'range', field: 'value', min: 100, max: 250 },
      ],
    });
  });

  it('counts active catalog filters for badges', () => {
    assert.equal(activeCatalogFilterCount({
      catalogQ: 'falcon',
      catalogTheme: 'Star Wars',
      catalogRetired: 'retired',
      catalogDeal: true,
      catalogRanges: { min_year: 2010, max_year: '' },
    }), 5);
  });
});

describe('figFilterSummary', () => {
  it('returns semantic data rather than assembled UI prose', () => {
    assert.deepEqual(figFilterSummary({ figRarity: 'all', figOwned: 'all', figSeries: 'all' }), { count: 0, parts: [] });
  });

  it('summarizes minifig search, rarity, ownership, and series', () => {
    assert.deepEqual(figFilterSummary({
      figQ: 'wolf',
      figRarity: 'rare',
      figOwned: 'unowned',
      figSeries: 'Collectible Minifigures',
    }), {
      count: 4,
      parts: [
        { kind: 'search', value: 'wolf' },
        { kind: 'rarity', value: 'rare' },
        { kind: 'ownership', value: 'unowned' },
        { kind: 'series', value: 'Collectible Minifigures' },
      ],
    });
  });
  it('counts active minifig filters for badges', () => {
    assert.equal(activeFigFilterCount({
      figQ: 'wolf',
      figRarity: 'rare',
      figOwned: 'owned',
      figSeries: 'Collectible Minifigures',
    }), 4);
    assert.equal(activeFigFilterCount({ figRarity: 'all', figOwned: 'all', figSeries: 'all' }), 0);
  });
});

describe('classifyJobRun', () => {
  it('classifies completed provider no-data notes as retryable no-ops', () => {
    const job = classifyJobRun({ status: 'completed', error: 'Brickset barcode backfill returned no data; retry later' });
    assert.equal(job.label, 'Retryable no-op');
    assert.equal(job.retryable, true);
    assert.equal(job.needsAttention, false);
  });

  it('classifies D1 corruption as a hard error', () => {
    const job = classifyJobRun({ status: 'error', error: 'D1_ERROR: database disk image is malformed: SQLITE_CORRUPT' });
    assert.equal(job.label, 'Hard error');
    assert.equal(job.needsAttention, true);
  });

  it('keeps expired worker slices retryable', () => {
    const job = classifyJobRun({ status: 'expired', error: 'Worker run stopped before completion' });
    assert.equal(job.label, 'Stopped');
    assert.equal(job.retryable, true);
  });

  it('marks running jobs without a fresh heartbeat as stalled and retryable', () => {
    const now = Date.parse('2026-06-10T15:00:00Z');
    const staleRun = {
      status: 'running',
      started_at: '2000-01-01 00:00:00',
      updated_at: '2000-01-01 00:00:00',
    };
    assert.equal(isStalledJobRun(staleRun, { now, staleMinutes: 10 }), true);
    const job = classifyJobRun(staleRun);
    assert.equal(job.label, 'Stalled');
    assert.equal(job.retryable, true);
  });

  it('separates quota limits from hard job errors', () => {
    const job = classifyJobRun({ status: 'error', error: 'Provider EXCEED_LIMIT HTTP 429' });
    assert.equal(job.label, 'Quota limited');
    assert.equal(job.needsAttention, false);
    assert.equal(job.retryable, true);
  });

  it('separates provider access blocks from retryable notes', () => {
    const job = classifyJobRun({ status: 'error', error: 'eBay Marketplace Insights HTTP 401 insufficient permissions' });
    assert.equal(job.label, 'Provider blocked');
    assert.equal(job.needsAttention, true);
    assert.equal(job.retryable, false);
  });
});

describe('admin helper classification', () => {
  it('classifies provider quota states as expected limits', () => {
    const provider = classifyProviderHealth({
      service: 'brickinsights',
      configured: true,
      status: 'down',
      last_fail_at: '2026-06-10 10:00:00',
      last_error: 'HTTP 429 rate limited',
    });
    assert.equal(provider.label, 'Quota limited');
    assert.equal(provider.quotaLimited, true);
    assert.equal(provider.blocked, false);
  });

  it('clears the quota badge once the provider has succeeded since the failure', () => {
    // BrickEconomy: last OK 30 minutes ago, last fail 47 days ago, 0/80 of its
    // daily quota used — yet it was badged "Quota limited" because last_error
    // still held an old HTTP 429 and nothing checked whether it was current.
    const provider = classifyProviderHealth({
      service: 'brickeconomy',
      configured: true,
      status: 'ok',
      last_ok_at: '2026-07-29 09:45:00',
      last_fail_at: '2026-06-12 13:58:00',
      last_error: 'HTTP 429',
    });
    assert.equal(provider.quotaLimited, false);
    assert.notEqual(provider.label, 'Quota limited');
  });

  it('reports a switched-off source as Off rather than demanding action', () => {
    // A disabled provider must not be presented as a current failure.
    const provider = classifyProviderHealth({
      service: 'retired-source',
      configured: true,
      disabled: true,
      status: 'down',
      last_ok_at: null,
      last_fail_at: '2026-06-13 09:11:00',
      last_error: 'HTTP 403',
    });
    assert.equal(provider.label, 'Off');
    assert.equal(provider.actionable, false);
    assert.equal(provider.blocked, false);
    assert.equal(provider.tone, 'neutral');
  });

  it('still flags a source that is switched ON but failing', () => {
    const provider = classifyProviderHealth({
      service: 'retired-source',
      configured: true,
      disabled: false,
      status: 'down',
      last_fail_at: '2026-06-13 09:11:00',
      last_error: 'HTTP 403',
    });
    assert.equal(provider.blocked, true);
    assert.equal(provider.label, 'Needs access');
  });

  it('labels a provider firewall block as blocked by the provider, not needs access', () => {
    const provider = classifyProviderHealth({
      service: 'rebrickable', configured: true, status: 'down',
      last_ok_at: '2026-12-31 13:00:28', last_fail_at: '2027-01-01 01:58:16',
      last_error: 'Firewall block: rebrickable.com refuses requests from our server with a web page, not a key error',
    });
    assert.equal(provider.label, 'Blocked by provider');
    assert.equal(provider.tone, 'danger');
  });

  it('treats Amazon as optional so an unqualified account is not triaged', () => {
    const provider = classifyProviderHealth({ service: 'amazon', configured: false, status: 'unknown' });
    assert.equal(provider.optional, true);
    assert.equal(provider.actionable, false);
    assert.equal(provider.label, 'Optional setup');
  });

  it('classifies eBay 401 as sold-comps blocked', () => {
    const provider = classifyProviderHealth({
      service: 'ebay',
      configured: true,
      status: 'down',
      last_fail_at: '2026-06-10 10:00:00',
      last_error: 'Marketplace Insights HTTP 401 insufficient permissions',
    });
    assert.equal(provider.label, 'Sold comps blocked');
    assert.equal(provider.blocked, true);
  });

  it('validates and normalizes source tuning inputs', () => {
    const result = validateSourceTuningInput({
      bricklink: { enabled: true, weight: '1,25', dailyCap: '4000', refreshDays: '14' },
      ebay: { enabled: false, weight: '-1', dailyCap: '0', refreshDays: '' },
    });
    assert.equal(result.ok, false);
    assert.equal(result.config.bricklink.weight, 1.25);
    assert.equal(result.config.bricklink.dailyCap, 4000);
    assert.equal(result.config.bricklink.refreshDays, 14);
    assert.ok(result.errors.ebay.length >= 2);
  });

  it('groups repeated completed jobs for admin history', () => {
    const groups = groupAdminJobRuns([
      { id: 3, job_type: 'populate_everything', status: 'completed' },
      { id: 2, job_type: 'populate_everything', status: 'completed' },
      { id: 1, job_type: 'valuation', status: 'error', error: 'D1_ERROR: database disk image is malformed: SQLITE_CORRUPT' },
    ]);
    assert.equal(groups[0].count, 2);
    assert.equal(groups[1].state.label, 'Hard error');
  });
});

describe('jobProgressSummary', () => {
  it('formats determinate running progress', () => {
    const progress = jobProgressSummary({
      status: 'running',
      progress_current: 25,
      progress_total: 100,
      progress_label: 'Importing sets',
    });
    assert.equal(progress.pct, 25);
    assert.equal(progress.countText, '25 / 100');
    assert.equal(progress.active, true);
    assert.equal(progress.label, 'Importing sets');
  });

  it('shows completed jobs as full progress', () => {
    const progress = jobProgressSummary({
      status: 'completed',
      progress_current: 3,
      progress_total: 4,
    });
    assert.equal(progress.pct, 100);
    assert.equal(progress.active, false);
  });

  it('does not treat stalled running jobs as active progress', () => {
    const progress = jobProgressSummary({
      status: 'running',
      progress_current: 433,
      progress_total: 600,
      updated_at: '2000-01-01 00:00:00',
    });
    assert.equal(progress.pct, 72);
    assert.equal(progress.active, false);
  });
});

describe('annualizedROI', () => {
  it('returns null for zero purchase price', () => {
    assert.equal(annualizedROI(0, 200, 3), null);
  });

  it('returns null for zero years owned', () => {
    assert.equal(annualizedROI(100, 200, 0), null);
  });

  it('computes 2x in 3 years correctly (~26% annualized)', () => {
    const roi = annualizedROI(100, 200, 3);
    assert.ok(roi !== null);
    assert.ok(Math.abs(roi - 26.0) < 0.1, `expected ~26.0%, got ${roi?.toFixed(2)}`);
  });

  it('1x (no gain) returns 0%', () => {
    const roi = annualizedROI(100, 100, 5);
    assert.ok(Math.abs(roi) < 0.001, `expected ~0, got ${roi}`);
  });

  it('loss scenario returns negative ROI', () => {
    const roi = annualizedROI(100, 50, 2);
    assert.ok(roi !== null && roi < 0, `expected negative, got ${roi}`);
  });
});

describe('parseMarkdown', () => {
  it('returns empty string for falsy input', () => {
    assert.equal(parseMarkdown(''), '');
    assert.equal(parseMarkdown(null), '');
  });

  it('escapes HTML before processing (XSS prevention)', () => {
    const out = parseMarkdown('<script>evil()</script>');
    assert.ok(!out.includes('<script>'), 'raw script tag must be escaped');
    assert.ok(out.includes('&lt;script&gt;'));
  });

  it('converts **bold** to <strong>', () => {
    assert.ok(parseMarkdown('**bold**').includes('<strong>bold</strong>'));
  });

  it('converts *italic* to <em>', () => {
    assert.ok(parseMarkdown('*italic*').includes('<em>italic</em>'));
  });

  it('converts ## header', () => {
    assert.ok(parseMarkdown('## Title').includes('<h2>Title</h2>'));
  });

  it('wraps bullet list items in <ul><li>', () => {
    const out = parseMarkdown('- item one\n- item two');
    assert.ok(out.includes('<ul'), 'should open ul');
    assert.ok(out.includes('<li>item one</li>'));
    assert.ok(out.includes('<li>item two</li>'));
    assert.ok(out.includes('</ul>'));
  });

  it('bold inside XSS input is double-escaped (not rendered as tag)', () => {
    // Ensure that <b> in input is escaped, not treated as Markdown bold
    const out = parseMarkdown('<b>not bold</b>');
    assert.ok(!out.includes('<b>'));
    assert.ok(out.includes('&lt;b&gt;'));
  });
});

describe('computeSpreadSignals', () => {
  const item = (over = {}) => ({
    set_num: '75192-1', name: 'Falcon', quantity: 1,
    bl_new_value: 100, ebay_new_value: null, current_value: 100, ...over,
  });

  it('returns empty signals for no items', () => {
    const out = computeSpreadSignals([]);
    assert.equal(out.hot.length, 0);
    assert.equal(out.cold.length, 0);
    assert.equal(out.totalUpside, 0);
  });

  it('classifies eBay >= 15% above BrickLink as hot', () => {
    const out = computeSpreadSignals([item({ ebay_new_value: 120 })]);
    assert.equal(out.hot.length, 1);
    assert.equal(out.cold.length, 0);
    assert.ok(Math.abs(out.hot[0].spread - 0.2) < 1e-9);
    assert.equal(out.totalUpside, 20);
  });

  it('classifies eBay >= 15% below BrickLink as cold', () => {
    const out = computeSpreadSignals([item({ ebay_new_value: 80 })]);
    assert.equal(out.cold.length, 1);
    assert.equal(out.hot.length, 0);
    assert.equal(out.totalUpside, 0);
  });

  it('ignores spreads inside the threshold', () => {
    const out = computeSpreadSignals([item({ ebay_new_value: 110 })]);
    assert.equal(out.hot.length, 0);
    assert.equal(out.cold.length, 0);
  });

  it('skips items missing eBay or reference value', () => {
    const out = computeSpreadSignals([
      item({ ebay_new_value: null }),
      item({ ebay_new_value: 150, bl_new_value: null, current_value: null }),
    ]);
    assert.equal(out.hot.length + out.cold.length, 0);
  });

  it('multiplies the gap by quantity and sorts by gap', () => {
    const out = computeSpreadSignals([
      item({ set_num: 'a', ebay_new_value: 120, quantity: 1 }),
      item({ set_num: 'b', ebay_new_value: 120, quantity: 3 }),
    ]);
    assert.equal(out.hot[0].item.set_num, 'b');
    assert.equal(out.hot[0].gap, 60);
    assert.equal(out.totalUpside, 80);
  });

  it('falls back to legacy ebay_value and current_value reference', () => {
    const out = computeSpreadSignals([
      item({ ebay_new_value: null, ebay_value: 130, bl_new_value: null, current_value: 100 }),
    ]);
    assert.equal(out.hot.length, 1);
  });

  it('honors a custom threshold', () => {
    const out = computeSpreadSignals([item({ ebay_new_value: 110 })], { threshold: 0.05 });
    assert.equal(out.hot.length, 1);
  });
});

describe('formatRelativeTime', () => {
  const now = Date.parse('2026-06-27T12:00:00Z');
  it('returns — for missing/bad values', () => {
    assert.equal(formatRelativeTime(null, now), '—');
    assert.equal(formatRelativeTime('not-a-date', now), '—');
  });
  it('parses SQLite UTC strings and ISO', () => {
    assert.equal(formatRelativeTime('2026-06-27 11:59:55', now), 'just now');
    assert.equal(formatRelativeTime('2026-06-27 11:58:00', now), '2m ago');
    assert.equal(formatRelativeTime('2026-06-27T09:00:00Z', now), '3h ago');
    assert.equal(formatRelativeTime('2026-06-25 12:00:00', now), '2d ago');
  });

  it('uses Intl relative time for a supplied non-English locale', () => {
    assert.match(formatRelativeTime('2026-06-27 11:58:00', now, 'uk'), /хв/);
  });
});

describe('adminJobStartFeedback', () => {
  it('uses a run id only when the endpoint actually returned one', () => {
    const calls = [];
    const translate = (key, vars = {}) => { calls.push({ key, vars }); return key; };
    assert.deepEqual(adminJobStartFeedback('pricechartingBulk', { run_id: 42 }, translate), { message: 'admin.jobStarted', pollsRun: true });
    assert.deepEqual(calls, [{ key: 'admin.jobStarted', vars: { id: 42 } }]);
  });

});

describe('processRunBadge', () => {
  it('maps status to tone + label', () => {
    assert.deepEqual(processRunBadge({ status: 'running' }), { tone: 'running', label: 'Running' });
    assert.deepEqual(processRunBadge({ status: 'failed' }), { tone: 'danger', label: 'Failed' });
    assert.deepEqual(processRunBadge({ status: 'ok' }), { tone: 'ok', label: 'OK' });
    assert.deepEqual(processRunBadge({}), { tone: 'idle', label: 'Not run yet' });
  });
});

describe('liquidityLabel', () => {
  it('returns null for unknown/zero volume', () => {
    assert.equal(liquidityLabel(undefined), null);
    assert.equal(liquidityLabel(0), null);
    assert.equal(liquidityLabel(-5), null);
  });
  it('classifies fast / steady / slow by yearly units sold', () => {
    assert.equal(liquidityLabel(40).level, 'fast');
    assert.equal(liquidityLabel(30).level, 'fast');
    assert.equal(liquidityLabel(10).level, 'steady');
    assert.equal(liquidityLabel(6).level, 'steady');
    assert.equal(liquidityLabel(2).level, 'slow');
  });
  it('carries the rounded volume and a label', () => {
    assert.deepEqual(liquidityLabel(33.6), { level: 'fast', label: 'Sells fast', volume: 34 });
  });
});

describe('buyWindow', () => {
  it('returns null without target or current value', () => {
    assert.equal(buyWindow({}), null);
    assert.equal(buyWindow({ target_price: 100 }), null);
    assert.equal(buyWindow({ current_value: 100 }), null);
  });

  it('reports at-target when current <= target', () => {
    const bw = buyWindow({ target_price: 100, current_value: 95 });
    assert.equal(bw.state, 'near');
    assert.ok(bw.label.includes('at your target'));
  });

  it('reports almost-at-target within 5%', () => {
    const bw = buyWindow({ target_price: 100, current_value: 104 });
    assert.equal(bw.state, 'near');
    assert.ok(bw.label.includes('almost'));
  });

  it('estimates weeks when trending down toward target', () => {
    const bw = buyWindow({ target_price: 100, current_value: 120, trend_weekly: -5 });
    assert.equal(bw.state, 'approaching');
    assert.equal(bw.weeks, 4);
    assert.ok(bw.label.includes('~4 wks'));
  });

  it('returns null when the ETA exceeds a year', () => {
    assert.equal(buyWindow({ target_price: 100, current_value: 200, trend_weekly: -0.5 }), null);
  });

  it('reports moving away when trending up', () => {
    const bw = buyWindow({ target_price: 100, current_value: 120, trend_weekly: 3 });
    assert.equal(bw.state, 'away');
  });

  it('returns null without trend data above the near band', () => {
    assert.equal(buyWindow({ target_price: 100, current_value: 120, trend_weekly: null }), null);
    assert.equal(buyWindow({ target_price: 100, current_value: 120 }), null);
  });
});

describe('pricePerPiece', () => {
  it('returns null for missing data or tiny sets', () => {
    assert.equal(pricePerPiece({}), null);
    assert.equal(pricePerPiece({ pieces: 500 }), null);
    assert.equal(pricePerPiece({ pieces: 10, current_value: 50 }), null);
  });

  it('computes $/pc and delta against the $0.11 baseline', () => {
    const r = pricePerPiece({ pieces: 1000, current_value: 110, retired: false });
    assert.ok(Math.abs(r.ppp - 0.11) < 1e-9);
    assert.ok(Math.abs(r.delta) < 1e-9);
  });

  it('flags a value buy when well under baseline', () => {
    const r = pricePerPiece({ pieces: 1000, current_value: 70, retired: false });
    assert.ok(r.delta < -0.25);
  });

  it('uses a 1.4x baseline for retired sets', () => {
    const active = pricePerPiece({ pieces: 1000, current_value: 154, retired: false });
    const retired = pricePerPiece({ pieces: 1000, current_value: 154, retired: true });
    assert.ok(active.delta > 0.35);
    assert.ok(Math.abs(retired.delta) < 1e-9);
  });
});

describe('parseCSVTable', () => {
  it('handles quoted cells with embedded commas and doubled quotes', () => {
    const rows = parseCSVTable('a,"b, c","say ""hi"""\n1,2,3\n');
    assert.deepEqual(rows, [['a', 'b, c', 'say "hi"'], ['1', '2', '3']]);
  });

  it('strips CR and drops the trailing blank line (interior empties stay for the row parser to skip)', () => {
    const rows = parseCSVTable('x,y\r\n1,2\r\n\r\n');
    assert.deepEqual(rows, [['x', 'y'], ['1', '2'], ['']]);
  });
});

describe('parseCollectionCSV', () => {
  it('imports a Brickset-style export (Number/QtyOwned/PricePaid/DateAcquired)', () => {
    const csv = 'Number,Theme,Year,SetName,Pieces,QtyOwned,DateAcquired,PricePaid,Notes\n' +
      '75192-1,Star Wars,2017,Millennium Falcon,7541,2,2020-10-15,649.99,UCS grail';
    const rows = parseCollectionCSV(csv);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].set_num, '75192-1');
    assert.equal(rows[0].quantity, 2);
    assert.equal(rows[0].purchase_price, 649.99);
    assert.equal(rows[0].purchased_at, '2020-10-15');
    assert.equal(rows[0].notes, 'UCS grail');
  });

  it('imports a BrickEconomy-style export and normalizes bare set numbers', () => {
    const csv = 'Number,Name,Condition,Qty,Paid,Purchase Date\n' +
      '75257,Millennium Falcon,Used,1,89.5,2023-01-02';
    const rows = parseCollectionCSV(csv);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].set_num, '75257-1'); // bare number gets the canonical -1
    assert.equal(rows[0].condition, 'used_good');
    assert.equal(rows[0].purchase_price, 89.5);
    assert.equal(rows[0].purchased_at, '2023-01-02');
  });

  it('does not treat a market Value column as the price paid', () => {
    const csv = 'Number,Value\n10307,1200';
    const rows = parseCollectionCSV(csv);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].set_num, '10307-1');
    assert.equal(rows[0].purchase_price, null);
  });

  it('returns [] when the set_num column is missing', () => {
    assert.deepEqual(parseCollectionCSV('name,qty\nFalcon,1\n'), []);
  });

  it('matches loose header names ("Set Number", "date_added")', () => {
    const rows = parseCollectionCSV('Set Number,Quantity,date_added\n75192-1,2,2024-03-05\n');
    assert.equal(rows.length, 1);
    assert.equal(rows[0].set_num, '75192-1');
    assert.equal(rows[0].quantity, 2);
    assert.equal(rows[0].purchased_at, '2024-03-05');
  });

  it('maps condition strings onto the schema enum', () => {
    const csv = 'set_num,condition\nA,Sealed\nB,Used - Good\nC,acceptable\nD,brand new\n';
    const conds = parseCollectionCSV(csv).map(r => r.condition);
    assert.deepEqual(conds, ['sealed', 'used_good', 'used_acceptable', 'new']);
  });

  it('nulls unparseable dates and prices, defaults quantity to 1', () => {
    const rows = parseCollectionCSV('set_num,purchase_price,purchased_at\n10240-1,not-a-price,not-a-date\n');
    assert.equal(rows[0].quantity, 1);
    assert.equal(rows[0].purchase_price, null);
    assert.equal(rows[0].purchased_at, null);
  });

  it('skips blank lines and rows without a set number', () => {
    const rows = parseCollectionCSV('set_num,quantity\n\n,3\n21309-1,1\n');
    assert.equal(rows.length, 1);
    assert.equal(rows[0].set_num, '21309-1');
  });
});

describe('sanitizeMoneyInput', () => {
  it('parses plain and symbol-prefixed amounts', () => {
    assert.equal(sanitizeMoneyInput('1299'), 1299);
    assert.equal(sanitizeMoneyInput('$ 1,234.56'), 1234.56);
    assert.equal(sanitizeMoneyInput('€89,99'), 89.99);
  });

  it('handles EU style with both separators', () => {
    assert.equal(sanitizeMoneyInput('1.299,50'), 1299.5);
    assert.equal(sanitizeMoneyInput('1,299.50'), 1299.5);
  });

  it('treats comma groups of three as thousands', () => {
    assert.equal(sanitizeMoneyInput('1,299'), 1299);
  });

  it('rejects garbage and negatives', () => {
    assert.equal(sanitizeMoneyInput('abc'), null);
    assert.equal(sanitizeMoneyInput(''), null);
    assert.equal(sanitizeMoneyInput(null), null);
    assert.equal(sanitizeMoneyInput('-5'), null);
  });
});

describe('routeMetaFor', () => {
  it('assigns child routes to their owning bottom-nav section', async () => {
    const { routeMetaFor } = await import('../route-meta.js');
    // "What can I build" is a Vault section in the 2026 shell.
    assert.equal(routeMetaFor('/build').nav, '/');
    assert.equal(routeMetaFor('/wishlist').nav, '/wishlist');
    // Set detail is reachable from Vault, Catalog and Minifigs alike, so no
    // bottom-nav tab should light up there.
    assert.equal(routeMetaFor('/set/10300-1').nav, null);
    assert.equal(routeMetaFor('/leaderboard').nav, '/me');
    assert.equal(routeMetaFor('/u/demo').nav, '/me');
    assert.equal(routeMetaFor('/add').nav, '/add');
    assert.equal(routeMetaFor('/pile').nav, '/pile');
  });

  it('shows no floating Scan button: Scan lives in the bottom bar', async () => {
    const { routeMetaFor } = await import('../route-meta.js');
    assert.equal(routeMetaFor('/').scanFab, false);
    assert.equal(routeMetaFor('/').fab, false);
    assert.equal(routeMetaFor('/minifigs').fab, false);
    assert.equal(routeMetaFor('/add').scanFab, false);
    assert.equal(routeMetaFor('/add').fab, false);
    assert.equal(routeMetaFor('/minifigs').scanFab, false);
    assert.equal(routeMetaFor('/set/10300-1').scanFab, false);
    assert.equal(routeMetaFor('/me').scanFab, false);
    assert.equal(routeMetaFor('/pile').scanFab, false);
  });

  it('hides the AI FAB on operational and full-screen routes', async () => {
    const { routeMetaFor } = await import('../route-meta.js');
    assert.equal(routeMetaFor('/pile').fab, false);
    assert.equal(routeMetaFor('/login').fab, false);
    assert.equal(routeMetaFor('/me/admin').fab, false);
    assert.equal(routeMetaFor('/me/data').fab, false);
    assert.equal(routeMetaFor('/me/integrations').fab, false);
    assert.equal(routeMetaFor('/').fab, false); // nothing floats over Vault prices
    assert.equal(routeMetaFor('/build').fab, true);
  });

  it('classifies unrecognized hashes as unknown rather than Vault', async () => {
    const { routeMetaFor } = await import('../route-meta.js');
    const unknown = routeMetaFor('/no-such-route');
    assert.equal(unknown.key, 'unknown');
    assert.equal(unknown.nav, null);
  });
});

describe('native auth helpers', () => {
  it('uses the verified Pages App Link callback on native platforms', async () => {
    const { authRedirectUrlForPlatform } = await import('../lib/native-auth.js');
    const nativeWin = {
      Capacitor: { isNativePlatform: () => true },
      location: { origin: 'https://localhost', pathname: '/' },
    };
    const webWin = {
      Capacitor: { isNativePlatform: () => false },
      location: { origin: 'https://localhost', pathname: '/app/' },
    };
    assert.equal(authRedirectUrlForPlatform(nativeWin), 'https://bricksvault.app/?native_oauth=1');
    assert.equal(authRedirectUrlForPlatform(webWin), 'https://localhost/app/');
  });

  it('builds a Supabase Google authorize URL with the selected redirect target', async () => {
    const { buildSupabaseProviderAuthUrl } = await import('../lib/native-auth.js');
    const url = new URL(buildSupabaseProviderAuthUrl(
      'https://example.supabase.co',
      'google',
      'app.bricksvault://auth/callback',
    ));
    assert.equal(url.origin, 'https://example.supabase.co');
    assert.equal(url.pathname, '/auth/v1/authorize');
    assert.equal(url.searchParams.get('provider'), 'google');
    assert.equal(url.searchParams.get('redirect_to'), 'app.bricksvault://auth/callback');
    assert.equal(url.searchParams.get('prompt'), 'select_account');
  });

  it('extracts only trusted BricksVault OAuth callback hashes', async () => {
    const { nativeOAuthCallbackFromWebBridge, oauthHashFromCallbackUrl } = await import('../lib/native-auth.js');
    assert.equal(
      oauthHashFromCallbackUrl('app.bricksvault://auth/callback#access_token=tok&refresh_token=ref'),
      '#access_token=tok&refresh_token=ref',
    );
    assert.equal(
      oauthHashFromCallbackUrl('app.bricksvault://auth/callback#error=access_denied'),
      '#error=access_denied',
    );
    assert.equal(oauthHashFromCallbackUrl('app.bricksvault://wrong/callback#access_token=tok'), '');
    assert.equal(
      oauthHashFromCallbackUrl('https://bricksvault.app/#access_token=tok&refresh_token=ref'),
      '#access_token=tok&refresh_token=ref',
    );
    assert.equal(oauthHashFromCallbackUrl('https://example.com/#access_token=tok'), '');
    assert.equal(
      nativeOAuthCallbackFromWebBridge('https://bricksvault.app/?native_oauth=1#access_token=tok&refresh_token=ref'),
      '', // A bridge without transaction state must never forward credentials.
    );
    assert.equal(nativeOAuthCallbackFromWebBridge('https://bricksvault.app/#access_token=tok'), '');
    assert.equal(
      nativeOAuthCallbackFromWebBridge('https://bricksvault.app/?native_oauth=1&auth_state=abc#access_token=tok'),
      'app.bricksvault://auth/callback?auth_state=abc#access_token=tok',
    );
    assert.equal(
      oauthHashFromCallbackUrl('app.bricksvault://auth/callback?auth_state=abc#access_token=tok'),
      '#access_token=tok&auth_state=abc',
    );
  });

  it('PKCE: forwards only the one-time code through the app scheme', async () => {
    const { nativeOAuthCallbackFromWebBridge, oauthHashFromCallbackUrl } = await import('../lib/native-auth.js');
    assert.equal(
      nativeOAuthCallbackFromWebBridge('https://bricksvault.app/?native_oauth=1&auth_state=abc&code=c0de'),
      'app.bricksvault://auth/callback?auth_state=abc&code=c0de',
    );
    assert.equal(
      nativeOAuthCallbackFromWebBridge('https://bricksvault.app/?native_oauth=1&auth_state=abc&error=access_denied&error_description=No'),
      'app.bricksvault://auth/callback?auth_state=abc&error=access_denied&error_description=No',
    );
    assert.equal(nativeOAuthCallbackFromWebBridge('https://bricksvault.app/?native_oauth=1&code=c0de'), '');
    assert.equal(
      oauthHashFromCallbackUrl('app.bricksvault://auth/callback?auth_state=abc&code=c0de'),
      '#auth_state=abc&code=c0de',
    );
    // A verified App Link may deliver the bridge URL straight to the app.
    assert.equal(
      oauthHashFromCallbackUrl('https://bricksvault.app/?native_oauth=1&auth_state=abc&code=c0de'),
      '#native_oauth=1&auth_state=abc&code=c0de',
    );
  });

  it('PKCE: authorize URL carries an S256 challenge of the verifier', async () => {
    const { buildSupabaseProviderAuthUrl, createPkceVerifier, pkceChallenge } = await import('../lib/native-auth.js');
    const verifier = createPkceVerifier();
    assert.match(verifier, /^[a-f0-9]{64}$/);
    // RFC 7636 appendix B test vector.
    assert.equal(await pkceChallenge('dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk'), 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM');
    const url = new URL(buildSupabaseProviderAuthUrl('https://example.supabase.co', 'google', 'https://bricksvault.app/', 'chal'));
    assert.equal(url.searchParams.get('code_challenge'), 'chal');
    assert.equal(url.searchParams.get('code_challenge_method'), 's256');
  });
});

describe('Amazon affiliate isolation', () => {
  it('expires API prices after 23 hours and keeps the link-only fallback', async () => {
    const { AMAZON_OFFER_TTL_MS, amazonOfferIsFresh, amazonOfferHTML } = await import('../lib/amazon-affiliate.js');
    const now = Date.now();
    const base = {
      available: true,
      mode: 'creators_api',
      url: 'https://www.amazon.fr/s?k=LEGO&tag=brickvault-test',
      price: 99.99,
      currency: 'EUR',
      checked_at: new Date(now - AMAZON_OFFER_TTL_MS + 1000).toISOString(),
      disclosure: 'As an Amazon Associate, Brickvault earns from qualifying purchases.',
    };
    assert.equal(amazonOfferIsFresh(base, now), true);
    assert.equal(amazonOfferIsFresh({ ...base, checked_at: new Date(now - AMAZON_OFFER_TTL_MS).toISOString() }, now), false);
    const staleHTML = amazonOfferHTML({ ...base, checked_at: new Date(now - AMAZON_OFFER_TTL_MS - 1000).toISOString() });
    assert.match(staleHTML, /Check current price/);
    assert.doesNotMatch(staleHTML, /99[.,]99/);
    assert.match(staleHTML, /rel="sponsored nofollow noopener"/);
  });

  it('reports Android only for a native Capacitor runtime and opens Browser externally', async () => {
    const { brickvaultPlatform, openExternalCommerce } = await import('../lib/amazon-affiliate.js');
    const calls = [];
    const nativeWin = {
      Capacitor: {
        isNativePlatform: () => true,
        Plugins: { Browser: { open: async (payload) => calls.push(payload) } },
      },
    };
    assert.equal(brickvaultPlatform(nativeWin), 'android');
    assert.equal(brickvaultPlatform({ Capacitor: { isNativePlatform: () => false } }), 'web');
    assert.equal(await openExternalCommerce('https://www.amazon.fr/test', nativeWin), true);
    assert.deepEqual(calls, [{ url: 'https://www.amazon.fr/test' }]);
  });

  it('exposes Pricing as a first-class admin section', async () => {
    const { ADMIN_SECTIONS, ADMIN_JOB_TOOLS } = await import('../views/me-admin-config.js');
    assert.ok(ADMIN_SECTIONS.some(([id, label]) => id === 'adminPricing' && label === 'Pricing'));
    // PriceCharting jobs are enabled now that signals flow only from verified
    // mappings (unique UPC / price agreement); the on-demand verify runs the
    // same promotion path as the hourly drain.
    assert.ok(!ADMIN_JOB_TOOLS.pricechartingBulk.disabled);
    assert.equal(ADMIN_JOB_TOOLS.pricechartingVerify.url, '/api/admin/run-pricecharting-verify');
  });
});

describe('native sharing', () => {
  it('uses the Capacitor share sheet before the browser API', async () => {
    const { shareContent } = await import('../lib/native-share.js');
    const calls = [];
    const win = {
      Capacitor: {
        isNativePlatform: () => true,
        Plugins: { Share: { share: async payload => { calls.push(payload); } } },
      },
      navigator: { share: async () => { throw new Error('browser share should not run'); } },
    };
    const payload = { title: 'Set', text: 'A LEGO set', url: 'https://example.test/#/set/1' };
    assert.equal(await shareContent(payload, win), 'shared');
    assert.deepEqual(calls, [payload]);
  });

  it('falls back to Web Share and distinguishes unsupported devices', async () => {
    const { shareContent } = await import('../lib/native-share.js');
    let browserCalls = 0;
    const web = {
      Capacitor: { isNativePlatform: () => false },
      navigator: { share: async () => { browserCalls++; } },
    };
    assert.equal(await shareContent({ title: 'Set' }, web), 'shared');
    assert.equal(browserCalls, 1);
    assert.equal(await shareContent({ title: 'Set' }, { navigator: {} }), 'unsupported');
  });
});

describe('native CSV export', () => {
  it('writes to the native cache and opens the system share sheet', async () => {
    const { exportBlob } = await import('../lib/native-file-export.js');
    const calls = [];
    const win = {
      Capacitor: {
        isNativePlatform: () => true,
        Plugins: {
          Filesystem: {
            writeFile: async payload => { calls.push(['write', payload]); },
            getUri: async payload => { calls.push(['uri', payload]); return { uri: 'content://cache/brickvault.csv' }; },
          },
          Share: { share: async payload => { calls.push(['share', payload]); } },
        },
      },
    };
    assert.equal(await exportBlob(new Blob(['set_num\n71043-1']), 'brickvault.csv', {}, win), 'shared');
    assert.equal(calls[0][0], 'write');
    assert.equal(calls[0][1].directory, 'CACHE');
    assert.deepEqual(calls[2][1].files, ['content://cache/brickvault.csv']);
  });
});

import { resolveDownloadResume } from '../lib/pure.js';

describe('resolveDownloadResume', () => {
  it('returns 0 when meta is null', () => {
    assert.equal(resolveDownloadResume(null, 206, ''), 0);
  });
  it('returns 0 when loadedBytes is 0', () => {
    assert.equal(resolveDownloadResume({ loadedBytes: 0, complete: false }, 206, ''), 0);
  });
  it('returns 0 when download is already complete', () => {
    assert.equal(resolveDownloadResume({ loadedBytes: 500, complete: true }, 206, ''), 0);
  });
  it('returns 0 when server returns 200 (Range ignored)', () => {
    assert.equal(resolveDownloadResume({ loadedBytes: 500, complete: false }, 200, ''), 0);
  });
  it('returns loadedBytes on 206 with no etag in meta', () => {
    assert.equal(resolveDownloadResume({ loadedBytes: 500, complete: false }, 206, ''), 500);
  });
  it('returns loadedBytes on 206 with matching etag', () => {
    assert.equal(resolveDownloadResume({ loadedBytes: 500, etag: '"abc"', complete: false }, 206, '"abc"'), 500);
  });
  it('returns 0 on 206 with mismatched etag (content changed)', () => {
    assert.equal(resolveDownloadResume({ loadedBytes: 500, etag: '"abc"', complete: false }, 206, '"xyz"'), 0);
  });
  it('trusts partial when server 206 response has no etag but meta does', () => {
    assert.equal(resolveDownloadResume({ loadedBytes: 500, etag: '"abc"', complete: false }, 206, null), 500);
  });
});

import { nextOfflineBannerState } from '../lib/pure.js';

describe('nextOfflineBannerState (offline banner debounce)', () => {
  const run = (events, start = 'online') => events.reduce((s, e) => nextOfflineBannerState(s, e), start);

  it('schedules (does not show) on the first offline signal', () => {
    assert.equal(nextOfflineBannerState('online', 'offline'), 'pending');
  });

  it('shows only after the grace window elapses', () => {
    assert.equal(nextOfflineBannerState('pending', 'grace'), 'offline');
  });

  it('cancels before the grace elapses — the boot/flap flash case', () => {
    // online --offline(transient)--> pending --online(confirmed)--> online:
    // the banner never reached 'offline', so it never painted.
    assert.equal(nextOfflineBannerState('pending', 'online'), 'online');
    assert.equal(run(['offline', 'online']), 'online');
    assert.notEqual(run(['offline', 'online']), 'offline');
  });

  it('hides immediately when back online from a shown banner', () => {
    assert.equal(nextOfflineBannerState('offline', 'online'), 'online');
  });

  it('is idempotent: repeated signals do not re-schedule or change state', () => {
    assert.equal(nextOfflineBannerState('pending', 'offline'), 'pending');
    assert.equal(nextOfflineBannerState('offline', 'offline'), 'offline');
    assert.equal(nextOfflineBannerState('online', 'online'), 'online');
  });

  it('ignores a stray grace event when not pending', () => {
    assert.equal(nextOfflineBannerState('online', 'grace'), 'online');
    assert.equal(nextOfflineBannerState('offline', 'grace'), 'offline');
  });

  it('shows only when offline persists through the grace window', () => {
    assert.equal(run(['offline', 'grace']), 'offline');         // persisted → shown
    assert.equal(run(['offline', 'online', 'grace']), 'online'); // recovered first → stays hidden
  });

  it('treats an unknown/initial state as online', () => {
    assert.equal(nextOfflineBannerState(undefined, 'offline'), 'pending');
    assert.equal(nextOfflineBannerState('garbage', 'online'), 'online');
    assert.equal(nextOfflineBannerState(undefined, 'grace'), 'online');
  });

  it('full reconnect cycle: offline persists, shows, then clears on reconnect', () => {
    assert.equal(run(['offline', 'grace', 'online']), 'online');
  });
});

import { upsertDetailCache } from '../lib/pure.js';

describe('upsertDetailCache (offline set-detail LRU)', () => {
  const mk = (setNum, ts, over = {}) => ({ setNum, set: { set_num: setNum, name: setNum }, entry: null, ts, uid: 'u1', ...over });

  it('inserts into an empty/null store', () => {
    const s = upsertDetailCache(null, mk('1-1', 100));
    assert.equal(s.uid, 'u1');
    assert.deepEqual(Object.keys(s.items), ['1-1']);
    assert.equal(s.items['1-1'].set.name, '1-1');
  });

  it('accumulates multiple sets for the same user', () => {
    let s = upsertDetailCache(null, mk('1-1', 100));
    s = upsertDetailCache(s, mk('2-1', 200));
    assert.deepEqual(Object.keys(s.items).sort(), ['1-1', '2-1']);
  });

  it('refreshes an existing set in place (no duplicate, newer ts/entry win)', () => {
    let s = upsertDetailCache(null, mk('1-1', 100));
    s = upsertDetailCache(s, mk('1-1', 999, { entry: { id: 7, purchase_price: 50 } }));
    assert.equal(Object.keys(s.items).length, 1);
    assert.equal(s.items['1-1'].ts, 999);
    assert.equal(s.items['1-1'].entry.purchase_price, 50);
  });

  it('discards the whole map when the user changes (no cross-user leak)', () => {
    let s = upsertDetailCache(null, mk('1-1', 100, { entry: { purchase_price: 50 } }));
    s = upsertDetailCache(s, mk('9-1', 200, { uid: 'u2' }));
    assert.equal(s.uid, 'u2');
    assert.deepEqual(Object.keys(s.items), ['9-1']);
  });

  it('evicts the oldest entries (by ts) once over cap', () => {
    let s = null;
    // cap 3: insert 4 sets with increasing ts; the oldest (ts=1) is evicted.
    for (const t of [1, 2, 3, 4]) s = upsertDetailCache(s, { ...mk('s' + t, t), cap: 3 });
    assert.equal(Object.keys(s.items).length, 3);
    assert.ok(!s.items['s1'], 'oldest evicted');
    assert.ok(s.items['s4'], 'newest kept');
  });

  it('does not mutate the input store (returns a new reference)', () => {
    const orig = upsertDetailCache(null, mk('1-1', 100));
    const snapshotKeys = Object.keys(orig.items).length;
    const next = upsertDetailCache(orig, mk('2-1', 200));
    assert.notEqual(next, orig);
    assert.equal(Object.keys(orig.items).length, snapshotKeys, 'original untouched');
  });
});

import { allowedInKidsMode } from '../route-meta.js';

describe('allowedInKidsMode', () => {
  it('allows the kids sandbox routes', () => {
    for (const h of ['/kids', '/kids/badges', '/add', '/pile', '/login']) {
      assert.equal(allowedInKidsMode(h), true, `${h} should be allowed`);
    }
  });

  it('blocks every other route (redirects to kids home)', () => {
    for (const h of ['/', '', '/set/75192-1', '/me', '/me/integrations', '/me/data',
                     '/wishlist', '/leaderboard', '/minifigs', '/build', '/u/bob']) {
      assert.equal(allowedInKidsMode(h), false, `${h} should be blocked`);
    }
  });

  it('ignores a leading # and query string', () => {
    assert.equal(allowedInKidsMode('#/add?theme=Star+Wars'), true);
    assert.equal(allowedInKidsMode('#/me?x=1'), false);
  });
});

import { seedFilterSort } from '../lib/pure.js';

describe('seedFilterSort (offline catalog)', () => {
  const rows = [
    { set_num: '1', name: 'Millennium Falcon', theme: 'Star Wars', year: 2017, pieces: 7541, market_value: 850, retail_price: 800, retired: 1, retirement_risk_score: 90 },
    { set_num: '2', name: 'City Police Station', theme: 'City', year: 2022, pieces: 668, market_value: 90, retail_price: 100, lego_retiring_soon: 1, retirement_risk_score: 40 },
    { set_num: '3', name: 'Hogwarts Castle', theme: 'Harry Potter', year: 2018, pieces: 6020, market_value: 430, retail_price: 400, retirement_risk_score: 70 },
  ];

  it('sorts by value descending by default and honors value_asc', () => {
    assert.deepEqual(seedFilterSort(rows, { sort: 'value_desc' }).map(r => r.set_num), ['1', '3', '2']);
    assert.deepEqual(seedFilterSort(rows, { sort: 'value_asc' }).map(r => r.set_num), ['2', '3', '1']);
  });

  it('text search matches name, theme and set number across tokens', () => {
    assert.deepEqual(seedFilterSort(rows, { q: 'hogwarts' }).map(r => r.set_num), ['3']);
    assert.deepEqual(seedFilterSort(rows, { q: 'star wars' }).map(r => r.set_num), ['1']);
    assert.equal(seedFilterSort(rows, { q: 'nonexistent' }).length, 0);
  });

  it('filters by theme, retired, retiring and value range', () => {
    assert.deepEqual(seedFilterSort(rows, { theme: 'City' }).map(r => r.set_num), ['2']);
    assert.deepEqual(seedFilterSort(rows, { retired: '1' }).map(r => r.set_num), ['1']);
    assert.deepEqual(seedFilterSort(rows, { retiring: '1' }).map(r => r.set_num), ['2']);
    assert.deepEqual(seedFilterSort(rows, { min_value: '100' }).map(r => r.set_num).sort(), ['1', '3']);
  });

  it('newest and oldest put merch, promos and empty rows after real sets', () => {
    const mixed = [
      ...rows,
      { set_num: 'p', name: 'Bag Tag', theme: 'Gear', year: 2027, pieces: 1 },
      { set_num: 'q', name: 'Promo Polybag', theme: 'Promotional', year: 2027, pieces: 40 },
      { set_num: 'r', name: 'Placeholder', theme: 'City', year: 2027, pieces: 0 },
    ];
    assert.deepEqual(seedFilterSort(mixed, { sort: 'year_desc' }).map(r => r.set_num).slice(0, 3), ['2', '3', '1']);
    assert.deepEqual(seedFilterSort(mixed, { sort: 'year_asc' }).map(r => r.set_num).slice(0, 3), ['1', '3', '2']);
  });

  it('sorts by year, name and roi', () => {
    assert.deepEqual(seedFilterSort(rows, { sort: 'year_desc' }).map(r => r.set_num), ['2', '3', '1']);
    assert.deepEqual(seedFilterSort(rows, { sort: 'az' }).map(r => r.name)[0], 'City Police Station');
    // ROI: #1 = 50/800=.06, #3 = 30/400=.075, #2 = -10/100=-.1 → 3,1,2
    assert.deepEqual(seedFilterSort(rows, { sort: 'roi_desc' }).map(r => r.set_num), ['3', '1', '2']);
  });

  it('does not mutate the input array', () => {
    const copy = rows.slice();
    seedFilterSort(rows, { sort: 'value_asc' });
    assert.deepEqual(rows, copy);
  });
});

describe('computeStoreVerdict', () => {
  const set = { current_value: 100, valuation_method: 'market', market_value: 100 };

  it('returns null without a market value', () => {
    assert.equal(computeStoreVerdict({}, 50), null);
  });

  it('guides without a store price: grab under market minus the threshold', () => {
    const v = computeStoreVerdict(set);
    assert.equal(v.verdict, 'guide');
    assert.equal(v.market, 100);
    assert.equal(v.grabUnder, 85);
    assert.equal(v.estimated, false);
  });

  it('says grab at 15%+ under market (active sets)', () => {
    const v = computeStoreVerdict(set, 80);
    assert.equal(v.verdict, 'grab');
    assert.equal(v.deltaUsd, 20);
  });

  it('retired sets grab at just 5% under', () => {
    const v = computeStoreVerdict({ ...set, retired: true }, 94);
    assert.equal(v.verdict, 'grab');
  });

  it('says walk away when 5%+ over market', () => {
    assert.equal(computeStoreVerdict(set, 106).verdict, 'walk');
  });

  it('fair in the middle band', () => {
    assert.equal(computeStoreVerdict(set, 95).verdict, 'fair');
  });

  it('flags formula-only values as estimated', () => {
    const v = computeStoreVerdict({ current_value: 50, valuation_method: 'formula_bulk' }, 40);
    assert.equal(v.estimated, true);
  });
});

describe('computeSellSignal', () => {
  it('returns null without a current value', () => {
    assert.equal(computeSellSignal({ purchasePrice: 50 }), null);
  });

  it('sell: big gain + falling trend', () => {
    const s = computeSellSignal({ purchasePrice: 100, currentValue: 150, trend: 'falling', retired: true });
    assert.equal(s.signal, 'sell');
    assert.ok(Math.abs(s.roiPct - 50) < 1e-9);
    assert.ok(s.reasons.some(r => r.id === 'trendDown'));
    assert.ok(s.reasons.every(r => typeof r.id === 'string' && r.vars && typeof r.vars === 'object'));
  });

  it('sell: big gain + flat trend + thin remaining upside', () => {
    const s = computeSellSignal({ purchasePrice: 100, currentValue: 140, trend: 'stable', forecast2y: 145, retired: true });
    assert.equal(s.signal, 'sell');
    assert.ok(s.reasons.some(r => r.id === 'littleUpside'));
  });

  it('hold: still rising with real forecast upside', () => {
    const s = computeSellSignal({ purchasePrice: 100, currentValue: 140, trend: 'rising', forecast2y: 200, retired: true });
    assert.equal(s.signal, 'hold');
    assert.ok(s.reasons.some(r => r.id === 'stillClimbing'));
  });

  it('hold: not retired yet, modest gain', () => {
    const s = computeSellSignal({ purchasePrice: 100, currentValue: 110, trend: 'stable', retired: false });
    assert.equal(s.signal, 'hold');
    assert.ok(s.reasons.some(r => r.id === 'notRetired'));
  });

  it('watch: falling without a healthy gain', () => {
    const s = computeSellSignal({ purchasePrice: 100, currentValue: 105, trend: 'falling' });
    assert.equal(s.signal, 'watch');
    assert.ok(s.reasons.some(r => r.id === 'trendDown'));
  });

  it('works without a purchase price (no ROI, trend-only)', () => {
    const s = computeSellSignal({ currentValue: 100, trend: 'falling' });
    assert.equal(s.signal, 'watch');
    assert.equal(s.roiPct, null);
  });

  it('slope stands in for the trend label', () => {
    const s = computeSellSignal({ purchasePrice: 100, currentValue: 150, slopePctPerWeek: -1.2 });
    assert.equal(s.signal, 'sell');
  });

  it('covers every stable sell-reason identifier with data-only variables', () => {
    const signals = [
      computeSellSignal({ purchasePrice: 100, currentValue: 140, trend: 'stable', forecast2y: 145, salesVolume: 30 }),
      computeSellSignal({ purchasePrice: 100, currentValue: 105, trend: 'falling' }),
      computeSellSignal({ purchasePrice: 100, currentValue: 140, trend: 'rising', forecast2y: 200, retired: false }),
      computeSellSignal({ purchasePrice: 100, currentValue: 100, trend: 'stable', retired: true }),
    ];
    const ids = new Set(signals.flatMap((signal) => signal.reasons.map((reason) => reason.id)));
    assert.deepEqual(ids, new Set([
      'gainSincePurchase', 'trendDown', 'climbFlattened', 'littleUpside', 'sellsFast',
      'stillClimbing', 'forecastUpside', 'notRetired', 'noSellTrigger',
    ]));
    for (const signal of signals) {
      for (const reason of signal.reasons) {
        assert.deepEqual(Object.keys(reason).sort(), ['id', 'vars']);
        assert.ok(Object.values(reason.vars).every((value) => typeof value === 'number'));
      }
    }
  });

  it('keeps user-facing sell prose out of the pure helper', async () => {
    const source = readFileSync(new URL('../lib/pure.js', import.meta.url), 'utf8');
    const helper = source.slice(source.indexOf('export function computeSellSignal'), source.indexOf('export function scanResultHeading'));
    assert.doesNotMatch(helper, /turned down|still climbing|forecast upside|not retired|sell trigger/i);
    assert.match(helper, /reasons\.length \? reasons : \[reason\("watchClosely"\)\]/);
  });
});

describe('scanResultHeading', () => {
  it('distinguishes set-only, minifig-only, and mixed scan responses', () => {
    assert.deepEqual(scanResultHeading(2, 0), { key: 'setsFound', count: 2 });
    assert.deepEqual(scanResultHeading(0, 1), { key: 'minifigsFound', count: 1 });
    assert.deepEqual(scanResultHeading(2, 3), { key: 'mixedResultsFound', count: 5 });
  });
});

import { themeColor, THEME_COLORS } from '../lib/pure.js';

describe('themeColor', () => {
  // Assert against the map rather than hardcoded hex: the exact shades are
  // tuned for contrast (see the ratio test below), so pinning literals here just
  // makes a legitimate accessibility fix look like a regression.
  it('returns the curated pair for a mapped theme', () => {
    assert.deepEqual(themeColor('Star Wars'), THEME_COLORS['Star Wars']);
    assert.deepEqual(themeColor('Technic'), THEME_COLORS['Technic']);
    assert.match(THEME_COLORS['Star Wars'].c, /^#[0-9A-F]{6}$/);
  });

  it('trims and still matches', () => {
    assert.equal(themeColor('  Ninjago  ').c, THEME_COLORS['Ninjago'].c);
  });

  // The whole point of the fallback: themeHue() alone can land on a hue that
  // cannot carry white text (Modular Buildings hashes to 57 = yellow), so the
  // fallback pins lightness rather than passing the raw hue through.
  it('falls back to a dark-enough hue for an unmapped theme', () => {
    const c = themeColor('Modular Buildings');
    assert.match(c.c, /^hsl\(\d+ 42% 38%\)$/);
    assert.match(c.d, /^hsl\(\d+ 44% 28%\)$/);
  });

  it('is stable for the same unmapped theme and differs across themes', () => {
    assert.equal(themeColor('Pirates').c, themeColor('Pirates').c);
    assert.notEqual(themeColor('Pirates').c, themeColor('Vikings').c);
  });

  it('never throws on missing or junk input', () => {
    for (const bad of [undefined, null, '', 0, {}]) {
      const r = themeColor(bad);
      assert.ok(r && typeof r.c === 'string' && typeof r.d === 'string');
    }
  });

  // Deliberate exclusions — bulk non-set rows. If someone "helpfully" adds them
  // later, that is a decision worth making on purpose, not by accident.
  it('leaves the bulk non-set themes unmapped', () => {
    for (const t of ['Gear', 'Books', 'Educational and Dacta']) {
      assert.equal(THEME_COLORS[t], undefined);
    }
  });

  it('every curated colour is dark enough to carry white text', () => {
    const lum = (hex) => {
      const v = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
        .map((x) => (x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4));
      return 0.2126 * v[0] + 0.7152 * v[1] + 0.0722 * v[2];
    };
    for (const [name, { c, d }] of Object.entries(THEME_COLORS)) {
      const ratio = 1.05 / (lum(c) + 0.05);
      assert.ok(ratio >= 4.5, `${name} ${c} contrast ${ratio.toFixed(2)} < 4.5`);
      assert.ok(lum(d) < lum(c), `${name}: d should be deeper than c`);
    }
  });
});

import { normalizeLocale, pickDeviceLocale, lookup, interpolate, SUPPORTED, setLocale, t, tPlural, kidsXpMessage, kidsBadgeLabel } from '../lib/i18n.js';
import { readFileSync } from 'node:fs';
import { en } from '../locales/en.js';
import { de } from '../locales/de.js';
import { fr } from '../locales/fr.js';
import { es } from '../locales/es.js';
import { nl } from '../locales/nl.js';
import { uk } from '../locales/uk.js';
import { zh } from '../locales/zh.js';
import { hi } from '../locales/hi.js';
import { ja } from '../locales/ja.js';

const TRANSLATIONS = { de, fr, es, nl, uk, zh, hi, ja };

describe('i18n', () => {
  it('narrows a region tag to a supported language', () => {
    assert.equal(normalizeLocale('de-AT'), 'de');   // Austrian German -> German
    assert.equal(normalizeLocale('en_GB'), 'en');   // underscore form
    assert.equal(normalizeLocale('FR'), 'fr');      // uppercase
    assert.equal(normalizeLocale('pl'), null);      // unsupported
    assert.equal(normalizeLocale(''), null);
    assert.equal(normalizeLocale(undefined), null);
  });

  // A device set to [pl, de, en] should get German, not English — walking the
  // list in order is the whole point of reading navigator.languages.
  it('picks the first supported device language, in order', () => {
    assert.equal(pickDeviceLocale(['pl', 'de-DE', 'en-US']), 'de');
    assert.equal(pickDeviceLocale(['pl', 'cs']), 'en');   // none supported -> fallback
    assert.equal(pickDeviceLocale([]), 'en');
    assert.equal(pickDeviceLocale(undefined), 'en');
  });

  it('resolves dotted keys and reports misses as undefined', () => {
    assert.equal(lookup(en, 'nav.vault'), 'Vault');
    assert.equal(lookup(en, 'nav.nope'), undefined);
    assert.equal(lookup(en, 'nav'), undefined);        // a group is not a string
    assert.equal(lookup(en, 'a.b.c.d'), undefined);
    assert.equal(lookup({}, 'nav.vault'), undefined);
  });

  // An absent variable leaves {count} visible. "undefined sets" looks like a
  // broken product; a visible placeholder looks like a bug worth reporting.
  it('interpolates and leaves unknown placeholders intact', () => {
    assert.equal(interpolate('{count} sets', { count: 3 }), '3 sets');
    assert.equal(interpolate('{count} sets', {}), '{count} sets');
    assert.equal(interpolate('{a} and {b}', { a: 1, b: 2 }), '1 and 2');
    assert.equal(interpolate('no vars', { a: 1 }), 'no vars');
  });

  it('uses singular count messages and keeps localized Kids level/badge semantics', async () => {
    await setLocale('en');
    assert.equal(tPlural('common.offlineActionsSynced', 1), '1 offline action synced');
    assert.equal(tPlural('scanner.itemsAdded', 1), 'Added 1 item to vault');
    assert.equal(tPlural('scanner.setsSavedOffline', 2), 'Saved 2 sets offline — will sync when connected');
    assert.equal(tPlural('scanner.minifigsFound', 1), '1 minifig found');
    assert.equal(tPlural('scanner.mixedResultsFound', 3), '3 results found (sets and minifigs)');
    assert.equal(kidsXpMessage(5, { level: 2, badge: 'Speed Builder' }), '+5 XP! Level 2! · Badge: Speed Builder! 🎉');
  });

  it('localizes known reward slugs and humanizes an unknown future slug', async () => {
    await setLocale('de');
    assert.equal(kidsBadgeLabel('grand_master'), 'Großmeister');
    await setLocale('ja');
    assert.equal(kidsBadgeLabel('first_brick'), 'はじめのブロック');
    assert.equal(kidsBadgeLabel('future_builder'), 'Future Builder');
    await setLocale('en');
    for (const empty of ['', null, undefined]) assert.equal(kidsBadgeLabel(empty), '');
    assert.equal(kidsXpMessage(5), '+5 XP!');
    assert.equal(kidsXpMessage(5, { level: 2, badge: kidsBadgeLabel(null) }), '+5 XP! Level 2!');
    assert.doesNotMatch(kidsXpMessage(5, { badge: kidsBadgeLabel(undefined) }), /kids\.badge|Badge:/);
  });

  it('uses singular grammar for live market, build, import, and minifig counts', async () => {
    await setLocale('en');
    assert.equal(tPlural('market.salesSuffix', 1), ' / 1 sale');
    assert.equal(tPlural('card.lots', 1), '1 lot');
    assert.equal(tPlural('build.needParts', 1), 'Need 1 more part');
    assert.equal(tPlural('data.errorsCount', 1), '1 error');
    assert.equal(tPlural('data.setsAddedCount', 1), '1 set added');
    assert.equal(t('admin.importedMinifigs', {
      inserted: tPlural('admin.minifigsImported', 1),
      parsed: tPlural('admin.minifigsParsed', 1),
    }), 'Imported 1 minifig of 1 minifig. They map to prices as they’re valued.');
    await setLocale('uk');
    assert.equal(tPlural('market.salesSuffix', 1), ' / 1 продаж');
    assert.equal(tPlural('card.lots', 1), '1 лот');
    assert.equal(tPlural('build.needParts', 1), 'Потрібна ще 1 деталь');
    assert.equal(tPlural('data.errorsCount', 1), '1 помилка');
    assert.equal(tPlural('data.setsAddedCount', 1), 'Додано 1 набір');
    assert.equal(t('admin.importedMinifigs', {
      inserted: tPlural('admin.minifigsImported', 1),
      parsed: tPlural('admin.minifigsParsed', 1),
    }), 'Імпортовано 1 мініфігурку з 1 мініфігурки. Їх буде зіставлено з цінами під час оцінювання.');
    await setLocale('en');
  });

  it('keeps converted live count families grammatical in English and Ukrainian', async () => {
    await setLocale('en');
    assert.equal(tPlural('build.ofOwnedSets', 1), 'of 1 owned set');
    assert.equal(tPlural('build.indexing', 1), 'Indexing 1 more set in the background…');
    assert.equal(tPlural('kids.setsToGo', 1), '1 set to go');
    assert.equal(tPlural('market.sales', 1), '1 verified sale');
    assert.equal(tPlural('detail.reviews', 1), '1 review');
    assert.equal(tPlural('counts.results', 1), '1 result');
    assert.equal(tPlural('counts.figs', 1), '1 fig');
    await setLocale('uk');
    assert.equal(tPlural('counts.results', 1), '1 результат');
    assert.equal(tPlural('counts.results', 2), '2 результати');
    assert.equal(tPlural('counts.results', 5), '5 результатів');
    assert.equal(tPlural('counts.results', 21), '21 результат');
    assert.equal(tPlural('build.indexing', 2), 'У фоні індексуються ще 2 набори…');
    assert.equal(tPlural('market.sales', 2), '2 перевірені продажі');
    assert.equal(tPlural('detail.reviews', 2), '2 відгуки');
    for (const family of ['build.ofOwnedSets', 'kids.setsToGo', 'market.families', 'market.sales', 'detail.fromSources', 'detail.reviews', 'wishlist.setsCount', 'wishlist.alertsCount', 'counts.figs']) {
      for (const count of [1, 2, 5, 21]) assert.equal(typeof tPlural(family, count), 'string', `${family} ${count}`);
    }
    await setLocale('en');
  });

  it('uses final merged locale plural forms for pieces and scan matches', async () => {
    const expected = {
      en: ['1 pc', '2 pcs'], de: ['1 Teil', '2 Teile'], es: ['1 pieza', '2 piezas'],
      fr: ['1 pièce', '2 pièces'], nl: ['1 onderdeel', '2 onderdelen'],
    };
    for (const [locale, [one, other]] of Object.entries(expected)) {
      await setLocale(locale);
      assert.equal(tPlural('card.pieces', 1), one, locale);
      assert.equal(tPlural('card.pieces', 2), other, locale);
      assert.doesNotMatch(tPlural('scanner.bulkMatched', 1, { total: 2 }), /\{(?:matched|n|total)\}/, locale);
    }
    await setLocale('uk');
    assert.equal(tPlural('card.pieces', 1), '1 деталь');
    assert.equal(tPlural('card.pieces', 2), '2 деталі');
    assert.equal(tPlural('card.pieces', 5), '5 деталей');
    assert.equal(tPlural('card.pieces', 21), '21 деталь');
    await setLocale('en');
  });

  it('keeps the portfolio dynamic messages catalogued', () => {
    assert.equal(en.portfolio.wishlistAlertsTooltip, 'Wishlist Alerts ({spikes}, {drops})');
    assert.equal(en.portfolio.bulkLocationPartial, 'Updated {updated} of {total} — {failed} failed, try those again');
  });

  it('keeps production alert and Pro-insight template branches catalogued', () => {
    const wishlist = readFileSync(new URL('../views/portfolio-wishlist.js', import.meta.url), 'utf8');
    // The Pro investor toolkit moved from the Vault's old Insights tab to the
    // dedicated Insights screen (#/insights) in the 2026 redesign.
    const insights = readFileSync(new URL('../views/insights.js', import.meta.url), 'utf8');
    assert.match(wishlist, /tPlural\('wishlist\.unreadAlerts', totalAlerts\)/);
    assert.doesNotMatch(wishlist, /\$\{totalAlerts\}\s*unread\s+alert/);
    assert.match(insights, /t\('portfolio\.insightSignal'/);
    assert.doesNotMatch(insights, /Resale\s+\$\{hot[^\n]*\$\{Math\.abs\(s\.spread/);
  });

  it('selects Ukrainian one/few/many count forms', async () => {
    await setLocale('uk');
    assert.equal(tPlural('wishlist.unreadAlerts', 1), '1 непрочитане сповіщення');
    assert.equal(tPlural('wishlist.unreadAlerts', 2), '2 непрочитані сповіщення');
    assert.equal(tPlural('wishlist.unreadAlerts', 5), '5 непрочитаних сповіщень');
    assert.equal(tPlural('wishlist.unreadAlerts', 21), '21 непрочитане сповіщення');
    await setLocale('en');
  });

  it('renders Ukrainian count families without malformed element, set, or sale nouns', async () => {
    await setLocale('uk');
    assert.equal(tPlural('scanner.minifigsFound', 1), 'Знайдено 1 мініфігурку');
    assert.equal(tPlural('scanner.minifigsFound', 2), 'Знайдено 2 мініфігурки');
    assert.equal(tPlural('scanner.minifigsFound', 5), 'Знайдено 5 мініфігурок');
    assert.equal(tPlural('scanner.mixedResultsFound', 2), 'Знайдено 2 результати (набори й мініфігурки)');
    assert.equal(t('detail.sellReasonTrendDown'), 'Ціновий тренд пішов униз');
    assert.equal(tPlural('data.migrationStillFailing', 1, { error: 'X' }), 'Ще 1 елемент не вдалося перенести: X');
    assert.equal(tPlural('data.migrationStillFailing', 2, { error: 'X' }), 'Ще 2 елементи не вдалося перенести: X');
    assert.equal(tPlural('data.migrationStillFailing', 5, { error: 'X' }), 'Ще 5 елементів не вдалося перенести: X');
    assert.equal(tPlural('data.migrationStillFailing', 21, { error: 'X' }), 'Ще 21 елемент не вдалося перенести: X');
    assert.equal(tPlural('data.setsImported', 1), 'Імпортовано 1 набір');
    assert.equal(tPlural('data.setsImported', 2), 'Імпортовано 2 набори');
    assert.equal(tPlural('data.setsImported', 5), 'Імпортовано 5 наборів');
    assert.equal(tPlural('data.setsImported', 21), 'Імпортовано 21 набір');
    assert.equal(tPlural('detail.sellReasonSellsFast', 1, { volume: 1 }), '1 недавній продаж свідчить про швидкий продаж');
    assert.equal(tPlural('detail.sellReasonSellsFast', 2, { volume: 2 }), '2 недавні продажі свідчать про швидкий продаж');
    assert.equal(tPlural('detail.sellReasonSellsFast', 5, { volume: 5 }), '5 недавніх продажів свідчать про швидкий продаж');
    assert.equal(tPlural('detail.sellReasonSellsFast', 21, { volume: 21 }), '21 недавній продаж свідчить про швидкий продаж');
    assert.equal(tPlural('detail.sellReasonSellsFast', 31, { volume: 31 }), '31 недавній продаж свідчить про швидкий продаж');
    assert.equal(tPlural('detail.sellReasonSellsFast', 32, { volume: 32 }), '32 недавні продажі свідчать про швидкий продаж');
    await setLocale('en');
  });

  it('uses each Ukrainian plural category for every live tPlural family', async () => {
    const families = [
      'common.offlineActionsSynced', 'common.offlineActionsDiscarded', 'common.localItemsSynced',
      'advisor.moreThemes', 'advisor.retiredSetsOfTotal', 'scanner.itemsAdded', 'scanner.itemsSavedOffline', 'scanner.setsSavedOffline', 'scanner.setsFound', 'scanner.minifigsFound', 'scanner.mixedResultsFound',
      'catalog.activeFilters', 'catalog.filterSummaryActive', 'game.streakQuip',
      'admin.countRunning', 'admin.countHealthy', 'admin.countFailed', 'admin.countNotRun', 'admin.completedSlices', 'admin.filled', 'admin.processed', 'admin.figures', 'admin.minifigsImported', 'admin.minifigsParsed',
      'data.restoredFromBackup', 'data.migrationStillFailing', 'data.migrationComplete', 'data.setsImported', 'data.bricklinkSetsImported', 'data.csvImportConfirmTitle', 'data.importedCount', 'data.skippedCount', 'data.errorsCount', 'data.setsAddedCount', 'contributions.approved',
      'integrations.bricksetSyncResult', 'integrations.bricksetSyncSuccess', 'minifigs.appearsInSets', 'minifigs.filterSummaryActive', 'minifigs.inSets', 'minifigs.parts',
      'portfolio.anniversaryCelebration', 'portfolio.insightHeadline', 'portfolio.moreThemes', 'portfolio.wishlistAlertSpikes', 'portfolio.wishlistAlertDrops',
      'wishlist.unreadAlerts', 'community.pendingSubmission', 'detail.partsMissing', 'detail.sellReasonSellsFast', 'market.salesSuffix', 'card.lots', 'build.needParts',
      'time.daysAgo', 'scanner.bulkPartial', 'kids.setsToGo', 'kids.earned', 'market.families', 'market.sales', 'market.onlyForSale', 'market.askingSummary', 'market.askingSummaryWithSold',
      'detail.fromSources', 'detail.reviews', 'detail.priceHistoryDays', 'detail.priceHistoryShort', 'alerts.priceDrop', 'portfolio.bulkLocationPartial', 'portfolio.bulkRemovePartial', 'portfolio.restoredCount',
      'wishlist.setsCount', 'wishlist.alertsCount', 'admin.syncJobSkipped', 'admin.syncJobSummary', 'admin.uploadSuccessToast', 'admin.contributionAction', 'data.csvImportMore', 'data.csvImportConfirmMessage',
      'me.trophyShelf', 'build.ofOwnedSets', 'build.indexing', 'counts.collected', 'counts.owned', 'counts.ofFigs', 'counts.results', 'counts.figs', 'minifigs.ownedCount', 'catalog.filtersWithCount',
    ];
    const suffix = { 1: 'One', 2: 'Few', 5: 'Many', 21: 'One' };
    await setLocale('uk');
    for (const family of families) {
      for (const count of [1, 2, 5, 21]) {
        const key = `${family}${suffix[count]}`;
        const template = lookup(uk, key);
        assert.equal(typeof template, 'string', `missing ${key}`);
        const vars = { n: count, count, added: count, skipped: 0, total: count, date: 'today', value: '$42', set: 'Falcon', items: 'filters', spikes: 'spikes', drops: 'drops' };
        assert.equal(tPlural(family, count, vars), interpolate(template, vars), `${family} at ${count}`);
      }
    }
    await setLocale('en');
  });

  it('renders catalog and minifig summary data through localized templates', async () => {
    await setLocale('uk');
    assert.equal(
      catalogFilterSummaryText({ catalogQ: 'falcon', catalogTheme: 'Star Wars', catalogRetired: 'retired' }, t, tPlural),
      '3 активні: Пошук «falcon» · Star Wars · Лише зняті з виробництва',
    );
    assert.equal(
      figFilterSummaryText({ figQ: 'wolf', figRarity: 'rare', figOwned: 'unowned' }, t, tPlural),
      '3 активні: Пошук «wolf» · Рідкісність: Рідкісна · Лише не у власності',
    );
    await setLocale('en');
  });

  it('preserves existing Kids translations when celebration strings are merged', () => {
    for (const [code, locale] of Object.entries(TRANSLATIONS)) {
      for (const key of ['setsToGo', 'xpToLevel', 'pcs', 'earned']) {
        assert.equal(typeof locale.kids?.[key], 'string', `${code}.kids.${key} was lost`);
        assert.notEqual(locale.kids[key], en.kids[key], `${code}.kids.${key} fell back to English`);
      }
    }
  });

  it('offers every supported language a catalogue, named in its own language', () => {
    const codes = SUPPORTED.map((l) => l.code);
    assert.deepEqual(codes, ['en', 'de', 'fr', 'es', 'nl', 'uk', 'zh', 'hi', 'ja']);
    for (const l of SUPPORTED) assert.ok(l.native && l.english, `${l.code} needs both names`);
    assert.equal(SUPPORTED.find((l) => l.code === 'de').native, 'Deutsch');
  });

  // Every translated key must exist in English, because t() falls back to
  // English before falling back to the raw key. A key that exists ONLY in
  // German means English users see "detail.value" on screen.
  it('has no translation key missing from the English source', () => {
    const flat = (o, p = '') => Object.entries(o).flatMap(([k, v]) =>
      typeof v === 'string' ? [`${p}${k}`] : flat(v, `${p}${k}.`));
    const source = new Set(flat(en));
    const sourceKey = (key) => source.has(key) ? key : key.replace(/(?:Few|Many|Zero|Two)$/, 'Other');
    for (const [code, cat] of Object.entries(TRANSLATIONS)) {
      for (const key of flat(cat)) {
        assert.ok(source.has(sourceKey(key)), `${code}: "${key}" is not in the English source`);
      }
    }
  });

  it('keeps placeholders identical across translations', () => {
    const flat = (o, p = '') => Object.entries(o).flatMap(([k, v]) =>
      typeof v === 'string' ? [[`${p}${k}`, v]] : flat(v, `${p}${k}.`));
    const vars = (s) => (s.match(/\{(\w+)\}/g) || []).sort().join(',');
    const source = new Map(flat(en));
    const sourceValue = (key) => source.get(key) ?? source.get(key.replace(/(?:Few|Many|Zero|Two)$/, 'Other'));
    for (const [code, cat] of Object.entries(TRANSLATIONS)) {
      for (const [key, str] of flat(cat)) {
        assert.equal(vars(str), vars(sourceValue(key)),
          `${code}: "${key}" placeholders drifted from English`);
      }
    }
  });
});

// Every language must cover every English key. This is what "add a language"
// actually costs, and leaving it implicit is how a locale ships 40% translated
// while looking finished on the picker.
describe('i18n coverage', () => {
  const flat = (o, p = '') => Object.entries(o).flatMap(([k, v]) =>
    typeof v === 'string' ? [`${p}${k}`] : flat(v, `${p}${k}.`));
  const SOURCE = flat(en);

  it('reports full coverage for every shipped language', () => {
    const gaps = [];
    for (const [code, cat] of Object.entries(TRANSLATIONS)) {
      const have = new Set(flat(cat));
      const missing = SOURCE.filter((k) => !have.has(k));
      if (missing.length) gaps.push(`${code}: ${missing.length} missing (${missing.slice(0, 3).join(', ')}…)`);
    }
    assert.deepEqual(gaps, [], `incomplete locales:\n  ${gaps.join('\n  ')}`);
  });

  it('has a non-trivial source catalogue', () => {
    assert.ok(SOURCE.length >= 70, `only ${SOURCE.length} keys — did en.js get truncated?`);
  });
});


describe('wishlist target alerts', () => {
  let pure;
  before(async () => { pure = await import('../lib/pure.js'); });

  it('isWishlistAlerting: hit + unacknowledged -> true', () => {
    const { isWishlistAlerting } = pure;
    assert.equal(isWishlistAlerting({ target_price: 100, current_value: 105 }), true);
    assert.equal(isWishlistAlerting({ target_price: 100, current_value: 100 }), true);
  });

  it('isWishlistAlerting: below target -> false', () => {
    const { isWishlistAlerting } = pure;
    assert.equal(isWishlistAlerting({ target_price: 100, current_value: 99.99 }), false);
  });

  it('isWishlistAlerting: dismissed (acknowledged_at set) -> false', () => {
    const { isWishlistAlerting } = pure;
    assert.equal(
      isWishlistAlerting({ target_price: 100, current_value: 150, acknowledged_at: '2026-08-15T00:00:00Z' }),
      false
    );
  });

  it('isWishlistAlerting: missing/invalid values -> false (no crash)', () => {
    const { isWishlistAlerting } = pure;
    assert.equal(isWishlistAlerting(null), false);
    assert.equal(isWishlistAlerting(undefined), false);
    assert.equal(isWishlistAlerting({}), false);
    assert.equal(isWishlistAlerting({ target_price: null, current_value: 50 }), false);
    assert.equal(isWishlistAlerting({ target_price: 'abc', current_value: 50 }), false);
  });

  it('wishlistAlertCount counts only alerting rows', () => {
    const { wishlistAlertCount } = pure;
    const items = [
      { target_price: 100, current_value: 120 },
      { target_price: 100, current_value: 80 },
      { target_price: 100, current_value: 120, acknowledged_at: '2026-08-15T00:00:00Z' },
      { target_price: 100 },
      null,
    ];
    assert.equal(wishlistAlertCount(items), 1);
    assert.equal(wishlistAlertCount([]), 0);
    assert.equal(wishlistAlertCount(null), 0);
  });
});


describe('canonical set market metadata', () => {
  let pure;
  before(async () => { pure = await import('../lib/pure.js'); });

  it('normalizes condition labels and valuation trust from one canonical row', () => {
    const row = {
      set_num: '10276-1',
      condition: 'new',
      quantity: 2,
      blended_value: 180,
      blended_confidence: 'high',
      primary_value_source: 'bricklink',
      market_sources: [{ source: 'bricklink', fresh: true }],
    };
    assert.deepEqual(pure.canonicalSetMarketMeta(row), {
      setNum: '10276-1',
      value: 180,
      condition: 'sealed',
      quantity: 2,
      trust: 'high',
    });
  });

  it('merges fresher canonical market fields without overwriting ownership fields', () => {
    const owned = {
      id: 9,
      set_num: '10276-1',
      condition: 'used',
      quantity: 3,
      current_value: 120,
      valuation_method: 'formula_bulk',
    };
    const fresh = {
      set_num: '10276-1',
      blended_value: 180,
      blended_confidence: 'high',
      primary_value_source: 'bricklink',
      market_sources: [{ source: 'bricklink', fresh: true }],
    };
    const merged = pure.mergeCanonicalSetMarketData([owned], [fresh]);
    assert.equal(merged[0].id, 9);
    assert.equal(merged[0].condition, 'used');
    assert.equal(merged[0].quantity, 3);
    assert.equal(merged[0].blended_value, 180);
    assert.equal(merged[0].current_value, 120);
    assert.equal(merged[0].blended_confidence, 'high');
    assert.equal(merged[0].valuation_method, 'formula_bulk');
  });

  it('keeps ownership rows unchanged when no fresh set row matches', () => {
    const owned = [{ id: 9, set_num: '10276-1', current_value: 120 }];
    assert.deepEqual(pure.mergeCanonicalSetMarketData(owned, []), owned);
  });


  it('does not overwrite ownership facts with catalog fields', () => {
    const owned = [{ id: 9, set_num: '10276-1', condition: 'used', quantity: 3, price_paid: 99 }];
    const fresh = [{ set_num: '10276-1', condition: 'new', quantity: 1, price_paid: 1, blended_value: 180 }];
    const [merged] = pure.mergeCanonicalSetMarketData(owned, fresh);
    assert.equal(merged.condition, 'used');
    assert.equal(merged.quantity, 3);
    assert.equal(merged.price_paid, 99);
    assert.equal(merged.blended_value, 180);
  });
});

describe('openedCopyValue', () => {
  it('caps the sealed value at the BrickLink new-sale average when it has sales', () => {
    assert.equal(openedCopyValue({ bl_new_value: 2122, bl_new_qty: 7 }, 3133), 2122);
  });
  it('keeps the sealed value with no BrickLink new sales or a higher BrickLink average', () => {
    assert.equal(openedCopyValue({ bl_new_value: 2122, bl_new_qty: 0 }, 3133), 3133);
    assert.equal(openedCopyValue({}, 3133), 3133);
    assert.equal(openedCopyValue({ bl_new_value: 4000, bl_new_qty: 3 }, 3133), 3133);
  });
});

describe('distinctHues', () => {
  const gap = (a, b) => { const d = Math.abs(a - b) % 360; return Math.min(d, 360 - d); };
  it('keeps the first hue and spreads near-duplicates apart', () => {
    const out = distinctHues([130, 140, 250, 128, 300]);
    assert.equal(out[0], 130);
    assert.equal(out[2], 250);
    for (let i = 0; i < out.length; i++) for (let j = 0; j < i; j++) assert.ok(gap(out[i], out[j]) >= 45, `${out[i]} vs ${out[j]}`);
  });
  it('normalizes and tolerates junk', () => {
    assert.deepEqual(distinctHues([-10]), [350]);
    assert.deepEqual(distinctHues(['x']), [0]);
  });
});

describe('whatIfLaunch', () => {
  it('compares launch price, today and savings', () => {
    const w = whatIfLaunch({ rrp: 100, year: 2016, value: 200, nowYear: 2026, rate: 0.03 });
    assert.equal(w.years, 10);
    assert.equal(Math.round(w.savings), 134);
    assert.equal(Math.round(w.gainPct), 100);
    assert.ok(w.beatSavings);
  });
  it('is null for this year’s sets and missing prices', () => {
    assert.equal(whatIfLaunch({ rrp: 100, year: 2026, value: 120, nowYear: 2026 }), null);
    assert.equal(whatIfLaunch({ rrp: 0, year: 2010, value: 120, nowYear: 2026 }), null);
  });
});

describe('nextRetiring', () => {
  const today = new Date('2026-10-17T09:00:00Z');
  it('picks the earliest future exit date', () => {
    const rows = [{ name: 'A', exit_date: '2026-12-31' }, { name: 'B', exit_date: '2026-10-29' }, { name: 'C', exit_date: '2025-01-01' }];
    assert.deepEqual(nextRetiring(rows, today), { name: 'B', days: 12 });
  });
  it('falls back to a LEGO retiring-soon flag, skipping retired sets', () => {
    assert.deepEqual(nextRetiring([{ name: 'R', retired: 1, lego_retiring_soon: 1 }, { name: 'T', lego_retiring_soon: 1 }], today), { name: 'T', days: null });
    assert.equal(nextRetiring([], today), null);
  });
});

describe('isRepeatedSignup', () => {
  it('flags the placeholder user Supabase returns for an existing email', () => {
    assert.equal(isRepeatedSignup({ id: 'x', email: 'a@b.c', identities: [] }), true);
    assert.equal(isRepeatedSignup({ user: { identities: [] } }), true);
  });
  it('passes a real new sign-up or a session through', () => {
    assert.equal(isRepeatedSignup({ id: 'x', identities: [{ provider: 'email' }] }), false);
    assert.equal(isRepeatedSignup({ access_token: 't', user: { identities: [] } }), false);
    assert.equal(isRepeatedSignup({ id: 'x' }), false);
    assert.equal(isRepeatedSignup(null), false);
  });
});

describe('localizeStoreUrl', () => {
  it('moves a LEGO.com link to the chosen country', async () => {
    const { localizeStoreUrl } = await import('../lib/pure.js');
    assert.equal(localizeStoreUrl('https://www.lego.com/en-us/product/10305', 'FR'), 'https://www.lego.com/fr-fr/product/10305');
    assert.equal(localizeStoreUrl('https://www.lego.com/en-us/product/10305', 'gb'), 'https://www.lego.com/en-gb/product/10305');
    assert.equal(localizeStoreUrl('https://www.lego.com/service/building-instructions/10305', 'DE'), 'https://www.lego.com/de-de/service/building-instructions/10305');
  });
  it('moves eBay to the local site and keeps the search', async () => {
    const { localizeStoreUrl } = await import('../lib/pure.js');
    assert.equal(localizeStoreUrl('https://www.ebay.com/sch/i.html?_nkw=LEGO%2010305&LH_ItemCondition=1000', 'FR'), 'https://www.ebay.fr/sch/i.html?_nkw=LEGO%2010305&LH_ItemCondition=1000');
    assert.equal(localizeStoreUrl('https://www.ebay.com/sch/i.html?_nkw=x', 'AU'), 'https://www.ebay.com.au/sch/i.html?_nkw=x');
  });
  it('leaves US-only, global and unknown-market links alone', async () => {
    const { localizeStoreUrl } = await import('../lib/pure.js');
    assert.equal(localizeStoreUrl('https://www.walmart.com/search?q=LEGO%2010305', 'FR'), 'https://www.walmart.com/search?q=LEGO%2010305');
    assert.equal(localizeStoreUrl('https://www.lego.com/en-us/product/10305', 'JP'), 'https://www.lego.com/en-us/product/10305');
    assert.equal(localizeStoreUrl('not a url', 'FR'), 'not a url');
  });
});

describe('formatMoneyIn', () => {
  it('writes amounts the way the app language writes numbers', async () => {
    const { formatMoneyIn } = await import('../lib/pure.js');
    const sp = (x) => x.replace(/[\u00a0\u202f]/g, ' ');
    assert.equal(formatMoneyIn(1322, { currency: 'EUR', symbol: '€', locale: 'en', digits: 0 }), '€1,322');
    assert.equal(sp(formatMoneyIn(1322, { currency: 'EUR', symbol: '€', locale: 'uk', digits: 0 })), '1 322 €');
    assert.equal(sp(formatMoneyIn(749.99, { currency: 'EUR', symbol: '€', locale: 'uk' })), '749,99 €');
    assert.equal(sp(formatMoneyIn(1322, { currency: 'EUR', symbol: '€', locale: 'de', digits: 0 })), '1.322 €');
    assert.equal(formatMoneyIn(-712.38, { currency: 'CAD', symbol: 'CA$', locale: 'en' }), '-CA$712.38');
    assert.equal(formatMoneyIn(1300, { currency: 'USD', symbol: '$', locale: 'en', digits: 0, compact: true }), '$1.3K');
    assert.equal(formatMoneyIn(null, { currency: 'USD', symbol: '$' }), '—');
  });
});
describe('localStoreOffers', () => {
  it('keeps the local LEGO.com price and sorts on its USD equivalent', async () => {
    const { localStoreOffers } = await import('../lib/pure.js');
    const rows = localStoreOffers([
      { store: 'lego', price: 749.99, currency: 'EUR', in_stock: true },
      { store: 'walmart', price: 700, in_stock: true },
      { store: 'target', price: 650, in_stock: false },
    ], (cur) => (cur === 'EUR' ? 0.9 : 1));
    assert.deepEqual(rows.map((r) => r.store), ['walmart', 'lego', 'target']);
    assert.equal(rows[1].local_price, 749.99);
    assert.equal(rows[1].price, 833.32);
  });
  it('leaves the USD price unknown when no rate is loaded', async () => {
    const { localStoreOffers } = await import('../lib/pure.js');
    const [row] = localStoreOffers([{ store: 'lego', price: 749.99, currency: 'EUR', in_stock: true }], () => 1);
    assert.equal(row.price, null);
    assert.equal(row.local_price, 749.99);
  });
  it('puts a LEGO.com list price with unknown stock after in-stock offers', async () => {
    const { localStoreOffers } = await import('../lib/pure.js');
    const rows = localStoreOffers([
      { store: 'lego', price: 50, in_stock: null },
      { store: 'walmart', price: 70, in_stock: true },
    ]);
    assert.deepEqual(rows.map((r) => r.store), ['walmart', 'lego']);
  });
});

import { mergeCatalogPage } from '../lib/pure.js';

describe('mergeCatalogPage', () => {
  it('appends new sets and refreshes a set that comes back on a later page', () => {
    const shown = [{ set_num: '42163-1', value: 8 }, { set_num: '42164-1', value: 11 }];
    const page = [{ set_num: '42163-1', value: 9 }, { set_num: '412401-1', value: 5 }];
    const r = mergeCatalogPage(shown, page);
    assert.deepEqual(r.items.map(s => s.set_num), ['42163-1', '42164-1', '412401-1']);
    assert.equal(r.items[0].value, 9);
    assert.deepEqual(r.added.map(s => s.set_num), ['412401-1']);
    assert.deepEqual(r.updated.map(s => s.set_num), ['42163-1']);
  });
  it('drops duplicates inside one page', () => {
    const r = mergeCatalogPage([], [{ set_num: 'a' }, { set_num: 'a' }, { set_num: 'b' }]);
    assert.deepEqual(r.items.map(s => s.set_num), ['a', 'b']);
    assert.deepEqual(r.added.map(s => s.set_num), ['a', 'b']);
  });
});

describe('seedFilterSort tiebreak', () => {
  it('orders equal years by set number, like the API', () => {
    const rows = ['42164-1', '412501-1', '42163-1', '30682-1'].map(n => ({ set_num: n, year: 2024, pieces: 100, theme: 'Technic' }));
    assert.deepEqual(seedFilterSort(rows, { sort: 'year_desc' }).map(s => s.set_num), ['30682-1', '412501-1', '42163-1', '42164-1']);
  });
});

describe('findContactDetails', async () => {
  const { findContactDetails } = await import('../lib/pure.js');
  it('flags emails, phones, links and messengers', () => {
    assert.deepEqual(findContactDetails('Send me a message to my email: someone@gmail.com'), ['email']);
    assert.deepEqual(findContactDetails('+380 67 123 45 67'), ['phone']);
    assert.deepEqual(findContactDetails('напиши у телеграмі'), ['messenger']);
    assert.ok(findContactDetails('www.example.com').includes('link'));
  });
  it('ignores set numbers and plain notes', () => {
    assert.deepEqual(findContactDetails('75258-1 10497-1 21318-1'), []);
    assert.deepEqual(findContactDetails('Box slightly dented'), []);
  });
});

describe('estimateAccuracyClass', () => {
  it('uses the value model age classes (0-3, 4-10, 11+ years)', () => {
    assert.equal(estimateAccuracyClass({ year: 2023 }, 2026), 'New');
    assert.equal(estimateAccuracyClass({ year: 2022 }, 2026), 'Mid');
    assert.equal(estimateAccuracyClass({ year: 2016 }, 2026), 'Mid');
    assert.equal(estimateAccuracyClass({ year: 2015 }, 2026), 'Old');
    assert.equal(estimateAccuracyClass({}, 2026), null);
    assert.equal(estimateAccuracyClass({ year: 0 }, 2026), null);
  });
});

import { priceDataAge } from '../lib/pure.js';
describe('priceDataAge', () => {
  const now = Date.parse('2026-12-29T12:00:00Z');
  it('is null without a usable date', () => {
    assert.equal(priceDataAge(null, now), null);
    assert.equal(priceDataAge('nope', now), null);
  });
  it('counts two weeks as recent and flags a widened range past a month', () => {
    assert.deepEqual(priceDataAge('2026-12-20T12:00:00Z', now), { days: 9, recent: true, wider: false });
    assert.deepEqual(priceDataAge('2026-12-09T12:00:00Z', now), { days: 20, recent: false, wider: false });
    assert.deepEqual(priceDataAge('2026-07-17T12:00:00Z', now), { days: 165, recent: false, wider: true });
  });
  it('never reports a negative age for a clock ahead of the device', () => {
    assert.equal(priceDataAge('2027-01-02T00:00:00Z', now).days, 0);
  });
});

describe('wrappedYear', () => {
  it('recaps the year that just ended through January', () => {
    assert.equal(wrappedYear(new Date(2027, 0, 1)), 2026);
    assert.equal(wrappedYear(new Date(2027, 0, 31, 23, 59)), 2026);
  });
  it('tells the current year from February on', () => {
    assert.equal(wrappedYear(new Date(2027, 1, 1)), 2027);
    assert.equal(wrappedYear(new Date(2026, 11, 31)), 2026);
  });
});

import { newerD1Bookmark, sizedImageUrl } from '../lib/pure.js';

describe('newerD1Bookmark', () => {
  const a = '00007eab-00002bb5-00005154-b6441b49f5cff3d40d9534797f80e5ed';
  const b = '00007eab-00002bb6-00000001-00000000000000000000000000000000';
  it('keeps the newest valid bookmark', () => {
    assert.equal(newerD1Bookmark('', a), a);
    assert.equal(newerD1Bookmark(a, b), b);
    assert.equal(newerD1Bookmark(b, a), b);
  });
  it('ignores missing or junk values', () => {
    assert.equal(newerD1Bookmark(a, null), a);
    assert.equal(newerD1Bookmark(a, 'DROP TABLE x'), a);
    assert.equal(newerD1Bookmark('junk', null), '');
  });
});

describe('sizedImageUrl', () => {
  const cdn = 'https://cdn.rebrickable.com/media/sets/10195-1/16026.jpg';
  const base = 'https://api.bricksvault.app';
  const want = `${base}/api/img?u=${encodeURIComponent(cdn)}&w=1024`;
  it('resizes raw and already-proxied photos on the given host', () => {
    assert.equal(sizedImageUrl(cdn, 1024, base), want);
    assert.equal(sizedImageUrl(`https://brickvault-api.zhydenko.workers.dev/api/img?u=${encodeURIComponent(cdn)}`, 1024, base), want);
    assert.equal(sizedImageUrl(`https://img.bricksvault.app/api/img?u=${encodeURIComponent(cdn)}&w=400`, 1024, base), want);
  });
  it('leaves other images alone', () => {
    const lego = 'https://www.lego.com/cdn/cs/set/assets/x.png';
    assert.equal(sizedImageUrl(lego, 1024, base), lego);
    assert.equal(sizedImageUrl('data:image/png;base64,AAAA', 1024, base), 'data:image/png;base64,AAAA');
    assert.equal(sizedImageUrl(null, 1024, base), null);
  });
});
