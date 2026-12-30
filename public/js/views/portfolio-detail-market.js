// Pure market/price HTML builders for the set-detail page — the price strip,
// PriceCharting comps, confidence/spread/depth panels, deal signal and part-out.
// Extracted from portfolio-detail.js; stateless (set-in, HTML-out), so they carry
// no module state. The main view imports the six the info tab renders.
import { I } from '../icons.js';
import { pricechartingAttributionHTML, brickowlAttributionHTML } from '../lib/partner-attribution.js';
import { amazonSlotHTML } from '../lib/amazon-affiliate.js';
import { ebaySoldSummary, displayValueOf, valuationConfidencePresentation } from '../lib/pure.js';
import { escapeHtml, fmtMoney, fmtPct, fmtDateUpdated, trendBadgeHTML } from '../utils.js';
import { t, tPlural, intlLocale } from '../lib/i18n.js';
import { deriveSoldEvidence, usesAggregateGuide, soldEvidenceHTML as soldEvidenceHTMLImpl } from '../lib/sold-evidence.js';
import { partOutDecisionHTML } from '../lib/part-out-decision.js';
export { deriveSoldEvidence };

function genericSourceLabel(s) {
  const id = String((s && s.id) || '');
  const cond = String((s && s.condition) || '');
  const name = String((s && s.name) || '');
  if (id === 'pricecharting') return 'PriceCharting';
  if (id === 'brickowl') return 'Brick Owl';
  if (id.includes('ask')) return 'eBay asking';
  if (id.includes('ebay_legacy')) return 'Legacy eBay avg';
  if (id.includes('sold') || id.includes('ebay')) return cond === 'used' ? 'eBay sold used' : 'eBay sold new';
  if (id.includes('bricklink') || id === 'market' || /bricklink/i.test(name)) return cond === 'used' ? 'BrickLink used' : 'BrickLink new';
  if (id.includes('brickeconomy') || /brickeconomy/i.test(name)) return 'Market guide';
  if (id.includes('value_model')) return 'BricksVault estimate';
  if (id.includes('formula')) return 'Formula fallback';
  if (id.includes('ai')) return 'AI estimate';
  if (id === 'retail') return 'MSRP';
  if (cond === 'used' || id.includes('used')) return 'Used market';
  return 'Market value';
}

