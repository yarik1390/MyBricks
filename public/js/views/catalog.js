import { discoverNavigation } from '../components/collector-shell.js';
import { $, $$, haptic, escapeHtml, setHue, bvIDB, SEARCH_DEBOUNCE_MS, mount, toast, thumbImg, snackbar, capturedMoneyContext, CURRENCY_SYMBOLS, fmtMoney } from '../utils.js';
import { icon as kitIcon, iconBtn as kitIconBtn, row as kitRow, sectionTitle as kitSectionTitle, pill as kitPill, topbar as kitTopbar, searchBar as kitSearchBar, sheetBody as kitSheetBody, emptyState as kitEmptyState, field as kitField } from '../ui/kit.js';
import { setRow as kitSetRow, money0 } from '../ui/set-ui.js';
import { t, tPlural, kidsXpMessage, kidsBadgeLabel } from '../lib/i18n.js';
import { state, invalidatePortfolio } from '../state.js';
import { api, getSessionUserId, isGuestMode, photoScanNeedsSetup, outboxEnqueue } from '../api.js';
import { getModePref } from '../theme.js';
import { showSheet, hideSheet } from '../components/sheet.js';
import { openScan, lookupScanInput } from '../components/scanner-lazy.js';
import { trustBadgeHTML } from '../components/trust.js';
import { priceItCardHTML } from '../components/price-it-card.js';
import { activeCatalogFilterCount, pricePerPiece, estMark, displayValueOf, cleanFacetList, mergeCatalogPage } from '../lib/pure.js';
import { catalogFilterSummaryText } from '../lib/filter-summary.js';
import { scanIntentFromHash } from '../lib/deep-links.js';
import { SHELF_SCAN_ENABLED } from '../lib/scan-features.js';
import { skelPage, skelCardList } from '../components/skeleton.js';

let _catalogGen = 0;

// URL filter persistence: read/write filter state from/to the hash query string
// so catalog filters survive a page refresh and can be deep-linked.
function readCatalogURLParams() {
  const raw = location.hash.split('?')[1] || '';
  if (!raw) return;
  const p = new URLSearchParams(raw);
  const f = state.filter;
  // The query string carries every non-default filter (syncCatalogURL), so a
  // deep link like #/add?retired=retiring is the whole filter set: start from
  // defaults rather than layering it over an earlier search.
  Object.assign(f, { catalogQ: '', catalogTheme: 'all', catalogSort: 'year_desc', catalogRetired: 'all', catalogDeal: false, catalogThemeGroup: 'all', catalogCategory: 'all' });
  for (const k of Object.keys(f.catalogRanges || {})) f.catalogRanges[k] = '';
  if (p.has('q')) f.catalogQ = p.get('q');
  if (p.has('theme')) f.catalogTheme = p.get('theme');
  if (p.has('sort')) f.catalogSort = p.get('sort');
  if (p.has('retired')) f.catalogRetired = p.get('retired');
  if (p.has('deal')) f.catalogDeal = p.get('deal') === '1';
  if (p.has('theme_group')) f.catalogThemeGroup = p.get('theme_group');
  if (p.has('category')) f.catalogCategory = p.get('category');
  const ranges = f.catalogRanges;
  for (const k of Object.keys(ranges)) {
    if (p.has(k)) ranges[k] = p.get(k);
  }
}

function syncCatalogURL() {
  const f = state.filter;
  const p = new URLSearchParams();
  if (f.catalogQ) p.set('q', f.catalogQ);
  if (f.catalogTheme && f.catalogTheme !== 'all') p.set('theme', f.catalogTheme);
  if (f.catalogSort && f.catalogSort !== 'year_desc') p.set('sort', f.catalogSort);
  if (f.catalogRetired && f.catalogRetired !== 'all') p.set('retired', f.catalogRetired);
  if (f.catalogDeal) p.set('deal', '1');
  if (f.catalogThemeGroup && f.catalogThemeGroup !== 'all') p.set('theme_group', f.catalogThemeGroup);
  if (f.catalogCategory && f.catalogCategory !== 'all') p.set('category', f.catalogCategory);
  for (const [k, v] of Object.entries(f.catalogRanges)) {
    if (v !== '' && v != null) p.set(k, String(v));
  }
  const qs = p.toString();
  const target = '#/add' + (qs ? '?' + qs : '');
  if (location.hash !== target) history.replaceState(null, '', target);
}

// Bi-directional catalog sort options. Each click toggles between the two
// directions; switching to a new sort uses its default direction. The backend
// SORTS map accepts all eight keys.
const CATALOG_SORTS = [
  { base: "value",    tKey: "catalog.sortValue",    asc: "value_asc", desc: "value_desc", def: "value_desc", label: "Value" },
  { base: "roi",      tKey: "catalog.sortGrowth",   asc: "roi_asc",   desc: "roi_desc",   def: "roi_desc",   label: "Growth" },
  { base: "year",     tKey: "catalog.sortNewest",   asc: "year_asc",  desc: "year_desc",  def: "year_desc",  label: "Newest" },
  { base: "name",     asc: "az",        desc: "za",          def: "az",          label: "A–Z" },
  { base: "trending", tKey: "catalog.sortTrending", asc: "trending", desc: "trending",  def: "trending",   label: "Trending" },
];
const catalogSortChipText = (o, cur) => {
  const active = cur === o.asc || cur === o.desc;
  const label = o.tKey ? t(o.tKey) : o.label;
  return label + (active ? (cur === o.asc ? " ↑" : " ↓") : "");
};
const activeCatalogSortLabel = (cur) => {
  const option = CATALOG_SORTS.find(o => cur === o.asc || cur === o.desc) || CATALOG_SORTS[0];
  return catalogSortChipText(option, cur);
};

export async function renderAdd() {
  readCatalogURLParams();
  // Cached results from a different filter set (a deep link, or a filter
  // changed elsewhere) must not paint under the new filters — reload them.
  if (state.catalog.items.length && state.catalog._key && state.catalog._key !== catalogKey()) state.catalog.items = [];
  if (!state.catalog.items.length) $("#root").innerHTML = skelPage(skelCardList(6));
  if (!state.themes.length) {
    try {
      const t = await api("/api/themes");
      // Strip junk placeholders (":null", "N/A", "{t.b.a.}", …) from all facets.
      // Themes keep their popularity order (the quick-chip row shows the top 8);
      // the filter facets are sorted A→Z for scannability.
      state.themes = cleanFacetList(t.themes || []);
      state.themeGroups = cleanFacetList(t.theme_groups || [], { sort: true });
      state.categories = cleanFacetList(t.categories || [], { sort: true });
      state.themesLoadedAt = Date.now();
    } catch {}
  }
  // Coming-soon feed (G2b) — load in the background and surface it on the default
  // catalog view once ready (non-blocking; never delays the catalog paint).
  if (!state.catalog.upcomingLoaded) {
    import("./upcoming.js").then(({ loadUpcoming }) => loadUpcoming()).then(() => {
      if (location.hash.startsWith("#/add") && $("#catalogResults") && isCatalogDefault()) refreshCatalogGrid();
    }).catch(() => {});
  }
  if (!state.catalog.items.length) {
    await loadCatalog({ reset: true });
    if (isCatalogDefault()) bvIDB.set('catalog', { data: { items: state.catalog.items, total: state.catalog.total, hasMore: state.catalog.hasMore, offset: state.catalog.offset }, ts: Date.now(), userId: getSessionUserId() }).catch(() => {});
  } else if (state.catalog._stale) {
    state.catalog._stale = false;
    loadCatalog({ reset: true }).then(() => {
      if (location.hash.startsWith('#/add') && $('#catalogResults')) {
        refreshCatalogGrid();
        if (isCatalogDefault()) bvIDB.set('catalog', { data: { items: state.catalog.items, total: state.catalog.total, hasMore: state.catalog.hasMore, offset: state.catalog.offset }, ts: Date.now(), userId: getSessionUserId() }).catch(() => {});
      }
    }).catch(() => {});
  }
  // Flag owned sets (any mode). Seed synchronously from what we already have so
  // the first paint is usually correct, then backfill from the full collection
  // and refresh once if that revealed more.
  seedOwnedFromPortfolio();
  paintAdd();
  if (!state.ownedSetNumsLoaded) {
    const before = state.ownedSetNums.size;
    ensureOwnedSetNums().then(() => {
      if (state.ownedSetNums.size !== before && location.hash.startsWith("#/add") && $("#catalogResults")) refreshCatalogGrid();
    });
  }
}

