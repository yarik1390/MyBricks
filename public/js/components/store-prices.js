// "Compare stores" on the set page: today's price at LEGO.com, Walmart and
// Target (cheapest in stock first), what each store check found, the eBay
// asking price and BrickLink sales we already hold, plus links to
// check the price anywhere else. A set nobody checked recently is checked on
// the spot for signed-in members. Data: GET /api/stores/:setnum and
// POST /api/stores/:setnum/check (worker/src/routes/stores.ts).
// Store prices are US prices in USD; fmtMoney shows them in the user's currency.
import { escapeHtml, fmtMoney, fmtMoneyIn, getExchangeRate } from '../utils.js';
import { api, isGuestMode } from '../api.js';
import { state } from '../state.js';
import { icon, pill } from '../ui/kit.js';
import { t, tPlural } from '../lib/i18n.js';
import { amazonOfferIsFresh } from '../lib/amazon-affiliate.js';
import { brickvaultPlatform } from '../lib/amazon-affiliate.js';
import { affiliateStoreUrl, localizeStoreUrl, localStoreOffers } from '../lib/pure.js';

// Store links follow the country chosen in Settings (LEGO.com fr-fr, ebay.fr, ...)
// and carry BricksVault's affiliate id where one is set up (/api/config
// `affiliate`, worker/src/lib/affiliate-links.ts). `renderTagged` records
// whether the card being drawn holds a tagged link, for the disclosure line.
let renderTagged = false;
function linkAttrs(url, sponsored = false) {
  // A link the server already tagged (bol.com) goes out as it is.
  if (sponsored) {
    renderTagged = true;
    return `href="${escapeHtml(url)}" target="_blank" rel="sponsored nofollow noopener"`;
  }
  const market = state.me?.retail_market || 'FR';
  const local = localizeStoreUrl(url, market);
  const { url: href, tagged } = affiliateStoreUrl(local, market, state.config?.affiliate, brickvaultPlatform());
  if (tagged) renderTagged = true;
  return `href="${escapeHtml(href)}" target="_blank" rel="${tagged ? 'sponsored nofollow noopener' : 'noopener'}"`;
}

// A local LEGO.com price (lego.com/fr-fr in euros) shows exactly as the store
// charges it when it is in the user's own currency (or no rate is loaded),
// else converted from its USD equivalent.
function offerPriceText(o) {
  const userCurrency = state.me?.currency || 'USD';
  if (o.local_price > 0 && (o.currency === userCurrency || !(o.price > 0))) {
    return fmtMoneyIn(o.local_price, o.currency);
  }
  return o.price > 0 ? fmtMoney(o.price) : '—';
}

function offerRowHTML(o, best, value) {
  // in_stock null = stock not read yet (LEGO.com list price): no note, not greyed.
  const out = o.in_stock === false;
  const below = value > 0 && o.in_stock && o.price > 0 ? Math.round((1 - o.price / value) * 100) : null;
  const note = out ? t('stores.outOfStock')
    : o.us_price ? t('stores.usConverted')
    : below != null && below >= 5 ? t('stores.belowValue', { pct: below })
    : below != null && below <= -5 ? t('stores.aboveValue', { pct: -below })
    : '';
  return `<li class="bv-stores__row${out ? ' is-out' : ''}">
    <a class="bv-stores__link" ${linkAttrs(o.url, o.sponsored === true)}>
      <span class="bv-stores__name">${escapeHtml(o.label)}${best ? ` ${pill(t('stores.best'), 'acc')}` : ''}</span>
      ${note ? `<span class="bv-stores__note">${escapeHtml(note)}</span>` : ''}
      <span class="bv-num bv-stores__price">${escapeHtml(offerPriceText(o))}</span>
      ${icon('ext', { size: 16 })}
    </a>
  </li>`;
}

// A marketplace figure we already hold: eBay's median asking price, or
// BrickLink's average recent new sale. Not a single listing, so no Best tag,
// and whole amounts like every other market value (store shelf prices keep cents).
function marketRowHTML(m) {
  const note = m.kind === 'sold'
    ? (m.count ? tPlural('stores.blSold', m.count) : t('stores.blSoldPlain'))
    : (m.count ? tPlural('stores.ebayAsk', m.count) : t('stores.ebayAskPlain'));
  return `<li class="bv-stores__row">
    <a class="bv-stores__link" ${linkAttrs(m.url)}>
      <span class="bv-stores__name">${escapeHtml(m.label)}</span>
      <span class="bv-stores__note">${escapeHtml(note)}</span>
      <span class="bv-num bv-stores__price">${escapeHtml(fmtMoney(m.price, { cents: 0 }))}</span>
      ${icon('ext', { size: 16 })}
    </a>
  </li>`;
}

// A store we checked (or are checking) that has no price to show.
function statusRowHTML(s, checking) {
  const note = t(checking ? 'stores.checking' : s.status === 'not_listed' ? 'stores.notListed' : 'stores.unchecked');
  return `<li class="bv-stores__row is-out"${checking ? ' aria-busy="true"' : ''}>
    <a class="bv-stores__link" ${linkAttrs(s.url)}>
      <span class="bv-stores__name">${escapeHtml(s.label)}</span>
      <span class="bv-stores__note">${escapeHtml(note)}</span>
      <span class="bv-stores__price">—</span>
      ${icon('ext', { size: 16 })}
    </a>
  </li>`;
}