export function priceStripHTML(set, entry) {
  const headline = (set.valuation?.read_enabled && Number(set.valuation?.new?.fair_value)) || displayValueOf(set);
  const delta = entry?.purchase_price ? (headline - entry.purchase_price) / entry.purchase_price : null;

  // Column 1: primary new-condition valuation source
  const isBE = set.valuation_method === "brickeconomy";
  const isBL = set.valuation_method === "market";
  const label1 = isBL ? "BrickLink"
    : isBE ? "Market guide"
    : set.valuation_method === "ai" ? "AI estimate"
    : (set.valuation_method === "ebay_rss" || set.valuation_method === "ebay_sold") ? "eBay sold"
    : set.valuation_method === "formula_bulk" ? "Formula"
    : "Market";
  const val1 = headline;

  // Column 2: cross-source BrickLink new (when BE is primary, show BL independently)
  //           or BrickLink used when BL is primary (most useful comparison)
  const showBlCross = isBE && set.bl_new_value;
  const label2 = showBlCross ? "BrickLink new" : "Used market";
  const val2 = showBlCross ? set.bl_new_value : set.used_value;

  const ebaySold = ebaySoldSummary(set);
  // Column 3: eBay sold new + used sold/used market comparison. When sold
  // comps are unavailable (gated Marketplace Insights), fall back to the
  // Browse API asking price so the column isn't dead.
  const askValue = Number(set.ebay_ask_value) > 0 ? Number(set.ebay_ask_value) : null;
  const showAsk = !ebaySold.newValue && askValue;
  const label3 = showAsk ? "eBay asking" : ebaySold.legacy ? "Legacy eBay avg" : "eBay sold new";
  const val3 = ebaySold.newValue || askValue;
  const soldSampleText = ebaySold.newSampleCount ? tPlural('market.comps', ebaySold.newSampleCount) : null;
  const val3sub = showAsk
    ? (Number(set.ebay_ask_qty) > 0 ? tPlural('market.listings', Number(set.ebay_ask_qty)) : null)
    : (ebaySold.usedValue
      ? `${soldSampleText ? `${soldSampleText} / ` : ""}${t('market.usedValue', { price: fmtMoney(ebaySold.usedValue) })}`
      : soldSampleText || (showBlCross && set.used_value ? t('market.usedValue', { price: fmtMoney(set.used_value) }) : null));

  const hasEbaySold = ebaySold.newValue || ebaySold.usedValue;
  // Plain-language basis for the active valuation mix.
  const sourceSuffix = set.valuation_method === "ai" ? "AI estimate"
    : set.valuation_method === "formula_bulk" ? "Estimated from set details"
    : hasEbaySold && !ebaySold.legacy ? "From recent sales + market guide"
    : ebaySold.legacy ? "Older eBay average"
    : showAsk ? "From current listings (not yet sold)"
    : isBL ? "BrickLink market guide"
    : "Market guide value";

  const updateDateStr = set.cached_at ? fmtDateUpdated(set.cached_at) : null;
  // Surface data staleness from the enrichment freshness field.
  const freshColor = set.freshness === 'expired' ? 'var(--down)' : set.freshness === 'stale' ? 'var(--bv-yellow)' : 'var(--ink-mute)';
  const freshNote = set.freshness === 'expired' ? ' · needs refresh' : set.freshness === 'stale' ? ' · over 2 months old' : '';
  const lastUpdatedText = (updateDateStr ? t('market.updated', { date: updateDateStr }) : "Updating soon") + freshNote;

  // Lot counts for BrickLink cells — show as confidence indicator
  const blNewQty = set.bl_new_qty;
  const blUsedQty = set.bl_used_qty;
  const lotLabel = (qty, label) => qty ? `${label} <span style="font-size:9px;opacity:.6;">(${tPlural('card.lots', qty)})</span>` : label;

  // Price ranges — show spread as volatility signal
  const blNewRange = (set.bl_new_min && set.bl_new_max)
    ? `${fmtMoney(set.bl_new_min)}–${fmtMoney(set.bl_new_max)}`
    : null;
  const blUsedRange = (set.bl_used_min && set.bl_used_max)
    ? `${fmtMoney(set.bl_used_min)}–${fmtMoney(set.bl_used_max)}`
    : null;
  const col2Range = showBlCross ? blNewRange : blUsedRange;

  return `
    <div class="price-strip">
      <div class="ps-cell${entry ? " high" : ""}">
        <div class="ps-lbl">${label1} (new)</div>
        <div class="ps-val">${val1 ? fmtMoney(val1) : "—"}${set.trend ? trendBadgeHTML(set.trend) : ""}</div>
        ${delta != null ? `<div class="delta ${delta >= 0 ? "up" : "down"}"><span class="arrow">${delta >= 0 ? "▲" : "▼"}</span>${fmtPct(Math.abs(delta))}</div>` : ""}
      </div>
      <div class="ps-cell">
        <div class="ps-lbl">${showBlCross ? lotLabel(blNewQty, label2) : lotLabel(blUsedQty, label2)}</div>
        <div class="ps-val${!val2 ? " muted" : ""}">${val2 ? fmtMoney(val2) : "—"}</div>
        ${col2Range ? `<div class="ps-sub muted" style="font-size:9px;">${col2Range}</div>` : ""}
      </div>
      <div class="ps-cell">
        <div class="ps-lbl">${label3}</div>
        <div class="ps-val${!val3 ? " muted" : ""}">${val3 ? fmtMoney(val3) : "—"}</div>
        ${val3sub ? `<div class="ps-sub muted">${val3sub}</div>` : ""}
      </div>
    </div>
    <div class="ps-footnote" style="display:flex;align-items:center;justify-content:space-between;width:100%;">
      <span>${sourceSuffix}</span>
      <span style="font-family:var(--mono);font-size:10px;color:${freshColor};">${lastUpdatedText}</span>
    </div>`;
}

function localMoney(value, currency = 'USD') {
  if (!(Number(value) > 0)) return 'Not available';
  try { return new Intl.NumberFormat(undefined, { style: 'currency', currency }).format(Number(value)); }
  catch { return `${currency} ${Number(value).toFixed(2)}`; }
}

function confidenceLabel(value) {
  return ({ high: 'High confidence', medium: 'Medium confidence', low: 'Low confidence', estimated: 'Estimated' })[value] || 'Pending';
}

function sourceTypeLabel(value) {
  return ({ sold: 'Verified sold data', modeled: 'Market guides (not live sales)', asking: 'Active asking data', estimate: 'Estimated only' })[value] || 'Market signal';
}

// Pricing flags arrive as enum keys (source_conflict). Rendering
// String(flag).replaceAll('_',' ') produced "source conflict" out of thin air —
// text that exists nowhere in the source, so the exact-match dictionary could
// never see it and it stayed English while the card around it translated.
// These labels are real strings, which makes them harvestable like any other.
const FLAG_LABELS = {
  source_conflict: 'Source conflict',
  history_anomaly: 'History anomaly',
  insufficient_sample: 'Insufficient sample',
  legacy_estimate: 'Legacy estimate',
  legacy_signal: 'Legacy signal',
  stale_data: 'Stale data',
  stale_source: 'Stale data',
  expired_source: 'Stale data',
  wide_range: 'Wide range',
  used_estimate: 'Estimated from the sealed price',
};
const flagLabel = (flag) => FLAG_LABELS[flag] || String(flag).replaceAll('_', ' ');