export async function loadCatalog({ reset = false } = {}) {
  const c = state.catalog;
  if (!reset && c.loading) return [];
  if (!reset && !c.hasMore) return [];
  // Scrolling an offline (seed) list once the API is back: reload from the
  // top instead of asking the API for the seed's offset, whose rows and order
  // don't line up with the live catalog.
  const fromSeed = !reset && !!c._seed;
  const before = fromSeed ? { offset: c.offset, hasMore: c.hasMore, total: c.total } : null;
  if (fromSeed) reset = true;
  if (reset) { _catalogGen++; c.offset = 0; c.hasMore = false; c.total = 0; }
  const myGen = _catalogGen;
  const key = catalogKey();
  c.loading = true;
  try {
    const res = await api("/api/sets/search?" + catalogQuery());
    if (myGen !== _catalogGen) return [];
    const page = res.sets || [];
    c._key = key;
    // One card per set: a set already shown (re-ranked by a valuation between
    // page loads, or left over from an offline page) is refreshed in place
    // instead of appearing again with a different price.
    const merged = mergeCatalogPage(reset ? [] : c.items, page);
    c.items = merged.items;
    c._updated = reset ? [] : merged.updated;
    c.total = res.total ?? c.items.length;
    // Page by what the server returned, not by unique cards, so a merged
    // duplicate can't pull the next page's offset backwards.
    c.offset = (reset ? 0 : c.offset) + page.length;
    c.hasMore = !!res.hasMore;
    c._seed = false;
    if (fromSeed) {
      if (location.hash.startsWith("#/add") && $("#catalogResults")) refreshCatalogGrid();
      return [];
    }
    return merged.added;
  } catch (e) {
    if (myGen !== _catalogGen) return [];
    // A failed "load more" under live results keeps what's shown and lets the
    // sentinel retry: splicing an offline page in here mixed the bundled
    // snapshot (older prices, its own ordering) into the live list, so sets
    // already on screen came back a second time with a different price.
    if (!reset && !c._seed && c.items.length) return [];
    if (fromSeed) { Object.assign(c, before); return []; }
    // Offline / API unreachable: fall back to the bundled seed catalog so a
    // fresh install with no network can still browse and search the top sets.
    try {
      const { searchSeedCatalog } = await import("../lib/seed-catalog.js");
      const params = Object.fromEntries(new URLSearchParams(catalogQuery()));
      const seed = await searchSeedCatalog(params);
      if (myGen === _catalogGen && seed && (seed.sets.length || reset)) {
        const merged = mergeCatalogPage(reset ? [] : c.items, seed.sets);
        const fresh = merged.added;
        c.items = merged.items;
        c._updated = [];
        c.total = seed.total;
        c.offset = (reset ? 0 : c.offset) + seed.sets.length;
        c.hasMore = seed.hasMore;
        c._seed = true;
        return fresh;
      }
    } catch { /* seed unavailable (web deploy without snapshot) — show the error */ }
    if (myGen !== _catalogGen) return [];
    const results = $("#catalogResults");
    if (results) {
      results.innerHTML = `<div class="empty card" style="margin-top:16px;">
        <h3>Couldn't load catalog</h3>
        <p>${t('catalog.loadFailedDetail', { error: escapeHtml(e.message) })}</p>
        <button class="btn-secondary" id="catalogRetry" style="margin-top:12px;">Retry</button>
      </div>`;
      $("#catalogRetry")?.addEventListener("click", async () => { await loadCatalog({ reset: true }); refreshCatalogGrid(); });
    }
    return [];
  } finally {
    if (myGen === _catalogGen) c.loading = false;
  }
}

function isCatalogDefault() {
  const f = state.filter;
  return !f.catalogQ && f.catalogTheme === 'all' && (f.catalogThemeGroup || 'all') === 'all' && (f.catalogCategory || 'all') === 'all' && f.catalogYear === 'all' && (f.catalogRetired === 'all' || !f.catalogRetired) && !f.catalogDeal &&
    Object.values(f.catalogRanges || {}).every(v => v === '');
}

// The filter/sort identity of a catalog query, without paging.
function catalogKey() {
  const p = new URLSearchParams(catalogQuery());
  p.delete("offset");
  return p.toString();
}

function catalogQuery() {
  const f = state.filter;
  const p = new URLSearchParams();
  p.set("limit", state.catalog.pageSize);
  p.set("offset", state.catalog.offset);
  p.set("sort", f.catalogSort);
  if (f.catalogQ) p.set("q", f.catalogQ);
  if (f.catalogTheme !== "all") p.set("theme", f.catalogTheme);
  if (f.catalogThemeGroup && f.catalogThemeGroup !== "all") p.set("theme_group", f.catalogThemeGroup);
  if (f.catalogCategory && f.catalogCategory !== "all") p.set("category", f.catalogCategory);
  if (f.catalogRetired === "retired" || f.catalogRetired === true) p.set("retired", "1");
  else if (f.catalogRetired === "active") p.set("retired", "0");
  else if (f.catalogRetired === "retiring") p.set("retiring", "1");
  if (f.catalogDeal) p.set("deal", "1");
  // The value range is typed in the user's currency (the field shows "£");
  // the API compares USD, so convert it — Max £500 used to mean $500.
  const rate = Number(capturedMoneyContext().rate) || 1;
  for (const [k, v] of Object.entries(f.catalogRanges)) {
    if (v === "" || v == null) continue;
    const isValue = k === "min_value" || k === "max_value";
    p.set(k, isValue && rate !== 1 ? String(Math.round((Number(v) / rate) * 100) / 100) : v);
  }
  return p.toString();
}

// How many sets LEGO.com lists as retiring (LEGO.com stock data), for the
// Retiring soon shortcut on the default Discover view.
async function loadRetiringPreview() {
  if (state.catalog.retiringPreviewLoaded) return;
  try {
    const r = await api("/api/sets/search?retiring=1&sort=value_desc&limit=1");
    state.catalog.retiringCount = Number(r.total) || (r.sets || []).length;
  } catch { state.catalog.retiringCount = null; }
  state.catalog.retiringPreviewLoaded = true;
}

// Retiring soon and Coming soon live on their own screens; the default view
// keeps one row of shortcuts to them so the catalog starts near the top (both
// sections used to sit above All sets, with their rows and pills). Kids Mode
// can open neither screen.
function shortcutsHTML() {
  if (!isCatalogDefault() || getModePref() === "kids") return "";
  const tile = ({ href, iconName, title, count, fallback, id }) => `<a class="bv-shortcut" href="${href}" id="${id}">
      <span class="bv-shortcut__icon" aria-hidden="true">${kitIcon(iconName, { size: 20 })}</span>
      <span class="bv-shortcut__text"><span class="bv-shortcut__title">${escapeHtml(title)}</span><span class="bv-shortcut__sub">${escapeHtml(count > 0 ? tPlural("counts.sets", count) : fallback)}</span></span>
    </a>`;
  const upcoming = state.catalog.upcoming || [];
  // Price It! leads Discover: a daily game deserves a front-row seat (it used
  // to hide in Vault's ⋮ menu). Same Kids Mode gate: it shows real prices.
  return `${priceItCardHTML()}<nav class="bv-discover__shortcuts" aria-label="${escapeHtml(t("bvAdd.shortcuts"))}">
      ${tile({ href: "#/retiring", id: "retiringShortcut", iconName: "clock", title: t("bvAdd.retiringSoon"), count: state.catalog.retiringCount, fallback: t("bvAdd.retiringShortcutSub") })}
      ${tile({ href: "#/upcoming", id: "upcomingShortcut", iconName: "bell", title: t("bvCommon.comingSoon"), count: upcoming.length, fallback: t("bvAdd.upcomingShortcutSub") })}
    </nav>`;
}

