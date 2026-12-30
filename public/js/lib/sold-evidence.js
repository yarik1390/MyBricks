// Sold-evidence card for the Pricing details sheet.
//
// Everything here is derived from the valuation basis the API already sends in
// set.valuation.new / set.valuation.used — no new backend state. It is kept
// deliberately dependency-light (only i18n + escapeHtml) so the node test suite
// can import it directly to lock down the derivation and the honest fallback.
//
// A basis entry counts as real sold evidence only when it is a `sold` signal
// with a verified identity and a numeric, positive price. New & sealed and
// used & complete states are combined; family-condition duplicates (e.g.
// PriceCharting plus a partner marketplace exposing the same underlying sales)
// are collapsed so sales are never double-counted as independent.

import { t, tPlural } from './i18n.js';
import { pricechartingContributes } from './partner-attribution.js';
import { escapeHtml } from './pure.js';

// A guide's annual turnover is capped internally for weighting. Even a
// mixed family has no defensible count of individual sales in this payload.
// Brick Owl's 6-month figure is a sale average with no count behind it, so it
// is presented the same way: as a guide, never as a number of sales.
export function usesAggregateGuide(item) {
  return item?.provider_family === 'pricecharting' || item?.provider_family === 'brickowl'
    || pricechartingContributes([item]);
}

export function evidenceLabel(state) {
  const basis = Array.isArray(state?.basis) ? state.basis : [];
  if (basis.some(usesAggregateGuide)) return t('market.guideBasis');
  return Number(state?.sample_count) > 0 ? tPlural('market.sales', Number(state.sample_count)) : '';
}

const SOLD_FAMILY_LABELS = {
  bricklink: 'BrickLink',
  ebay: 'eBay',
  ebay_market: 'eBay',
  pricecharting: 'PriceCharting',
  brickowl: 'Brick Owl',
};

function soldConditionLabel(condition) {
  return condition === 'used_complete'
    ? t('market.soldEvidenceUsedComplete')
    : t('market.soldEvidenceNewSealed');
}

/**
 * Derive the sold-evidence summary from a set's v3 valuation basis.
 * Returns { sampleCount, familyCount, families } where each family is
 * { providerFamily, conditions: [{condition, value, saleCount, fresh}] }.
 */
export function deriveSoldEvidence(set) {
  const newState = set?.valuation?.new;
  const usedState = set?.valuation?.used;
  // ValuationBasis rows do not carry condition themselves; condition belongs
  // to the parent valuation state. Tag it here so used sales can never be
  // presented as new & sealed evidence.
  const basisRows = [
    ...(Array.isArray(newState?.basis)
      ? newState.basis.map((item) => ({ item, condition: 'new_sealed' }))
      : []),
    ...(Array.isArray(usedState?.basis)
      ? usedState.basis.map((item) => ({ item, condition: 'used_complete' }))
      : []),
  ];
  const families = new Map(); // provider_family -> conditions: Map<condition, row>

  for (const row of basisRows) {
    const { item, condition } = row;
    const valid = item && item.signal_type === 'sold'
      && item.identity_verified === true
      && Number(item.value) > 0;
    if (!valid) continue;
    const family = String(item.provider_family || 'market');
    const guide = usesAggregateGuide(item);
    const count = guide ? 0 : Math.max(0, Number(item.sample_count) || 0);
    let conditions = families.get(family);
    if (!conditions) {
      conditions = new Map();
      families.set(family, conditions);
    }
    const existing = conditions.get(condition);
    if (existing) {
      // Same family & condition can be exposed through several APIs. Treat them
      // as one source: keep the row with the largest sample and never sum
      // sales that aren't independent. Any fresh signal makes the row fresh.
      existing.fresh = existing.fresh || item.fresh === true;
      if (count > existing.saleCount || (count === existing.saleCount && !guide)) {
        existing.guide = guide;
        existing.saleCount = count;
        existing.value = Number(item.value);
      }
    } else {
      conditions.set(condition, {
        condition, value: Number(item.value), saleCount: count, guide, fresh: item.fresh === true,
      });
    }
  }

  const familyRows = [...families.entries()].map(([providerFamily, conditions]) => ({
    providerFamily,
    conditions: [...conditions.values()],
  }));

  let sampleCount = 0;
  for (const family of familyRows) {
    for (const cond of family.conditions) sampleCount += cond.saleCount;
  }
  return { sampleCount, familyCount: familyRows.length, families: familyRows };
}

function hasWithheldSoldRows(set) {
  return ['new', 'used'].some((cond) => {
    const basis = set?.valuation?.[cond]?.basis;
    return Array.isArray(basis) && basis.some((item) => item?.signal_type === 'sold'
      && item.identity_verified === true && item.value == null);
  });
}

/**
 * Render the sold-evidence card. `fmtMoney` is injected so this module stays
 * free of the currency/rate state that lives in utils.js; the set-detail view
 * passes the app's real formatter, tests pass a plain one.
 */
export function soldEvidenceHTML(set, fmtMoney = (n) => (Number.isFinite(Number(n)) ? `$${Number(n).toFixed(2)}` : '—')) {
  const evidence = deriveSoldEvidence(set);
  if (evidence.familyCount === 0) {
    // Signed out, the API withholds each source's figures (partner terms), so
    // verified sold rows arrive without a price. That is "sign in to see", not
    // "no sales": the headline above is still built from them.
    const withheld = set?.values_withheld === true && hasWithheldSoldRows(set);
    return `
      <article class="pricing-condition-card">
        <h3 class="pricing-block-title">${t('market.soldEvidenceTitle')}</h3>
        <p class="sold-evidence-note" style="margin:0;line-height:1.5;">${escapeHtml(t(withheld ? 'market.soldEvidenceSignedOut' : 'market.soldEvidenceFallback'))}</p>
      </article>`;
  }
  const headline = !evidence.sampleCount ? escapeHtml(t('market.soldEvidenceTitle')) : escapeHtml(t('market.soldEvidenceHeadline', {
    sales: tPlural('market.soldEvidenceSales', evidence.sampleCount),
    markets: tPlural('market.soldEvidenceMarketplaces', evidence.familyCount),
  }));
  const rows = evidence.families.map((family) => {
    const label = escapeHtml(family.conditions.every(row => row.guide) ? 'PriceCharting' : (SOLD_FAMILY_LABELS[family.providerFamily] || 'Marketplace'));
    const condRows = family.conditions.map((cond) => `
      <div class="sold-evidence-row">
        <span>${escapeHtml(cond.fresh ? t('market.soldEvidenceFresh') : t('market.soldEvidenceOlder'))}</span>
        <span>${escapeHtml(soldConditionLabel(cond.condition))}</span>
        <strong>${fmtMoney(cond.value)}</strong>
        <span class="sold-evidence-note">${cond.guide ? escapeHtml(t('market.guideBasis')) : cond.saleCount ? escapeHtml(tPlural('market.soldEvidenceSales', cond.saleCount)) : '—'}</span>
      </div>`).join('');
    return `
      <section class="sold-evidence-family" aria-label="${label}">
        <h4 class="sold-evidence-fam-title">${label}</h4>
        ${condRows}
      </section>`;
  }).join('');
  return `
    <article class="pricing-condition-card sold-evidence-card">
      <h3 class="pricing-block-title"><span aria-hidden="true">✓</span>${headline}</h3>
      ${rows}
    </article>`;
}