function conditionStateHTML(state, label) {
  if (!state) return '';
  const basis = Array.isArray(state.basis) ? state.basis : [];
  const guide = basis.some(usesAggregateGuide);
  const primaryType = basis.find((item) => item.signal_type === 'sold')?.signal_type || basis[0]?.signal_type || 'estimate';
  const flags = Array.isArray(state.flags) ? state.flags : [];
  const range = Number(state.low) > 0 && Number(state.high) > 0
    ? `${fmtMoney(state.low)} - ${fmtMoney(state.high)}`
    : 'Range pending';
  return `
    <article class="pricing-condition-card">
      <div class="pricing-condition-head">
        <span>${escapeHtml(label)}</span>
        <span class="pricing-confidence pricing-confidence--${escapeHtml(state.confidence || 'estimated')}">${escapeHtml(confidenceLabel(state.confidence))}</span>
      </div>
      <div class="pricing-condition-values">
        <strong class="pricing-condition-value">${Number(state.fair_value) > 0 ? fmtMoney(state.fair_value) : 'Not enough verified data'}</strong>
        <dl class="pricing-condition-range">
          <div><dt>Typical range</dt><dd>${escapeHtml(range)}</dd></div>
        </dl>
      </div>
      <dl class="pricing-condition-metrics">
        <div><dt>Basis</dt><dd>${escapeHtml(guide ? t('market.guideBasis') : sourceTypeLabel(primaryType))}</dd></div>
        <div><dt>Sales</dt><dd>${guide ? '—' : Number(state.sample_count || 0).toLocaleString()}</dd></div>
        <div><dt>Independent families</dt><dd>${Number(state.independent_family_count || 0)}</dd></div>
        <div><dt>As of</dt><dd>${(state.evidence_at || state.as_of) ? escapeHtml(fmtDateUpdated(state.evidence_at || state.as_of)) : 'Pending'}</dd></div>
      </dl>
      ${flags.length ? `<div class="pricing-warning-row"><span class="u-sr-only">Data note:</span>${[...new Set(flags.map(flagLabel))].map((label) => `<span>${escapeHtml(label)}</span>`).join('')}</div>` : ''}
    </article>`;
}

function announcedRetailPrice(set) {
  return Number(set.upcoming_price) || Number(set.retail_price) || 0;
}

// Sold-evidence card — pure derivation + HTML builder live in lib/sold-evidence.js
// so the node tests can import them without pulling in the app's state/currency
// graph. Re-exported here wired to the app's real money formatter.
export function soldEvidenceHTML(set) {
  // reuse the local money formatter from this module's established imports
  return soldEvidenceHTMLImpl(set, fmtMoney);
}

// Derive the five valuation numbers (with legacy fallbacks) once, so the
// compact "More prices" card and the full expander grid stay consistent.
function deriveV3States(set) {
  const valuation = set.valuation || {};
  const legacyValue = Number(set.market_value) || Number(set.blended_value) || Number(set.current_value) || 0;
  const newState = valuation.new || (legacyValue > 0 ? {
    fair_value: legacyValue, low: null, high: null, confidence: 'estimated',
    sample_count: 0, independent_family_count: 0, basis: [], flags: ['legacy_estimate'],
    as_of: set.cached_at || null,
  } : null);
  const legacyUsed = Number(set.used_value) || 0;
  const usedState = valuation.used || (legacyUsed > 0 ? {
    fair_value: legacyUsed, low: null, high: null, confidence: 'low',
    sample_count: Number(set.bl_used_qty || 0), independent_family_count: 1, basis: [], flags: ['legacy_signal'],
    as_of: set.bl_cached_at || set.cached_at || null,
  } : null);
  const acquisition = valuation.acquisition || {};
  const partOut = valuation.part_out || {};
  const forecast = valuation.forecast || {};
  return {
    valuation, newState, usedState, acquisition, partOut, forecast,
    fairValue: Number(newState?.fair_value) || legacyValue,
    liquidation: Number(newState?.liquidation_value) || 0,
    delivered: Number(acquisition.delivered_price) || 0,
    usedValue: Number(usedState?.fair_value) || 0,
    partOutValue: Number(partOut.value) > 0 && Number(partOut.coverage) >= 0.6 ? Number(partOut.value) : 0,
    forecastReady: forecast.status === 'ready' || forecast.status === 'external',
  };
}