// A small set photo on each theme chip, taken from sets already on screen
// (catalogue page, the user's vault, upcoming). No match, no photo.
function themeChipPhoto(theme) {
  const pools = [state.catalog.items || [], state.portfolio?.items || [], state.catalog.upcoming || []];
  for (const pool of pools) {
    const hit = pool.find((s) => s && s.theme === theme && typeof s.image_url === "string" && s.image_url && !s.image_url.startsWith("data:"));
    if (hit) return `<img class="dp-theme-ico" src="${escapeHtml(thumbImg(hit.image_url, 80))}" alt="" loading="lazy" decoding="async">`;
  }
  return "";
}

function themeBrowseHTML() {
  if (!isCatalogDefault() || !state.themes.length) return "";
  return `<section class="bv-discover__section" aria-labelledby="browseThemesTitle">
      ${kitSectionTitle(t("bvAdd.browseThemes"), { id: "browseThemesTitle" })}
      <div class="bv-chips bv-discover__themes">${popularThemes(state.themes, 8).map((th) => `<button type="button" class="bv-chip" data-cat-theme="${escapeHtml(th)}">${themeChipPhoto(th)}${escapeHtml(th)}</button>`).join("")}
        ${state.themes.length > 8 ? `<button type="button" class="bv-chip" id="moreThemesChip">${kitIcon("filter", { size: 18 })}<span>${escapeHtml(t("bvAdd.moreThemes"))}</span></button>` : ""}</div>
    </section>`;
}

function toolbarHTML() {
  const f = state.filter;
  const n = activeCatalogFilterCount(f);
  const retiredOn = f.catalogRetired === "retired";
  return `<div class="bv-discover__toolbar catalog-primary-toolbar" aria-label="${escapeHtml(t("bvAdd.catalogControls"))}">
      <div class="bv-chips bv-discover__chips">
        <button type="button" class="bv-chip${n ? " is-on" : ""}" id="filterChip" aria-pressed="${n > 0}">${kitIcon("filter", { size: 18 })}<span>${escapeHtml(n ? tPlural('catalog.filtersWithCount', n) : t('catalog.filters'))}</span></button>
        <button type="button" class="bv-chip" id="catalogSortBtn" aria-label="${escapeHtml(t("bvAdd.sortBy", { sort: activeCatalogSortLabel(f.catalogSort) }))}">${kitIcon("sort", { size: 18 })}<span>${escapeHtml(activeCatalogSortLabel(f.catalogSort))}</span>${kitIcon("down", { size: 16 })}</button>
        <button type="button" class="bv-chip" id="retiredQuick" aria-pressed="${retiredOn}">${escapeHtml(t("bvCommon.retired"))}</button>
      </div>
      <button type="button" class="bv-iconbtn" id="catalogLayoutToggle" aria-label="${escapeHtml(state.compactView ? "View as grid" : "View as list")}" aria-pressed="${state.compactView}">${kitIcon(state.compactView ? "grid" : "list")}</button>
    </div>`;
}

function catalogResultsHTML() {
  const c = state.catalog;
  const f = state.filter;
  const def = isCatalogDefault();
  return `
    ${shortcutsHTML()}
    ${themeBrowseHTML()}
    ${def ? kitSectionTitle(t("bvAdd.allSets"), { id: "allSetsTitle" }) : ""}
    ${toolbarHTML()}
    <p id="catalogCount" class="bv-discover__count result-count">${escapeHtml(tPlural('counts.results', c.total))}${c._seed ? ` · ${escapeHtml(t("bvAdd.offlineCatalog"))}` : ""}</p>
    ${c.items.length === 0 ? kitEmptyState({
      icon: "search",
      title: t("bvAdd.noSets"),
      body: f.catalogQ ? t('catalog.emptySearchResults', { query: f.catalogQ }) : t('catalog.emptyFilteredResults'),
      actionsHtml: !def ? `<button type="button" class="bv-btn bv-btn--outline bv-btn--full" id="catalogClearFilters">${escapeHtml(t("bvAdd.clearFilters"))}</button>` : "",
    }) : `
      <div class="${state.compactView ? "bv-group__box bv-discover__list" : "bv-grid bv-discover__grid"}" id="catalogGrid">
        ${c.items.map((s) => catalogCardHTML(s)).join("")}
      </div>
      <div id="catalogSentinel" class="load-sentinel" style="${c.hasMore ? "" : "display:none;"}">
        <div class="spinner"></div>
      </div>`}`;
}

function refreshCatalogSummary() {
  // The toolbar (Filters · N chip, sort label, Retired quick chip) is part of
  // the results region, so a grid refresh repaints it; keep the live-region
  // summary for screen readers.
  const el = $("#catalogFilterSummary");
  if (el) el.textContent = catalogFilterSummaryText(state.filter, t, tPlural, valueAmount);
}

function tileTagHTML(s) {
  if (s.retired) return kitPill(t("bvCommon.retired"), "ink");
  if (s.lego_retiring_soon || (s.retirement_risk_score || 0) >= 70) return kitPill(t("bvAdd.retiring"), "ink");
  if (s.deal_signal === "buy") return kitPill(s.deal_strong ? t('card.strongBuy', { pct: "" }).trim() : t('card.deal', { pct: "" }).trim(), "gain");
  return "";
}

function catalogCardHTML(s) {
  const owned = isOwnedSet(s);
  const value = displayValueOf(s);
  if (state.compactView) {
    const meta = [s.theme, s.set_num, s.year].filter(Boolean).join(" · ");
    return setRowHTML(s, {
      meta,
      cls: `set-list-card compact${owned ? " is-owned" : ""}`,
      attrs: { "data-set": s.set_num },
      endHtml: `<span class="bv-setrow__end"><span class="bv-setrow__value">${escapeHtml(estMark(s))}${escapeHtml(money0(value))}</span>${owned ? kitPill(t("bvAdd.owned"), "gain", { icon: "check" }) : (dealTagHTML(s) || pppBadgeHTML(s) || sourceCueHTML(s) || `<span class="bv-setrow__hint">${escapeHtml(tPlural('card.pieces', s.pieces || 0))}</span>`)}</span>`,
    });
  }
  const meta = [s.set_num, s.year].filter(Boolean).join(" · ");
  const valueLine = `${estMark(s)}${money0(value)}`;
  return `<div class="bv-tile${owned ? " is-owned" : ""}" data-set="${escapeHtml(s.set_num)}" data-set-num="${escapeHtml(s.set_num)}">
      <a class="bv-tile__link" href="#/set/${encodeURIComponent(s.set_num)}" aria-label="${escapeHtml(s.name || s.set_num)}"></a>
      <span class="bv-tile__media">${setImgTileHTML(s)}${tileTagHTML(s) ? `<span class="bv-tile__tag">${tileTagHTML(s)}</span>` : ""}</span>
      <span class="bv-tile__body"><span class="bv-tile__name">${escapeHtml(s.name || s.set_num)}</span><span class="bv-tile__meta">${escapeHtml(meta)}</span>
        <span class="bv-tile__foot"><span class="bv-tile__value">${escapeHtml(valueLine)}</span>${owned ? kitPill(t("bvAdd.owned"), "gain", { icon: "check" }) : ""}</span></span>
      ${owned ? "" : `<button type="button" class="bv-tile__act" data-add-set="${escapeHtml(s.set_num)}" aria-label="${escapeHtml(t("bvAdd.addNamed", { name: s.name || s.set_num }))}">${kitIcon("plus", { size: 18, stroke: 2.6 })}</button>`}
    </div>`;
}

