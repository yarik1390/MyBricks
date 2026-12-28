/**
 * Public provider registry + attribution renderer.
 *
 * Only PriceCharting is a confirmed data PARTNER. Everything else (BrickLink,
 * eBay, BrickEconomy, Brickset, Rebrickable, Amazon) is a
 * named source with no partner status. No logos are used anywhere.
 *
 * Rules encoded here (do not bypass):
 *  - A DIRECT product link may only ever be built from a VERIFIED numeric
 *    source_item_id (pricing_source_map status 'verified' | 'manual'):
 *    https://www.pricecharting.com/game/<numeric-id> — the site 301-redirects
 *    numeric ids to the canonical slug page. Never legacy:*, never a guessed
 *    slug.
 *  - Without a verified id, fall back to the clearly-labeled homepage link
 *    (pricecharting.com) — presented as the source homepage, never a product
 *    link.
 *  - Attribution is only rendered when PriceCharting actually contributes to
 *    the shown valuation, i.e. some valuation basis entry's sources[] contains
 *    a pricecharting* source. When it doesn't, this module renders nothing.
 */

import { t } from './i18n.js';

export const PROVIDERS = {
  pricecharting: {
    id: 'pricecharting',
    name: 'PriceCharting',
    homepage: 'https://www.pricecharting.com',
    isPartner: true,
    role: 'sold',
  },
  bricklink: {
    id: 'bricklink',
    name: 'BrickLink',
    homepage: 'https://www.bricklink.com',
    isPartner: false,
    role: 'sold',
  },
  ebay_market: {
    id: 'ebay_market',
    name: 'eBay',
    homepage: 'https://www.ebay.com',
    isPartner: false,
    role: 'sold',
  },
  brickeconomy: {
    id: 'brickeconomy',
    name: 'BrickEconomy',
    homepage: 'https://www.brickeconomy.com',
    isPartner: false,
    role: 'modeled',
  },
  brickset: {
    id: 'brickset',
    name: 'Brickset',
    homepage: 'https://brickset.com',
    isPartner: false,
    role: 'estimate',
  },
  // Licensed 2026-12-28 (credit + link required wherever its prices, or
  // estimates based on them, show). A named source, not a partner.
  brickowl: {
    id: 'brickowl',
    name: 'Brick Owl',
    homepage: 'https://www.brickowl.com',
    isPartner: false,
    role: 'modeled',
  },
  rebrickable: {
    id: 'rebrickable',
    name: 'Rebrickable',
    homepage: 'https://rebrickable.com',
    isPartner: false,
    role: 'estimate',
  },
};

const PRICECHARTING_SOURCE_PATTERN = /^pricecharting(?:_|$)/;

/** True when any valuation basis entry lists a pricecharting* source. */
export function pricechartingContributes(basis) {
  if (!Array.isArray(basis)) return false;
  return basis.some((entry) => {
    const sources = entry && Array.isArray(entry.sources) ? entry.sources : [];
    return sources.some((s) => PRICECHARTING_SOURCE_PATTERN.test(String(s)));
  });
}

/** A verified numeric PriceCharting item id: digits only, no legacy: prefix. */
export function isVerifiedPricechartingId(itemId) {
  if (typeof itemId !== 'string') return false;
  return /^\d+$/.test(itemId);
}

/**
 * Build the attribution for a set that PriceCharting contributes to.
 * `verifiedItemId` must come from the verified/manual pricing_source_map
 * lookup merged into the set detail payload (worker-side) — never guessed.
 */
export function pricechartingAttribution(verifiedItemId, { conditionBasis = 'new' } = {}) {
  const label = conditionBasis === 'used'
    ? t('market.pcAttributionUsed')
    : t('market.pcAttributionNew');
  if (isVerifiedPricechartingId(verifiedItemId)) {
    return {
      variant: 'product',
      url: `https://www.pricecharting.com/game/${verifiedItemId}`,
      label,
    };
  }
  // Clearly-labeled homepage fallback — never presented as a product link.
  return {
    variant: 'homepage',
    url: 'https://www.pricecharting.com',
    label: `${label}${t('market.pcAttributionHomepage')}`,
  };
}

function escapeHtmlAttr(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

/**
 * Attribution line for the set-detail page. Renders ONLY when PriceCharting
 * actually contributes to the condition basis being shown; renders '' otherwise.
 */
export function pricechartingAttributionHTML(set, { conditionBasis = 'new' } = {}) {
  if (!set) return '';
  const valuation = set.valuation || {};
  const state = conditionBasis === 'used' ? valuation.used : valuation.new;
  const basis = state?.basis ?? (conditionBasis === 'new' ? set.market_value_basis : undefined);
  if (!pricechartingContributes(basis)) return '';
  const attribution = pricechartingAttribution(
    set.pricecharting_item_id,
    { conditionBasis },
  );
  const href = escapeHtmlAttr(attribution.url);
  const label = escapeHtmlAttr(attribution.label);
  if (attribution.variant === 'product') {
    return `<span class="pc-attribution"><a href="${href}" target="_blank" rel="noopener noreferrer">${label} →</a></span>`;
  }
  return `<span class="pc-attribution pc-attribution-homepage"><a href="${href}" target="_blank" rel="noopener noreferrer">${label} →</a></span>`;
}

/**
 * Concise source credit for the portfolio hero / history contexts: 'PriceCharting'
 * when it contributes, '' otherwise (other sources are not partner-credited).
 */
export function pricechartingSourceLinkLabel(basis) {
  if (!pricechartingContributes(basis)) return '';
  return 'PriceCharting';
}

/**
 * Brick Owl credit for the set-detail page: renders only when the worker says
 * Brick Owl is in this set's valuation basis (`brickowl_contributes`). Links to
 * Brick Owl's catalogue search for the set number (no guessed product URL).
 */
export function brickowlAttributionHTML(set) {
  if (!set || set.brickowl_contributes !== true) return '';
  const setNum = String(set.set_num || '');
  const url = /^[0-9A-Za-z-]+$/.test(setNum)
    ? `https://www.brickowl.com/search/catalog?query=${encodeURIComponent(setNum)}`
    : PROVIDERS.brickowl.homepage;
  return `<span class="pc-attribution bo-attribution"><a href="${escapeHtmlAttr(url)}" target="_blank" rel="noopener noreferrer">${escapeHtmlAttr(t('market.boAttribution'))} →</a></span>`;
}