// Compact "More prices" card shown on the Info tab. The headline New & sealed
// value already lives in the top summary card, so this only lists the OTHER
// numbers — and only the ones that actually exist. Everything empty collapses
// into a single honest footnote instead of four jargon cards. The full
// evidence grid moves into the "Pricing details" expander (see below).
export function investmentPricingHTML(set) {
  // An unreleased set has no honest resale scenarios yet. The headline already
  // shows its announced retail price; don't follow it with modeled market rows.
  if (set.coming_soon) return '';
  const d = deriveV3States(set);
  const rows = [];
  if (d.usedValue > 0) {
    rows.push(['Used &amp; complete', fmtMoney(d.usedValue), d.usedState?.confidence === 'estimated' ? 'Estimated from the sealed price' : 'what a used, complete copy resells for']);
  }
  if (d.liquidation > 0) {
    const pct = d.fairValue > 0 ? ` · ${t('market.pctOfValue', { pct: Math.round((d.liquidation / d.fairValue) * 100) })}` : '';
    rows.push([t('market.sellNowLabel'), `${fmtMoney(d.liquidation)}`, `${t('market.fastSaleAfterFees')}${pct}`]);
  }
  if (d.delivered > 0) {
    const merchant = d.acquisition.merchant ? escapeHtml(d.acquisition.merchant) : 'retail';
    rows.push(['Buy now', escapeHtml(localMoney(d.delivered, d.acquisition.currency || 'USD')), `today at ${merchant}`]);
  }
  if (d.partOutValue > 0) {
    const cov = Number(d.partOut.coverage) > 0 ? ` · ${Math.round(Number(d.partOut.coverage) * 100)}% coverage` : '';
    rows.push(['Part out', fmtMoney(d.partOutValue), `parts &amp; minifigs sold separately${cov}`]);
  }
  if (d.forecastReady && Number(d.forecast.base) > 0) {
    rows.push(['2-year forecast', fmtMoney(d.forecast.base), `range ${fmtMoney(d.forecast.bear)}–${fmtMoney(d.forecast.bull)}`]);
  }

  // Which of the four scenario numbers are still missing → one honest line.
  const missing = [];
  if (!(d.liquidation > 0)) missing.push('sell-now');
  if (!(d.partOutValue > 0)) missing.push('part-out');
  if (!(d.forecastReady && Number(d.forecast.base) > 0)) missing.push('forecast');
  const missingLine = missing.length
    ? `<div class="more-price-note">${missing.length === 1 ? t('market.estimateUnlocks', { list: missing[0] }) : t('market.estimatesUnlock', { list: missing.join(', ').replace(/, ([^,]*)$/, ` ${t('common.and')} $1`) })}</div>`
    : '';

  const rowsHTML = rows.map(([label, value, sub]) => `
    <div class="more-price-row">
      <div class="more-price-label">${label}<span class="more-price-sub">${sub}</span></div>
      <div class="more-price-value">${value}</div>
    </div>`).join('');

  return `
    <div class="detail-card">
      <div class="detail-card-title" style="justify-content:space-between;">
        <span>More prices</span>
        <span class="pricing-model-badge">${escapeHtml(d.valuation.model_version || 'legacy')}</span>
      </div>
      ${rowsHTML || ''}
      ${d.delivered > 0 ? amazonSlotHTML(set.set_num) : ''}
      ${missingLine}
      <div class="more-price-hint">Open <em>Pricing details</em> below for the full evidence and sources.</div>
    </div>`;
}