function setImgTileHTML(s) {
  const color = `hsl(${setHue(s)} 52% 56%)`;
  const brick = `<svg class="bv-brick" viewBox="0 0 40 32" aria-hidden="true" style="width:56%;height:44%"><rect x="7" y="0" width="9" height="7" rx="2" fill="${color}"/><rect x="24" y="0" width="9" height="7" rx="2" fill="${color}"/><rect x="0" y="5" width="40" height="27" rx="4" fill="${color}"/></svg>`;
  const hasImg = s.image_url && !String(s.image_url).startsWith("data:");
  return brick + (hasImg ? `<img class="set-photo" src="${escapeHtml(thumbImg(s.image_url))}" alt="" loading="lazy" decoding="async">` : "");
}

function setRowHTML(s, opts) {
  return kitSetRow(s, opts);
}

// Add from a tile: optimistic owned state, then a snackbar with Add price and
// Undo — never leave the list.
async function quickAddFromTile(setNum, btn) {
  const s = (state.catalog.items || []).find((x) => x.set_num === setNum) || { set_num: setNum, name: setNum };
  if (state.pendingRequests.has(setNum)) return;
  state.pendingRequests.add(setNum);
  haptic("medium");
  // Re-query each time: the first repaint replaces the tile element, so a held
  // reference would be detached by the time Undo runs.
  const markOwned = (on) => {
    if (on) state.ownedSetNums.add(setNum); else state.ownedSetNums.delete(setNum);
    const tile = btn.isConnected ? btn.closest(".bv-tile") : document.querySelector(`#catalogGrid .bv-tile[data-set="${CSS.escape(setNum)}"]`);
    if (tile) tile.outerHTML = catalogCardHTML(s);
  };
  markOwned(true);
  try {
    const res = await api("/api/collection", { method: "POST", body: { set_num: setNum, quantity: 1 } });
    invalidatePortfolio();
    const id = res?.item?.id;
    snackbar(t("bvAdd.addedName", { name: s.name || setNum }), {
      type: "success",
      duration: 6000,
      actions: [
        { label: t("bvAdd.addPrice"), onClick: () => { location.hash = `#/set/${encodeURIComponent(setNum)}/edit`; } },
        ...(id != null ? [{ label: t("common.undo"), kind: "undo", onClick: async () => {
          try {
            await api(`/api/collection/${encodeURIComponent(id)}`, { method: "DELETE" });
            invalidatePortfolio();
            markOwned(false);
          } catch { toast(t("common.actionFailed"), "error"); }
        } }] : []),
      ],
    });
  } catch (err) {
    if (!navigator.onLine) {
      outboxEnqueue({ path: "/api/collection", method: "POST", body: { set_num: setNum, quantity: 1 } });
      toast(t("bvAdd.savedOffline"), "info");
    } else {
      markOwned(false);
      toast(t("common.errorWithDetails", { error: err.message || err }), "error");
    }
  } finally { state.pendingRequests.delete(setNum); }
}


function refreshCatalogGrid() {
  const results = $("#catalogResults");
  if (!results) return;
  mount(results, catalogResultsHTML());
  refreshFilterPanel();
  refreshCatalogSummary();
  wireCatalogCards();
  mountCatalogSentinel();
  syncCatalogURL();
}



// Seed the owned-set from whatever collection data we already have, then (once
// per session) fetch the full list so the catalog can flag owned sets.
function seedOwnedFromPortfolio() {
  const items = state.portfolio?.items;
  if (Array.isArray(items)) for (const i of items) state.ownedSetNums.add(i.set_num);
}
async function ensureOwnedSetNums() {
  seedOwnedFromPortfolio();
  if (state.ownedSetNumsLoaded) return;
  try {
    const r = await api("/api/collection");
    // The collection response is authoritative. Replacing (rather than only
    // adding to) this Set removes stale OWNED markers after a delete performed
    // from another view/device or while the catalog was cached on Android.
    state.ownedSetNums.clear();
    for (const i of (r?.items || [])) state.ownedSetNums.add(i.set_num);
    state.ownedSetNumsLoaded = true;
  } catch { /* non-fatal: owned badges just won't show until next load */ }
}


// Kid-friendly confirm-before-add sheet. Already-owned sets show a "you have
// this" state instead of adding again.
function openKidsAddSheet(setNum, card) {
  const s = (state.catalog.items || []).find(x => x.set_num === setNum) || { set_num: setNum, name: setNum };
  const already = state.ownedSetNums.has(setNum) || s.owned;
  const hasImg = s.image_url && !s.image_url.startsWith("data:");
  const imgHTML = hasImg
    ? `<img src="${escapeHtml(thumbImg(s.image_url))}" alt="" style="width:96px;height:96px;object-fit:contain;margin:0 auto 12px;display:block;">`
    : "";
  if (already) {
    showSheet(`
      <div style="text-align:center;padding:4px 0 8px;">
        ${imgHTML}
        <div style="font-weight:800;font-size:18px;margin-bottom:6px;">${escapeHtml(s.name || setNum)}</div>
        <div style="font-size:15px;color:var(--up);font-weight:700;margin-bottom:16px;">✓ Already in your vault!</div>
        <button class="btn-secondary" id="kidsAddClose" style="width:100%;">OK</button>
      </div>`);
    $("#kidsAddClose")?.addEventListener("click", () => hideSheet());
    return;
  }
  showSheet(`
    <div style="text-align:center;padding:4px 0 8px;">
      ${imgHTML}
      <div style="font-weight:800;font-size:18px;margin-bottom:4px;">${escapeHtml(s.name || setNum)}</div>
      <div style="font-size:13px;color:var(--ink-mute);margin-bottom:18px;">Add this set to your vault?</div>
      <button class="btn-primary" id="kidsAddConfirm" style="width:100%;margin-bottom:8px;">🧱 Add to vault · +10 XP</button>
      <button class="btn-secondary" id="kidsAddCancel" style="width:100%;">Not now</button>
    </div>`);
  $("#kidsAddCancel")?.addEventListener("click", () => hideSheet());
  $("#kidsAddConfirm")?.addEventListener("click", async () => {
    haptic("medium");
    try {
      const result = await api("/api/collection", { method: "POST", body: { set_num: setNum, quantity: 1 } });
      invalidatePortfolio();
      state.ownedSetNums.add(setNum);
      markCardOwned(card);
      hideSheet();
      if (getModePref() === "kids" && result?.kids?.xp_gained > 0) {
        const { xp_gained, new_level, new_badges } = result.kids;
        const badge = new_badges?.[0] ? kidsBadgeLabel(new_badges[0]) : '';
        toast(kidsXpMessage(xp_gained, { level: new_level, badge }), "success");
        state.me = null;
      } else {
        toast("Added to your vault!", "success");
      }
    } catch (err) {
      toast(err.message || "Couldn't add that set", "error");
    }
  });
}

function mountCatalogSentinel() {
  const grid = $("#catalogGrid");
  const sentinel = $("#catalogSentinel");
  if (!grid || !sentinel) return;
  if (state._catalogObserver) state._catalogObserver.disconnect();
  sentinel.style.display = state.catalog.hasMore ? "" : "none";
  if (!state.catalog.hasMore) return;
  state._catalogObserver = new IntersectionObserver(async (entries) => {
    if (!entries[0].isIntersecting || state.catalog.loading) return;
    const fresh = await loadCatalog();
    // Sets that came back on this page but are already shown: repaint their
    // card with the newer value rather than adding a second one.
    for (const s of state.catalog._updated || []) {
      const card = grid.querySelector(`[data-set="${CSS.escape(s.set_num)}"]`);
      if (card) card.outerHTML = catalogCardHTML(s);
    }
    if (fresh.length) {
      grid.insertAdjacentHTML("beforeend", fresh.map(s => catalogCardHTML(s)).join(""));
    }
    if (fresh.length || state.catalog._updated?.length) wireCatalogCards();
    state.catalog._updated = [];
    sentinel.style.display = state.catalog.hasMore ? "" : "none";
    if (!state.catalog.hasMore) state._catalogObserver.disconnect();
  }, { rootMargin: "400px" });
  state._catalogObserver.observe(sentinel);
}