// Amazon (Associates): a tagged search link, or the live Creators API price when
// one under 23 hours old is held. Off until the platform is approved
// (GET /api/sets/:set/amazon answers available: false).
function amazonRowHTML(a) {
  const price = a.mode === 'creators_api' && amazonOfferIsFresh(a) ? Number(a.price) : null;
  return `<li class="bv-stores__row">
    <a class="bv-stores__link" href="${escapeHtml(a.url)}" target="_blank" rel="sponsored nofollow noopener">
      <span class="bv-stores__name">Amazon</span>
      <span class="bv-stores__note">${escapeHtml(a.availability || '')}</span>
      <span class="bv-num bv-stores__price">${escapeHtml(fmtMoneyIn(price, a.currency || 'EUR'))}</span>
      ${icon('ext', { size: 16 })}
    </a>
  </li>`;
}

export function storePricesHTML(data, { checking = false, amazon = null } = {}) {
  renderTagged = false;
  // While the local LEGO.com page (lego.com/fr-fr ...) is being read, its row
  // says "Checking now…" instead of flashing the US price converted.
  const legoPending = checking && !!data?.lego_local_due && (data?.offers || []).some((o) => o.store === 'lego' && o.us_price);
  const offers = localStoreOffers((data?.offers || []).filter((o) => !(legoPending && o.store === 'lego')), (cur) => getExchangeRate(cur));
  const stores = [
    ...(legoPending ? data.offers.filter((o) => o.store === 'lego').map((o) => ({ store: 'lego', label: o.label, status: 'unchecked', url: o.url })) : []),
    ...(data?.stores || []),
  ];
  const priced = new Set(offers.map((o) => o.store));
  const statusRows = stores.filter((s) => !priced.has(s.store));
  const market = data?.market || [];
  const links = (data?.links || []).filter((l) => !stores.some((s) => s.store === l.store) && !market.some((m) => m.store === l.store));
  const az = amazon?.available && amazon.url ? amazon : null;
  const azPriced = !!az && az.mode === 'creators_api' && amazonOfferIsFresh(az);
  if (az && !azPriced) links.push({ store: 'amazon', label: 'Amazon', url: az.url, sponsored: true });
  if (!offers.length && !statusRows.length && !market.length && !links.length && !azPriced) return '';
  const value = Number(data.value) || 0;
  const bestIndex = offers.findIndex((o) => o.in_stock);
  const usd = (state.me?.currency || 'USD') === 'USD';
  const usStores = (data?.stores || []).length > 0;
  const html = `<section class="detail-card bv-stores" aria-labelledby="storesTitle">
    <div class="detail-card-title" id="storesTitle">Compare stores</div>
    ${offers.length || statusRows.length || market.length || azPriced
      ? `<ul class="bv-stores__list">${offers.map((o, i) => offerRowHTML(o, i === bestIndex, value)).join('')}${azPriced ? amazonRowHTML(az) : ''}${statusRows.map((s) => statusRowHTML(s, checking && s.status === 'unchecked')).join('')}${market.map(marketRowHTML).join('')}</ul>`
      : '<p class="bv-stores__empty">No store has a price for this set today.</p>'}
    ${links.length ? `<div class="bv-stores__more"><span class="bv-label">Check the price at</span>
      <div class="bv-stores__chips">${links.map((l) => `<a class="bv-chip" ${l.sponsored ? `href="${escapeHtml(l.url)}" target="_blank" rel="sponsored nofollow noopener"` : linkAttrs(l.url)}>${escapeHtml(l.label)}${icon('ext', { size: 14 })}</a>`).join('')}</div></div>` : ''}
    ${usStores
      ? `<p class="bv-stores__foot">${usd
        ? 'Walmart and Target are US stores. Prices are checked daily, before tax and shipping.'
        : 'Walmart and Target are US stores, so their dollar prices are converted to your currency. Checked daily, before tax, shipping and import costs.'}</p>`
      : ''}
    ${market.length
      ? `<p class="bv-stores__foot">${usd
        ? 'eBay and BrickLink figures come from US listings and sales of new sets. Check the listing for its own price and shipping.'
        : 'eBay and BrickLink figures come from US listings and sales of new sets, converted to your currency. Check the listing for its own price and shipping.'}</p>`
      : ''}
    ${az ? `<p class="bv-stores__foot">${escapeHtml(az.disclosure || 'As an Amazon Associate, Brickvault earns from qualifying purchases.')}${azPriced && az.price_disclaimer ? ` ${escapeHtml(az.price_disclaimer)}` : ''}</p>` : ''}
    @@AFFILIATE_NOTE@@
  </section>`;
  return html.replace('@@AFFILIATE_NOTE@@', renderTagged ? `<p class="bv-stores__foot">${escapeHtml(t('stores.affiliateNote'))}</p>` : '');
}

/** Fill `el` with the card; silent on failure (the set page must not depend on it). */
export async function mountStorePrices(el, setNum) {
  if (!el) return;
  try {
    const market = encodeURIComponent(state.me?.retail_market || 'FR');
    const [data, amazon] = await Promise.all([
      api(`/api/stores/${encodeURIComponent(setNum)}?market=${market}`),
      api(`/api/sets/${encodeURIComponent(setNum)}/amazon?market=${market}`, { retry: false }).catch(() => null),
    ]);
    if (!el.isConnected) return;
    const due = (data?.stores || []).some((s) => s.status === 'unchecked') || !!data?.lego_local_due;
    const canCheck = due && !isGuestMode();
    el.innerHTML = storePricesHTML(data, { checking: canCheck, amazon });
    if (!canCheck) return;
    // The check reads several store pages (up to ~45s); the default 15s
    // timeout dropped its answer and left "Not checked yet" on screen.
    const fresh = await api(`/api/stores/${encodeURIComponent(setNum)}/check?market=${market}`, { method: 'POST', retry: false, offlineQueue: false, timeoutMs: 60000 }).catch(() => null);
    if (!el.isConnected) return;
    el.innerHTML = storePricesHTML(fresh || data, { amazon });
  } catch { el.innerHTML = ''; }
}