// The original "Five numbers, five different jobs" grid — full evidence, now
// tucked inside the Pricing details expander for anyone who wants the depth.
export function investmentPricingDetailHTML(set) {
  if (set.coming_soon) {
    const retail = announcedRetailPrice(set);
    const releaseDate = set.launch_date ? new Date(set.launch_date) : null;
    const release = releaseDate && !Number.isNaN(releaseDate.getTime())
      ? releaseDate.toLocaleDateString(intlLocale(), { month: 'short', day: 'numeric', year: 'numeric' })
      : '';
    return `
      <section class="investment-pricing investment-pricing--upcoming" aria-labelledby="investmentPricingTitle">
        <div class="investment-pricing-head">
          <div>
            <span class="u-mono-label">Before release</span>
            <h2 id="investmentPricingTitle">Retail price, not resale value</h2>
          </div>
          <span class="pricing-model-badge">Coming soon</span>
        </div>
        <div class="pricing-block">
          <div class="pricing-block-title"><span>1</span><div><h3>Announced retail price</h3><p>The expected price at launch. This is not a secondary-market valuation.</p></div></div>
          <article class="pricing-condition-card pricing-upcoming-card">
            <div class="pricing-condition-head">
              <span>New from retail</span>
              <span class="pricing-confidence pricing-confidence--estimated">Pre-release</span>
            </div>
            <strong class="pricing-condition-value">${retail > 0 ? fmtMoney(retail) : 'Price not announced'}</strong>
            <span class="pricing-condition-range">${release ? `Expected ${escapeHtml(release)}` : 'Release date pending'}</span>
          </article>
          <p class="more-price-note">Resale pricing, used value, sell-now estimates, and forecasts begin only after verified market evidence arrives.</p>
        </div>
      </section>`;
  }
  const d = deriveV3States(set);
  const { newState, usedState, acquisition, partOut, forecast, fairValue, liquidation, delivered, usedValue, partOutValue, forecastReady } = d;
  if (!newState && !usedState) return '';
  return `
    <section class="investment-pricing" aria-labelledby="investmentPricingTitle">
      <div class="investment-pricing-head">
        <div>
          <span class="u-mono-label">Full breakdown</span>
          <h2 id="investmentPricingTitle">Compare the ways this set is valued</h2>
          <p>Resale, quick-sale, part-out, and forecast values use different evidence.</p>
        </div>
        <span class="pricing-model-badge">${escapeHtml(d.valuation.model_version || 'legacy')}</span>
      </div>

      <section class="pricing-glance" aria-label="Pricing summary">
        ${fairValue > 0 ? `<article class="pricing-glance-item"><span>New market</span><strong class="pricing-glance-value">${fmtMoney(fairValue)}</strong><small>${newState?.confidence === 'estimated' ? 'Our estimate, no recent sales' : 'Typical sealed resale value'}</small></article>` : ''}
        ${usedValue > 0 ? `<article class="pricing-glance-item"><span>Used</span><strong class="pricing-glance-value">${fmtMoney(usedValue)}</strong><small>${usedState?.confidence === 'estimated' ? 'Our estimate, no recent sales' : 'Complete used-set resale value'}</small></article>` : ''}
        ${liquidation > 0 ? `<article class="pricing-glance-item"><span>Sell now</span><strong class="pricing-glance-value">${fmtMoney(liquidation)}</strong><small>Faster sale after fees</small></article>` : ''}
        ${partOutValue > 0 ? `<article class="pricing-glance-item"><span>Part out</span><strong class="pricing-glance-value">${fmtMoney(partOutValue)}</strong><small>Parts and minifigs sold separately</small></article>` : ''}
      </section>

      <div class="pricing-block">
        <div class="pricing-block-title"><span>1</span><div><h3>Market value</h3><p>Expected resale value, separated by condition.</p></div></div>
        <div class="pricing-condition-grid">
          <div>${conditionStateHTML(newState, 'New and sealed')}${fairValue > 0 ? pricechartingAttributionHTML(set) + brickowlAttributionHTML(set) : ''}</div>
          <div>${conditionStateHTML(usedState, 'Used and complete')}${usedValue > 0 ? pricechartingAttributionHTML(set, { conditionBasis: 'used' }) : ''}</div>
        </div>
      </div>

      <div class="pricing-decision-grid">
        <article class="pricing-block pricing-decision-card">
          <div class="pricing-block-title"><span>2</span><div><h3>Sell now</h3><p>Fast-sale estimate after fees and a liquidity haircut.</p></div></div>
          <strong class="pricing-block-value">${liquidation > 0 ? fmtMoney(liquidation) : 'Not enough sold data yet'}</strong>
          ${liquidation > 0 && fairValue > 0 ? `<small>${t('market.pctOfFairValue', { pct: Math.round((liquidation / fairValue) * 100) })}</small>` : ''}
        </article>
        <article class="pricing-block pricing-decision-card">
          <div class="pricing-block-title"><span>3</span><div><h3>Buy now</h3><p>Current retail acquisition price, never part of resale value.</p></div></div>
          <strong class="pricing-block-value">${delivered > 0 ? escapeHtml(localMoney(delivered, acquisition.currency || 'USD')) : 'No current retail offer'}</strong>
          ${acquisition.merchant ? `<small>${escapeHtml(acquisition.merchant)}${acquisition.checked_at ? ` · ${escapeHtml(fmtDateUpdated(acquisition.checked_at))}` : ''}</small>` : ''}
        </article>
        <article class="pricing-block pricing-decision-card">
          <div class="pricing-block-title"><span>4</span><div><h3>Part out</h3><p>Value of parts and minifigures sold separately.</p></div></div>
          <strong class="pricing-block-value">${Number(partOut.value) > 0 ? fmtMoney(partOut.value) : 'Not enough parts data yet'}</strong>
          ${Number(partOut.coverage) > 0 ? `<small>${t('market.partsCoverage', { pct: Math.round(Number(partOut.coverage) * 100) })}</small>` : ''}
        </article>
        <article class="pricing-block pricing-decision-card">
          <div class="pricing-block-title"><span>5</span><div><h3>Forecast</h3><p>Scenario range based on the current fair value.</p></div></div>
          <strong class="pricing-block-value">${forecastReady && Number(forecast.base) > 0 ? fmtMoney(forecast.base) : 'Not enough history yet'}</strong>
          <small>${forecastReady && Number(forecast.bear) > 0 && Number(forecast.bull) > 0 ? `${fmtMoney(forecast.bear)} - ${fmtMoney(forecast.bull)} in 2 years` : escapeHtml(forecast.methodology || 'Unlocks after 180 days and 12 recorded values.')}</small>
        </article>
      </div>
    </section>`;
}