function paintAdd() {
  const f = state.filter;
  $("#root").innerHTML = `
    <main class="bv-page bv-discover" id="discoverPage">
      ${kitTopbar({ title: t('collector.discover'), actionsHtml: kitIconBtn({ icon: "more", label: t("bvAdd.moreOptions"), id: "discoverMoreBtn" }) })}
      ${kitSearchBar({ id: "catalogSearch", name: "catalog_search", placeholder: t("bvAdd.searchPlaceholder"), label: t("bvAdd.searchLabel"), value: f.catalogQ, trailHtml: kitIconBtn({ icon: "scan", label: t("bvAdd.scanToSearch"), id: "catalogScanBtn" }) })}
      ${discoverNavigation()}
      <p class="bv-sr" id="catalogFilterSummary" aria-live="polite">${escapeHtml(catalogFilterSummaryText(f, t, tPlural, valueAmount))}</p>
      <div class="bv-discover__body">
        <div id="catalogResults" class="bv-discover__results">${catalogResultsHTML()}</div>
        <aside class="bv-discover__panel" id="catalogFilterPanel" aria-labelledby="filterPanelTitle">${filterPanelHTML()}</aside>
      </div>
    </main>`;

  const catInput = $("#catalogSearch");
  let catalogSearchTimer = null;
  catInput?.addEventListener("input", (e) => {
    const q = e.target.value;
    clearTimeout(catalogSearchTimer);
    catalogSearchTimer = setTimeout(async () => {
      state.filter.catalogQ = q;
      $("#catalogResults")?.setAttribute("aria-busy", "true");
      try {
        await loadCatalog({ reset: true });
        refreshCatalogGrid();
      } catch (err) {
        console.error(err);
      } finally {
        $("#catalogResults")?.removeAttribute("aria-busy");
      }
    }, SEARCH_DEBOUNCE_MS);
  });
  $("#catalogScanBtn")?.addEventListener("click", () => { haptic("light"); openScan("barcode", { pick: true }); });
  $("#discoverMoreBtn")?.addEventListener("click", openDiscoverMore);

  wireCatalogCards();
  wireFilterPanel();
  mountCatalogSentinel();
  if (!state.catalog.retiringPreviewLoaded) {
    loadRetiringPreview().then(() => { if (location.hash.startsWith("#/add") && $("#catalogResults") && isCatalogDefault()) refreshCatalogGrid(); });
  }
}

// ⋮ on Discover: everything that used to sit in the header and toolbar.
function openDiscoverMore() {
  showSheet(kitSheetBody({
    title: t("bvAdd.moreOptions"),
    inner: `<div class="bv-group__box">
      ${kitRow({ icon: "scan", title: t("bvAdd.scanASet"), sub: t("bvAdd.scanASetSub"), id: "dmScan" })}
      ${kitRow({ icon: "camera", title: t("bvAdd.identifyPhoto"), id: "dmPhoto" })}
      ${SHELF_SCAN_ENABLED ? kitRow({ icon: "grid", title: t("bvAdd.shelfSnap"), sub: t("bvAdd.shelfSnapSub"), id: "dmShelf" }) : ""}
      ${kitRow({ icon: "clock", title: t("bvAdd.retiringSoon"), href: "#/retiring", id: "dmRetiring" })}
      ${kitRow({ icon: "trash", title: t("bvAdd.clearFilters"), id: "dmClear" })}
    </div>`,
  }));
  $("#dmScan")?.addEventListener("click", () => { hideSheet(); openScan("barcode"); });
  $("#dmPhoto")?.addEventListener("click", () => { hideSheet(); openScan("image"); });
  $("#dmShelf")?.addEventListener("click", () => { hideSheet(); openScan("image", { shelf: true }); });
  $("#dmRetiring")?.addEventListener("click", () => hideSheet());
  $("#dmClear")?.addEventListener("click", () => { hideSheet(); clearCatalogFilters(); });
}

const reloadGrid = async () => { await loadCatalog({ reset: true }); refreshCatalogGrid(); };

function openSortSheet() {
  const f = state.filter;
  showSheet(kitSheetBody({
    title: "Sort catalog",
    inner: `<div class="bv-group__box sheet-option-list" role="list">
      ${CATALOG_SORTS.map((o) => {
        const active = f.catalogSort === o.asc || f.catalogSort === o.desc;
        return `<button type="button" class="bv-row sheet-option${active ? " active" : ""}" data-csort-base="${o.base}" aria-pressed="${active}"><span class="bv-row__text"><span class="bv-row__title">${escapeHtml(o.tKey ? t(o.tKey) : o.label)}</span>${active ? `<span class="bv-row__sub">${f.catalogSort === o.asc ? "Ascending" : "Descending"}</span>` : ""}</span>${active ? kitIcon("check", { size: 20 }) : ""}</button>`;
      }).join("")}
    </div>`,
  }));
  $$("#sheet [data-csort-base]").forEach((b) => b.addEventListener("click", () => {
    const o = CATALOG_SORTS.find((s) => s.base === b.dataset.csortBase);
    if (!o) return;
    const cur = state.filter.catalogSort;
    state.filter.catalogSort = cur === o.desc ? o.asc : cur === o.asc ? o.desc : o.def;
    haptic("light");
    hideSheet();
    reloadGrid();
  }));
}

// Searchable picker for the full theme list.
// From the toolbar a pick applies at once. From the filter sheet, `onPick`
// hands the theme back so the sheet reopens with the user's other unapplied
// choices intact.
function openThemePicker({ current = state.filter.catalogTheme, onPick = null } = {}) {
  showSheet(kitSheetBody({
    title: t("bvAdd.pickTheme"),
    inner: `${kitSearchBar({ id: "themePickerInput", placeholder: t("bvAdd.searchThemes"), label: t("bvAdd.searchThemes") })}
      <div id="themePickerResults" class="bv-group__box bv-themepicker"></div>`,
  }));
  const results = $("#themePickerResults");
  const paintThemes = (q = "") => {
    const query = q.toLowerCase().trim();
    const matches = state.themes
      .filter((th) => !query || th.toLowerCase().includes(query))
      .sort((a, b) => a.localeCompare(b, undefined, { sensitivity: "base" }));
    results.innerHTML = matches.length
      ? matches.map((th) => `<button type="button" class="bv-row" data-pick-theme="${escapeHtml(th)}" aria-pressed="${current === th}"><span class="bv-row__text"><span class="bv-row__title">${escapeHtml(th)}</span></span>${current === th ? kitIcon("check", { size: 20 }) : ""}</button>`).join("")
      : `<p class="bv-foot">${escapeHtml(t("bvAdd.noThemes"))}</p>`;
    results.querySelectorAll("[data-pick-theme]").forEach((b) => b.addEventListener("click", () => {
      haptic("light");
      if (onPick) { onPick(b.dataset.pickTheme); return; }
      state.filter.catalogTheme = b.dataset.pickTheme;
      hideSheet();
      reloadGrid();
    }));
  };
  paintThemes();
  $("#themePickerInput")?.addEventListener("input", (e) => paintThemes(e.target.value));
}

function wireCatalogCards() {
  const grid = $("#catalogResults");
  if (!grid || grid._cardsDelegated) return;
  grid._cardsDelegated = true;
  grid.addEventListener("click", async (e) => {
    if (e.target.closest("#catalogClearFilters")) { clearCatalogFilters(); return; }
    if (e.target.closest("#filterChip")) { showFilterSheet(reloadGrid); return; }
    if (e.target.closest("#catalogSortBtn")) { openSortSheet(); return; }
    if (e.target.closest("#moreThemesChip")) { openThemePicker(); return; }
    if (e.target.closest("#retiredQuick")) {
      state.filter.catalogRetired = state.filter.catalogRetired === "retired" ? "all" : "retired";
      haptic("light");
      reloadGrid();
      return;
    }
    if (e.target.closest("#catalogLayoutToggle")) {
      state.compactView = !state.compactView;
      localStorage.setItem("bv_compact_view", state.compactView);
      haptic("light");
      refreshCatalogGrid();
      $("#catalogLayoutToggle")?.focus();
      return;
    }
    const themeChip = e.target.closest("[data-cat-theme]");
    if (themeChip) {
      state.filter.catalogTheme = themeChip.dataset.catTheme;
      haptic("light");
      reloadGrid();
      return;
    }
    const addBtn = e.target.closest("[data-add-set]");
    if (addBtn) {
      e.preventDefault();
      if (getModePref() === "kids") { openKidsAddSheet(addBtn.dataset.addSet, addBtn.closest(".bv-tile")); return; }
      quickAddFromTile(addBtn.dataset.addSet, addBtn);
      return;
    }
    // Kids mode: set detail is blocked, so a card tap opens a friendly confirm
    // sheet (no instant add) and, on confirm, adds the set and awards XP.
    const card = e.target.closest(".bv-tile, .set-list-card");
    if (card && getModePref() === "kids") {
      e.preventDefault();
      e.stopPropagation();
      haptic("light");
      openKidsAddSheet(card.dataset.set || card.dataset.setNum, card);
      return;
    }
    if (card) haptic("light");
  });
  grid.addEventListener("keydown", (e) => {
    const cs = e.target.closest?.("[data-cs-open]");
    if (cs && (e.key === "Enter" || e.key === " ") && e.target === cs) { e.preventDefault(); location.hash = "#/set/" + encodeURIComponent(cs.dataset.csOpen); }
  });
}

// Inject the owned state onto a catalog card without a full re-render.
function markCardOwned(card) {
  if (!card || card.classList.contains("is-owned")) return;
  const s = (state.catalog.items || []).find((x) => x.set_num === (card.dataset.set || card.dataset.setNum));
  if (s) card.outerHTML = catalogCardHTML(s);
  else card.classList.add("is-owned");
}


function clearCatalogFilters() {
  const f = state.filter;
  f.catalogQ = "";
  f.catalogTheme = "all";
  f.catalogThemeGroup = "all";
  f.catalogCategory = "all";
  f.catalogRetired = "all";
  f.catalogYear = "all";
  f.catalogSort = "year_desc";
  f.catalogDeal = false;
  Object.keys(f.catalogRanges || {}).forEach(k => f.catalogRanges[k] = "");
  haptic("light");
  loadCatalog({ reset: true }).then(() => paintAdd());
}

// Filters form (canvas: Filters): status, theme, value, deal signal, then the
// finer facets. One builder serves the phone sheet (ids "f_…") and the desktop
// panel beside the results (ids "fp_…"), so both stay in step.
const RANGE_PAIRS = [["min_year", "max_year"], ["min_pieces", "max_pieces"], ["min_value", "max_value"]];
const valueSymbol = () => { const ctx = capturedMoneyContext(); return CURRENCY_SYMBOLS[ctx.currency] || ctx.currency || "$"; };
const valueAmount = (v) => `${valueSymbol()}${v}`;

function filterFormHTML(f, shownRanges, p = "f_") {
  const rangeField = (label, minKey, maxKey, ph1, ph2, money = false) => {
    const accessibleLabel = t({ min_year: 'catalog.releaseYear', min_pieces: 'catalog.pieces', min_value: 'catalog.currentValue' }[minKey]);
    const box = (key, ph, which) => `<div class="bv-field"><label for="${p}${key}">${escapeHtml(t(which === "min" ? "bvAdd.min" : "bvAdd.max"))}</label>
      <div class="bv-field__box">${money ? `<span class="bv-field__prefix">${escapeHtml(valueSymbol())}</span>` : ""}<input class="bv-mono-input" type="number" inputmode="numeric" id="${p}${key}" data-range="${key}" value="${escapeHtml(String(shownRanges[key] ?? ""))}" placeholder="${escapeHtml(ph)}" aria-label="${escapeHtml(accessibleLabel)} — ${escapeHtml(t(which === "min" ? 'catalog.minimum' : 'catalog.maximum'))}" aria-describedby="${p}${minKey}_error"></div></div>`;
    return `<section class="bv-filter__section">
        <h3>${escapeHtml(label)}</h3>
        <div class="bv-form-grid">${box(minKey, ph1, "min")}${box(maxKey, ph2, "max")}</div>
        <p id="${p}${minKey}_error" class="bv-field__error field-error" role="alert" hidden></p>
      </section>`;
  };
  const chipGroup = (key, opts, cur, { allowNone = true } = {}) => `<div class="bv-chips bv-chips--wrap sheet-facet" data-facet="${key}" data-allow-none="${allowNone}">
      ${opts.map(([v, l]) => `<button type="button" class="bv-chip" data-fval="${escapeHtml(v)}" aria-pressed="${cur === v}">${escapeHtml(l)}</button>`).join("")}
    </div>`;
  const facetGroup = (label, key, opts, cur) => (!opts || !opts.length) ? "" : `<section class="bv-filter__section">
      <h3>${escapeHtml(label)}</h3>${chipGroup(key, opts.map((o) => [o, o]), cur || "all")}</section>`;
  const themes = popularThemes(state.themes, 4);
  if (f.catalogTheme && f.catalogTheme !== "all" && !themes.includes(f.catalogTheme)) themes.unshift(f.catalogTheme);
  return `<div class="bv-filter advanced-filter-sheet">
      <section class="bv-filter__section">
        <h3>${escapeHtml(t("bvAdd.status"))}</h3>
        ${chipGroup("retired", [["active", t("bvAdd.available")], ["retiring", t("bvAdd.retiringSoon")], ["retired", t("bvCommon.retired")]], f.catalogRetired || "all")}
      </section>
      <section class="bv-filter__section">
        <h3>${escapeHtml(t("bvAdd.theme"))}</h3>
        ${chipGroup("theme", themes.map((th) => [th, th]), f.catalogTheme || "all")}
        ${state.themes.length > 4 ? `<button type="button" class="bv-chip"${p === "f_" ? ' id="filterMoreThemes"' : ""} data-more-themes>${escapeHtml(t("bvAdd.moreThemes"))}${kitIcon("down", { size: 16 })}</button>` : ""}
      </section>
      ${rangeField(t("bvAdd.value"), "min_value", "max_value", "0", t("bvAdd.any"), true)}
      <section class="bv-filter__section">
        <h3>${escapeHtml(t("bvAdd.dealSignal"))}</h3>
        ${chipGroup("deal", [["on", t("bvAdd.dealBuy")]], f.catalogDeal ? "on" : "off")}
      </section>
      ${rangeField(t("catalog.releaseYear"), "min_year", "max_year", "1949", String(new Date().getFullYear()))}
      ${rangeField(t("catalog.pieces"), "min_pieces", "max_pieces", "0", t("bvAdd.any"))}
      ${facetGroup(t("bvAdd.themeGroup"), "theme_group", state.themeGroups, f.catalogThemeGroup)}
      ${facetGroup(t("bvAdd.category"), "category", state.categories, f.catalogCategory)}
    </div>`;
}

// The form's current (unapplied) choices, on top of the live filter state.
function readFilterDraft(root) {
  const draft = { ...state.filter, catalogRanges: { ...state.filter.catalogRanges } };
  root.querySelectorAll("[data-range]").forEach((el) => { draft.catalogRanges[el.dataset.range] = el.value !== "" ? parseFloat(el.value) : ""; });
  const facet = (key) => root.querySelector(`.sheet-facet[data-facet="${key}"] [aria-pressed="true"]`)?.dataset.fval || "all";
  draft.catalogThemeGroup = facet("theme_group");
  draft.catalogCategory = facet("category");
  draft.catalogRetired = facet("retired");
  draft.catalogTheme = facet("theme");
  draft.catalogDeal = facet("deal") === "on";
  return draft;
}