export function marketConfidenceHTML(set, condition = 'new') {
  const fallbackSources = () => {
    const primaryName = set.valuation_method === 'brickeconomy' ? 'Market guide'
      : set.valuation_method === 'market' ? 'BrickLink'
      : (set.valuation_method === 'ebay_rss' || set.valuation_method === 'ebay_sold') ? 'eBay sold'
      : set.valuation_method === 'ai' ? 'AI estimate'
      : 'Formula estimate';
    const out = [];
    if (set.current_value) out.push({ id: set.primary_value_source || set.valuation_method || 'primary', name: primaryName, value: set.current_value, condition: 'new' });
    if (set.bl_new_value) out.push({ id: 'bricklink_new', name: 'BrickLink', value: set.bl_new_value, condition: 'new', sample_count: set.bl_new_qty });
    if (set.used_value) out.push({ id: 'used', name: 'Used market', value: set.used_value, condition: 'used', sample_count: set.bl_used_qty });
    const ebay = ebaySoldSummary(set);
    if (ebay.newValue) out.push({ id: ebay.legacy ? 'ebay_legacy' : 'ebay_sold_new', name: ebay.legacy ? 'Legacy eBay' : 'eBay sold new', value: ebay.newValue, condition: 'new', sample_count: ebay.newSampleCount });
    if (ebay.usedValue) out.push({ id: 'ebay_sold_used', name: 'eBay sold used', value: ebay.usedValue, condition: 'used', sample_count: ebay.usedSampleCount });
    return out;
  };
  const v3State = set.valuation?.read_enabled ? set.valuation[condition] : null;
  const sources = Array.isArray(v3State?.basis) && v3State.basis.length
    ? v3State.basis.map((basis) => ({
        id: basis.provider_family === 'brickowl' ? 'brickowl' : usesAggregateGuide(basis) ? 'pricecharting' : basis.provider_family,
        name: basis.provider_family,
        value: basis.value,
        condition,
        sample_count: usesAggregateGuide(basis) ? null : basis.sample_count,
        note: usesAggregateGuide(basis) ? t('market.guideBasis') : sourceTypeLabel(basis.signal_type),
      }))
    : Array.isArray(set.market_sources) && set.market_sources.length
      ? set.market_sources.filter(s => s.id !== 'retail')
      : fallbackSources();
  const confidence = String(v3State?.confidence || set.market_value_confidence || set.confidence || (set.valuation_method === 'formula_bulk' ? 'estimated' : 'medium')).toLowerCase();
  const freshness = set.freshness || 'fresh';
  const primary = sources.find(s => s.id === set.primary_value_source) || sources[0] || null;
  const color = confidence === 'high' ? 'var(--up)' : confidence === 'medium' ? 'var(--accent)' : confidence === 'low' ? 'var(--bv-yellow)' : 'var(--bv-red)';
  // Generic, provider-anonymous explanation derived from confidence (we never
  // surface the backend's named valuation_explanation to users).
  // valuation_method only describes a price the pricing engine did not set.
  const priced = Number(v3State?.fair_value) > 0;
  const explanation = priced && confidence === 'estimated'
      ? valuationConfidencePresentation(set, condition).detail
    : !priced && set.valuation_method === 'ai'
      ? 'Estimated by AI because fresh market data was unavailable.'
    : !priced && set.valuation_method === 'formula_bulk'
      ? 'Estimated from set attributes until a market refresh completes.'
    : confidence === 'high' ? 'Several recent sources agree on this price.'
    : confidence === 'medium' ? 'Based on recent market data, with a little disagreement.'
    : confidence === 'low' ? 'Limited recent data — treat this as a rough guide.'
    : 'Based on the latest available market data.';
  // Plain-language freshness + source-role wording (no "primary/fallback/stale").
  const freshLabel = { fresh: 'Up to date', stale: 'A bit old', expired: 'Needs refresh' }[freshness] || freshness;
  const relColor = (r) => r === 'primary' ? 'var(--up)' : r === 'fallback' ? 'var(--bv-yellow)' : 'var(--ink-mute)';
  const relLabel = (r) => r === 'primary' ? 'Main' : r === 'fallback' ? 'Backup' : r;
  const sampleLabel = (s) => {
    const count = Number(s.sample_count || 0);
    if (!count) return '';
    const id = String(s.id || '');
    if (id.includes('ask')) return tPlural('market.slashListings', count);
    if (id.includes('sold') || id.includes('ebay')) return tPlural('market.slashComps', count);
    if (id.includes('bricklink')) return ` / ${tPlural('card.lots', count)}`;
    return tPlural('market.slashSamples', count);
  };
  const sourceRows = sources.slice(0, 6).map(s => {
    const rel = s.reliability
      ? `<span style="font-size:8px;letter-spacing:.04em;text-transform:uppercase;border:1px solid ${relColor(s.reliability)};color:${relColor(s.reliability)};border-radius:6px;padding:0 5px;margin-left:6px;white-space:nowrap;">${escapeHtml(relLabel(s.reliability))}</span>`
      : '';
    const upd = s.last_updated ? fmtDateUpdated(s.last_updated) : '';
    const sub = (s.note || upd)
      ? `<div style="display:flex;justify-content:space-between;gap:8px;margin-top:2px;font-size:9px;color:var(--ink-mute);line-height:1.3;">${s.note ? `<span style="min-width:0;">${escapeHtml(s.note)}</span>` : '<span></span>'}${upd ? `<span style="white-space:nowrap;">updated ${escapeHtml(upd)}</span>` : ''}</div>`
      : '';
    return `
    <div style="border-top:1px solid var(--line-soft);padding-top:7px;margin-top:7px;">
      <div style="display:flex;justify-content:space-between;gap:10px;">
        <span style="min-width:0;color:var(--ink-soft);">${escapeHtml(genericSourceLabel(s))}${rel}</span>
        <span style="font-family:var(--mono);font-weight:700;color:var(--ink);white-space:nowrap;">${s.value ? fmtMoney(s.value) : set.values_withheld ? 'sign in to see' : 'pending'}${sampleLabel(s)}</span>
      </div>
      ${sub}
    </div>`;
  }).join('');
  return `
    <div class="detail-card">
      <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:12px;margin-bottom:8px;">
        <div>
          <div class="detail-card-title" style="margin-bottom:4px;">How we priced this</div>
          <div style="font-size:13px;color:var(--ink-soft);line-height:1.45;">${escapeHtml(explanation)}</div>
        </div>
        <div style="font-family:var(--mono);font-size:10px;text-transform:uppercase;color:${color};font-weight:800;white-space:nowrap;">${escapeHtml(freshLabel)}</div>
      </div>
      <div style="display:flex;justify-content:space-between;gap:10px;font-size:12px;">
        <span style="color:var(--ink-mute);">Primary signal</span>
        <strong style="color:var(--ink);text-align:right;">${primary ? escapeHtml(genericSourceLabel(primary)) : 'Pending refresh'}</strong>
      </div>
      ${sourceRows}
    </div>
  `;
}