// Marks min > max pairs; returns the first bad input (or null).
function validateFilterRanges(root, p) {
  let firstInvalid = null;
  for (const [minKey, maxKey] of RANGE_PAIRS) {
    const min = root.querySelector(`#${p}${minKey}`);
    const max = root.querySelector(`#${p}${maxKey}`);
    const error = root.querySelector(`#${p}${minKey}_error`);
    if (!min || !max || !error) continue;
    const invalid = min.value !== '' && max.value !== '' && Number(min.value) > Number(max.value);
    min.setAttribute('aria-invalid', String(invalid));
    max.setAttribute('aria-invalid', String(invalid));
    error.textContent = invalid ? t('catalog.rangeOrderError') : '';
    error.hidden = !invalid;
    if (invalid && !firstInvalid) firstInvalid = min;
  }
  return firstInvalid;
}

function applyFilterDraft(draft) {
  Object.assign(state.filter.catalogRanges, draft.catalogRanges);
  state.filter.catalogThemeGroup = draft.catalogThemeGroup;
  state.filter.catalogCategory = draft.catalogCategory;
  state.filter.catalogRetired = draft.catalogRetired;
  state.filter.catalogTheme = draft.catalogTheme;
  state.filter.catalogDeal = draft.catalogDeal;
}

function resetFilterState() {
  Object.keys(state.filter.catalogRanges).forEach((k) => { state.filter.catalogRanges[k] = ""; });
  state.filter.catalogThemeGroup = "all";
  state.filter.catalogCategory = "all";
  state.filter.catalogRetired = "all";
  state.filter.catalogTheme = "all";
  state.filter.catalogDeal = false;
}

function wireFacetChips(root, onChange) {
  root.querySelectorAll(".sheet-facet").forEach((group) => group.addEventListener("click", (e) => {
    const btn = e.target.closest("[data-fval]");
    if (!btn) return;
    const on = btn.getAttribute("aria-pressed") !== "true";
    group.querySelectorAll("[data-fval]").forEach((x) => x.setAttribute("aria-pressed", String(x === btn && on)));
    haptic("light");
    onChange();
  }));
}

// Phone / narrow screens: the filters open as a sheet; "Show N sets" previews
// the result count before applying. `initial` reopens the sheet with an
// unapplied draft (after "More themes").
function showFilterSheet(onApply, initial = null) {
  const f = initial || state.filter;
  const shownRanges = initial ? initial.catalogRanges : state.filter.catalogRanges;
  showSheet(kitSheetBody({
    title: t("bvAdd.filters"),
    id: "filterSheet",
    inner: `${filterFormHTML(f, shownRanges, "f_")}
    <div class="bv-btn-row bv-filter__actions sheet-sticky-actions">
      <button type="button" class="bv-btn bv-btn--outline" id="filterClear">${escapeHtml(t("bvAdd.clear"))}</button>
      <button type="button" class="bv-btn bv-btn--primary" id="filterApply">${escapeHtml(t("bvAdd.showResults"))}</button>
    </div>`,
  }));
  const root = $("#filterSheet");
  if (!root) return;

  // Live "Show N sets": a 1-row query with the draft filters.
  let previewTimer = null;
  let previewGen = 0;
  const previewCount = () => {
    clearTimeout(previewTimer);
    previewTimer = setTimeout(async () => {
      const gen = ++previewGen;
      const saved = state.filter;
      const savedOffset = state.catalog.offset;
      const savedSize = state.catalog.pageSize;
      try {
        state.filter = readFilterDraft(root);
        state.catalog.offset = 0;
        state.catalog.pageSize = 1;
        const qs = catalogQuery();
        state.filter = saved;
        state.catalog.offset = savedOffset;
        state.catalog.pageSize = savedSize;
        const res = await api("/api/sets/search?" + qs);
        if (gen !== previewGen) return;
        const btn = $("#filterApply");
        if (btn) btn.textContent = tPlural("bvAdd.showSets", res.total ?? 0, { count: (res.total ?? 0).toLocaleString() });
      } catch {
        state.filter = saved;
        state.catalog.offset = savedOffset;
        state.catalog.pageSize = savedSize;
      }
    }, 250);
  };
  wireFacetChips(root, previewCount);
  root.querySelector("[data-more-themes]")?.addEventListener("click", () => {
    const draft = readFilterDraft(root);
    openThemePicker({
      current: draft.catalogTheme,
      onPick: (theme) => showFilterSheet(onApply, { ...draft, catalogTheme: theme }),
    });
  });
  root.querySelectorAll("input[type='number']").forEach((i) => i.addEventListener("input", previewCount));
  previewCount();

  $("#filterClear").addEventListener("click", () => {
    resetFilterState();
    hideSheet();
    onApply();
  });

  $("#filterApply").addEventListener("click", () => {
    const firstInvalid = validateFilterRanges(root, "f_");
    if (firstInvalid) {
      firstInvalid.focus();
      return;
    }
    applyFilterDraft(readFilterDraft(root));
    hideSheet();
    onApply();
  });
}

// Wide desktop (≥1280px, see desktop.css): the same filters stay open in a
// panel beside the results and apply as you change them, instead of a sheet.
// Below that width the panel is hidden and the Filters chip opens the sheet.
function filterPanelHTML() {
  const n = activeCatalogFilterCount(state.filter);
  return `<div class="bv-discover__panelhead"><h2 class="bv-h2" id="filterPanelTitle">${escapeHtml(t("bvAdd.filters"))}</h2>${n ? `<button type="button" class="bv-btn bv-btn--text" id="filterPanelClear">${escapeHtml(t("bvAdd.clear"))}</button>` : ""}</div>
    ${filterFormHTML(state.filter, state.filter.catalogRanges, "fp_")}`;
}

function refreshFilterPanel() {
  const panel = $("#catalogFilterPanel");
  if (!panel) return;
  // Don't repaint under the cursor while someone is typing a range.
  if (panel.contains(document.activeElement) && document.activeElement.matches("input")) return;
  panel.innerHTML = filterPanelHTML();
}

function wireFilterPanel() {
  const panel = $("#catalogFilterPanel");
  if (!panel || panel._wired) return;
  panel._wired = true;
  const apply = () => {
    if (validateFilterRanges(panel, "fp_")) return;
    applyFilterDraft(readFilterDraft(panel));
    reloadGrid();
  };
  panel.addEventListener("click", (e) => {
    if (e.target.closest("#filterPanelClear")) { resetFilterState(); haptic("light"); reloadGrid(); return; }
    if (e.target.closest("[data-more-themes]")) { openThemePicker(); return; }
    const btn = e.target.closest(".sheet-facet [data-fval]");
    if (!btn) return;
    const group = btn.closest(".sheet-facet");
    const on = btn.getAttribute("aria-pressed") !== "true";
    group.querySelectorAll("[data-fval]").forEach((x) => x.setAttribute("aria-pressed", String(x === btn && on)));
    haptic("light");
    apply();
  });
  let timer = null;
  panel.addEventListener("input", (e) => {
    if (!e.target.matches("[data-range]")) return;
    clearTimeout(timer);
    timer = setTimeout(apply, 600);
  });
}