// Shows a sell/buy signal when recent resale and the primary market value diverge >10%.
export function marketSpreadHTML(set) {
  const ebay = ebaySoldSummary(set);
  const ebayValue = ebay.newValue;
  if (!ebayValue || !set.current_value) return '';
  const spread = (ebayValue - set.current_value) / set.current_value;
  if (Math.abs(spread) < 0.10) return '';
  const hot = spread > 0;
  return `<div class="market-signal ${hot ? "signal-hot" : "signal-cold"}">
    <span>${t(hot ? 'market.sellingAbove' : 'market.sellingBelow', { pct: fmtPct(Math.abs(spread)) })}</span>
    <span class="signal-hint">${t(hot ? 'market.goodTimeToSell' : 'market.goodTimeToBuy')}</span>
  </div>`;
}

// Supply side: how many active eBay listings compete and what they ask,
// compared against sold comps. Scarcity + a healthy sold price = sell signal.
export function marketDepthHTML(set) {
  const askValue = Number(set.ebay_ask_value);
  const askQty = Number(set.ebay_ask_qty);
  if (!Number.isFinite(askValue) || askValue <= 0 || !Number.isFinite(askQty) || askQty <= 0) return '';
  const sold = ebaySoldSummary(set).newValue;
  let hint = '';
  if (sold) {
    const askVsSold = (askValue - sold) / sold;
    if (askQty <= 5) hint = tPlural('market.onlyForSale', askQty);
    else if (askVsSold > 0.20) hint = t('market.askingHighHint');
    else if (askVsSold < 0) hint = t('market.askingLowHint');
  }
  return `<div class="market-depth">
    <span class="u-row u-gap-1">${I.box({w:13,h:13})} ${sold
      ? tPlural('market.askingSummaryWithSold', askQty, { asking: fmtMoney(askValue), sold: fmtMoney(sold) })
      : tPlural('market.askingSummary', askQty, { asking: fmtMoney(askValue) })}</span>
    ${hint ? `<span class="signal-hint">${escapeHtml(hint)}</span>` : ''}
  </div>`;
}