export function renderPile() {
  const photoNeedsSetup = photoScanNeedsSetup();
  $("#root").innerHTML = `
    <main class="bv-page no-nav scan-page bv-pile">
      ${kitTopbar({ title: t("bvAdd.scanASet"), sub: t("bvAdd.pileSub"), back: "history" })}
      <section class="bv-group scan-choice" aria-labelledby="scanChoiceTitle">
        <h2 class="bv-h2" id="scanChoiceTitle">${escapeHtml(t("dp.pointAt"))}</h2>
        <div class="bv-group__box scan-method-list" role="group" aria-label="${escapeHtml(t("bvAdd.scanMode"))}">
          <button type="button" class="bv-row scan-method" id="pileScanBarcode">${kitIcon("scan", { size: 22 })}<span class="bv-row__text scan-method-copy"><span class="bv-row__title">${escapeHtml(t("bvAdd.modeBarcode"))}</span><span class="bv-row__sub">${escapeHtml(t("dp.tileBarcode"))}</span></span><span class="bv-row__trail scan-method-arrow" aria-hidden="true">${kitIcon("chev", { size: 20 })}</span></button>
          <button type="button" class="bv-row scan-method${photoNeedsSetup ? " needs-setup" : ""}" id="pileScanPhoto"${photoNeedsSetup ? ' aria-describedby="photoScanAvailability"' : ""}>${kitIcon("camera", { size: 22 })}<span class="bv-row__text scan-method-copy"><span class="bv-row__title">${escapeHtml(t("bvAdd.modePhoto"))}</span><span class="bv-row__sub" id="photoScanAvailability">${escapeHtml(t(photoNeedsSetup ? "bvAdd.photoNeedsSetup" : "dp.tilePhoto"))}</span></span><span class="bv-row__trail scan-method-arrow" aria-hidden="true">${kitIcon("chev", { size: 20 })}</span></button>
          ${SHELF_SCAN_ENABLED ? `<button type="button" class="bv-row scan-method" id="pileScanShelf"${photoNeedsSetup ? ' aria-describedby="photoScanAvailability"' : ""}>${kitIcon("grid", { size: 22 })}<span class="bv-row__text scan-method-copy"><span class="bv-row__title">${escapeHtml(t("bvAdd.modeShelf"))}</span><span class="bv-row__sub">${escapeHtml(t("dp.tileShelf"))}</span></span><span class="bv-row__trail scan-method-arrow" aria-hidden="true">${kitIcon("chev", { size: 20 })}</span></button>` : ""}
        </div>
        <p class="dp-quota" id="scanQuotaLine" hidden></p>
      </section>
      <form class="bv-card bv-form" id="pileManualForm" novalidate>
        ${kitField({ id: "pileManualInput", name: "set_identifier", label: t("bvAdd.typeLabel"), placeholder: t("bvAdd.typePlaceholder"), mono: true, inputmode: "search", autocomplete: "off", attrs: { spellcheck: "false" } })}
        <p class="bv-field__error scan-manual-error" id="pileManualError" role="status" aria-live="polite"></p>
        <button id="pileManualSubmit" class="bv-btn bv-btn--primary bv-btn--full" type="submit" aria-label="${escapeHtml(t("bvAdd.lookUpSet"))}">${kitIcon("search", { size: 20 })}<span>${escapeHtml(t("bvAdd.lookUp"))}</span></button>
      </form>
      <p class="bv-foot scan-privacy-note">${escapeHtml(t(photoNeedsSetup ? "bvAdd.pilePrivacyGuest" : "bvAdd.pilePrivacy"))}</p>
    </main>`;

  // How many photo and shelf scans are left (signed-in members only).
  if (getSessionUserId() && !isGuestMode()) {
    api("/api/scan/quota", { retry: false }).then((q) => {
      const line = $("#scanQuotaLine");
      if (!line || !q?.photo || !q?.shelf) return;
      line.textContent = t(q.shelf.period === "month" ? "dp.quotaMonth" : "dp.quotaDay", { photo: q.photo.remaining, shelf: q.shelf.remaining });
      line.hidden = false;
    }).catch(() => {});
  }
  $("#pileScanBarcode")?.addEventListener("click", () => openScan("barcode"));
  $("#pileScanPhoto")?.addEventListener("click", () => openScan("image"));
  $("#pileScanShelf")?.addEventListener("click", () => openScan("image", { shelf: true }));
  $("#pileManualForm")?.addEventListener("submit", async (event) => {
    event.preventDefault();
    const input = $("#pileManualInput");
    const submit = $("#pileManualSubmit");
    const error = $("#pileManualError");
    if (error) error.textContent = "";
    if (submit) submit.disabled = true;
    try {
      await lookupScanInput(input?.value || "");
    } catch (e) {
      if (error) error.textContent = e.message || t("bvAdd.typeInvalid");
      input?.focus();
    } finally {
      if (submit) submit.disabled = false;
    }
  });

  // Launcher / PWA shortcut (#/pile?scan=barcode|photo|shelf): open that mode
  // straight away, once. The query is dropped first so Back lands on the
  // picker, and the button click keeps the same setup gating as a tap.
  const intent = scanIntentFromHash(location.hash);
  if (intent) {
    history.replaceState(null, "", `${location.pathname}${location.search}#/pile`);
    ({ barcode: $("#pileScanBarcode"), photo: $("#pileScanPhoto"), shelf: $("#pileScanShelf") || $("#pileScanPhoto") })[intent]?.click();
  }
}

// Quick-chip themes: lead with collector/investment-relevant themes. The
// /api/themes list is ordered by raw SKU count, which surfaces Gear/Books/
// Duplo/Educational (high volume, low interest). Curated names (exact DB
// strings) are filtered to those actually present, then padded from the
// count-ordered list so the row always fills 8.
const POPULAR_THEMES = [
  'Star Wars', 'Icons', 'Technic', 'Modular Buildings', 'City',
  'Architecture', 'LEGO Ideas and CUUSOO', 'Creator', 'Ninjago',
  'Harry Potter', 'Marvel Super Heroes', 'Minecraft', 'Friends',
];
function popularThemes(all, n = 8) {
  const present = new Set(all);
  const picked = POPULAR_THEMES.filter(t => present.has(t));
  for (const t of all) { if (picked.length >= n) break; if (!picked.includes(t)) picked.push(t); }
  return picked.slice(0, n);
}


function sourceCueHTML(s) { return trustBadgeHTML(s, { compact: true }); }

// DEAL / STRONG BUY cue from the authoritative deal signal (computed in
// enrichSetRecord, already source-anonymized). Only 'buy' is surfaced in the
// catalog — that's what deal-hunters scan for. overlay = absolute corner badge
// for the grid image; otherwise an inline meta badge for the compact list.
function dealTagHTML(s, { overlay = false } = {}) {
  if (s.deal_signal !== 'buy') return '';
  const pct = s.deal_discount_pct ? `-${Math.round(s.deal_discount_pct)}%` : '';
  const txt = s.deal_strong ? t('card.strongBuy', { pct }).trim() : t('card.deal', { pct }).trim();
  return overlay
    ? `<span class="deal-tag-overlay price-cue" style="position:absolute;bottom:8px;left:8px;background:var(--up);color:#fff;font-family:var(--mono);font-size:9px;font-weight:800;letter-spacing:.04em;border-radius:4px;padding:2px 6px;z-index:2;">${txt}</span>`
    : `<span class="badge price-cue" style="background:var(--up);color:#fff;font-size:9px;font-weight:800;letter-spacing:.03em;border-radius:4px;padding:1px 5px;margin-left:4px;">${txt}</span>`;
}

// $/piece value cue: tinted when >=25% off the formula baseline either way.
function pppBadgeHTML(s) {
  const r = pricePerPiece(s);
  if (!r) return "";
  const color = r.delta <= -0.25 ? "var(--up)" : r.delta >= 0.25 ? "var(--down)" : "var(--ink-mute)";
  return `<span class="ppp-badge" style="color:${color};">${t('card.perPiece', { price: fmtMoney(r.ppp) })}</span>`;
}

// Owned if the API flagged it OR it's in the client-side owned set (kept fresh
// as the user adds sets, so the catalog reflects the vault without a reload).
function isOwnedSet(s) {
  return !!s.owned || state.ownedSetNums.has(s.set_num);
}