// Buy / fair / above-value verdict (E3a) — compares the authoritative market
// value against the cheapest price you could pay now. The reason text is
// produced server-side and is already source-anonymized (retail vs resale, no
// provider names); we only choose the badge styling here.
export function dealSignalHTML(set) {
// Rebuilds the Worker's deal_reason sentence from the structured fields that
// travel alongside it (computeDeal in worker/src/lib/market-sources.ts). Returns
// null when an input is missing so the caller falls back to the raw English.
function dealReason(signal, channel, pct, strong) {
  const retail = channel === 'retail';
  if (signal === 'buy') {
    if (!Number.isFinite(pct)) return null;
    const abs = Math.abs(pct);
    const base = retail ? t('deal.buyRetail', { pct: abs }) : t('deal.buyResale', { pct: abs });
    return strong ? `${base} ${t('deal.retiring')}` : base;
  }
  if (signal === 'premium') return retail ? t('deal.premiumRetail') : t('deal.premiumResale');
  if (signal === 'fair') return t('deal.fair');
  return null;
}

  const confidence = String(set.valuation?.new?.confidence || set.market_value_confidence || '').toLowerCase();
  if (!confidence || confidence === 'low' || confidence === 'estimated') return '';
  const sig = set.deal_signal;
  if (sig !== 'buy' && sig !== 'fair' && sig !== 'premium') return '';
  const strong = !!set.deal_strong;
  const pct = Number(set.deal_discount_pct);
  // The Worker sends deal_reason as English prose with the percentage already
  // baked in, so no dictionary key can ever match it. Every input it was built
  // from travels alongside it, so rebuild the sentence here instead; fall back
  // to the Worker's text only when a field is missing.
  const reason = dealReason(sig, set.deal_available_channel, pct, strong) || set.deal_reason || '';
  const cfg = {
    buy: { label: strong ? t('deal.labelStrongBuy') : t('deal.labelBuy'), color: 'var(--up)', bg: 'rgba(34,197,94,.10)' },
    fair: { label: t('deal.labelFair'), color: 'var(--ink-soft)', bg: 'var(--surface-2)' },
    premium: { label: t('deal.labelPremium'), color: 'var(--down)', bg: 'rgba(239,68,68,.10)' },
  }[sig];
  const showPct = sig !== 'fair' && Number.isFinite(pct) && Math.abs(pct) >= 1;
  // Live buy destination: when the cheapest channel is an in-stock retail
  // offer (a store offer or LEGO.com stock), name where to buy it (naming a buy
  // destination is allowed even though valuation sources stay anonymized).
  const merchant = set.deal_available_merchant;
  const buyPrice = Number(set.deal_available_price);
  const buyLine = merchant && Number.isFinite(buyPrice) && buyPrice > 0
    ? `<div style="margin-top:6px;font-size:12px;color:${cfg.color};font-weight:700;">In stock — ${fmtMoney(buyPrice)} at ${escapeHtml(String(merchant))}</div>`
    : '';
  return `
    <div class="detail-card" style="border:1px solid ${cfg.color};background:${cfg.bg};">
      <div style="display:flex;justify-content:space-between;align-items:center;gap:12px;">
        <div style="min-width:0;">
          <div class="detail-card-title" style="margin-bottom:3px;">Deal check</div>
          <div style="font-size:13px;color:var(--ink-soft);line-height:1.45;">${escapeHtml(reason)}</div>
          ${buyLine}
        </div>
        <span style="flex-shrink:0;font-family:var(--mono);font-size:11px;font-weight:800;text-transform:uppercase;color:${cfg.color};border:1px solid ${cfg.color};border-radius:8px;padding:4px 10px;white-space:nowrap;">${showPct ? t('deal.labelPct', { label: cfg.label, pct: Math.abs(Math.round(pct)) }) : cfg.label}</span>
      </div>
    </div>`;
}

// Liquidity badge (PriceCharting yearly units sold) — how fast the set turns
// over on the market. A small, source-anonymized pill.
// Sum-of-parts (part-out) value (E1) — the floor value if the set were sold as
// individual parts. Only present when piece-price coverage is high (gated
// server-side in enrichSetRecord), so a shown figure is trustworthy.
export function partOutHTML(set) {
  const po = Number(set.valuation?.part_out?.value || set.part_out_value);
  if (!Number.isFinite(po) || po <= 0) return '';
  const decisionHTML = partOutDecisionHTML(set, fmtMoney);
  if (decisionHTML) return decisionHTML;
  const mv = Number(set.market_value) || Number(set.current_value) || 0;
  let note = 'Estimated value if sold as individual parts.';
  if (mv > 0) {
    const ratio = po / mv;
    if (ratio >= 1.15) note = `Parting out could yield roughly ${fmtPct(ratio - 1)} more than the sealed value.`;
    else if (ratio <= 0.85) note = 'The sealed set is worth more than its individual parts.';
    else note = 'Roughly in line with the sealed value.';
  }
  return `
    <div class="detail-card">
      <div class="detail-card-title" style="margin-bottom:3px;">Part-out value</div>
      <div style="font-size:22px;font-weight:800;line-height:1.05;">${fmtMoney(po)}</div>
      <div style="margin-top:6px;font-size:12px;color:var(--ink-mute);line-height:1.45;">${escapeHtml(note)}</div>
    </div>`;
}
