import { syncCollectorChrome, rememberCollectorScroll, restoreCollectorScroll, resetPageFab } from './components/collector-shell.js';
import { $, $$, prefersReducedMotion, advisorEnabled, track, escapeHtml } from './utils.js';
import { state } from './state.js';
import { api } from './api.js';
import { t } from './lib/i18n.js';
import { icon as kitIcon, btn as kitBtn } from './ui/kit.js';
import { routeMetaFor, allowedInKidsMode } from './route-meta.js';
import { getModePref } from './theme.js';
import { SWAPS_ENABLED } from './lib/swaps-feature.js';
// View modules load on demand via dynamic import() in the route dispatch below,
// so the initial bundle no longer eagerly pulls every page's code up front.
// Each view is still pre-cached by the service worker (STATIC_ASSETS) so offline
// navigation resolves the import from cache. import() memoizes per module, so
// revisiting a route doesn't re-fetch or re-evaluate it.
import { hideSheet } from './components/sheet.js';
import { closeScan } from './components/scanner-lazy.js';
import { cancelActiveStream } from './components/advisor-lazy.js';
import { skelCardList, skelDetail, skelPage } from './components/skeleton.js';
import { syncListPane } from './lib/list-detail.js';

// Navigations run as soon as they are asked for. They used to queue behind
// the current render, so on a slow network a tap on another tab waited for
// the previous page's fetch to finish. A render that completes after a newer
// one did may have painted the old screen over it: re-run the current route.
let _routeGen = 0;
let _completedGen = 0;
let _routeQueued = false;
const SKELETON_DELAY_MS = 180;
const LEAVING = 'data-bv-leaving';

export { routeMetaFor };

export async function route() {
  const gen = ++_routeGen;
  try {
    await _routeImpl(gen);
  } finally {
    const superseded = gen < _completedGen;
    if (!superseded) {
      _completedGen = gen;
      // Large screens keep the list beside a set page; the card→detail morph
      // waits for this signal before animating to the new page.
      try { syncListPane(location.hash); } catch { /* layout nicety only */ }
      window.dispatchEvent(new Event('bv:routed'));
    }
    if (superseded || _routeQueued) { _routeQueued = false; route(); }
  }
}

async function _routeImpl(gen) {
  // Close a sheet first: while one is open the page is pinned (position:fixed)
  // and window.scrollY reads 0, so a link inside a sheet (Vault ⋯ → Advisor)
  // used to remember the top of the page instead of where the user was.
  hideSheet();
  rememberCollectorScroll();
  resetPageFab();
  closeScan();
  cancelActiveStream();
  // Strip query params from the fragment (e.g. #/me?google_sync=success → /me).
  // Views that need the query string read location.hash directly.
  let hash = (location.hash.replace("#", "") || "/").split("?")[0];
  if (hash === "/blind") { redirect("#/minifigs"); return; }
  // Swaps are switched off (lib/swaps-feature.js): old links and swap push
  // notifications land on Me instead of a screen whose API refuses every call.
  if (!SWAPS_ENABLED && hash === "/swaps") { redirect("#/me"); return; }
  const meta = routeMetaFor(hash);
  if (meta.key === 'minifigs' && new URLSearchParams(location.hash.split('?')[1] || '').get('owned') === '0') { meta.nav = '/add'; meta.scanFab = false; }
  document.body.dataset.route = meta.key;
  $("#advisorDrawer")?.classList.remove("open");
  document.body.classList.remove("advisor-open");
  document.body.style.overflow = "";

  // Apply route-owned chrome before any early return. Login used to return
  // before this block, leaving the Advisor FAB from the previous screen visible.
  const nav = document.getElementById("nav");
  if (nav) nav.style.display = "";
  const fab = document.getElementById("advisorFab");
  if (fab) fab.style.display = (meta.fab && advisorEnabled()) ? "flex" : "none";
  $$("#nav .nav-tab").forEach(t => {
    t.classList.toggle("active", t.dataset.route === meta.nav);
  });

  syncCollectorChrome(meta);

  // Login is optional; guests can use the app with local-only data.
  if (hash === "/login") {
    const { renderLogin } = await import('./views/login.js');
    await withViewTransition(() => renderLogin());
    return;
  }

  // Paint before profile loading and lazy view-module imports. This matters on
  // Android process restarts, where both can otherwise leave a blank canvas.
  // A revisit usually paints from memory within a frame, so while a page is on
  // screen the skeleton waits a beat and only goes up if the next view hasn't
  // painted by then — wiping to a skeleton on every tap made each visit look
  // like a cold load.
  // The outgoing page carries a marker that any repaint drops — replaced
  // outright, or morphed by mount(), which syncs attributes to the new markup.
  let skeletonTimer = null;
  if (!hasCachedView(hash)) {
    const root = $("#root");
    const shown = root?.firstElementChild || null;
    const paintSkeleton = () => {
      if (!root) return;
      if (shown && (root.firstElementChild !== shown || !shown.hasAttribute(LEAVING))) return; // the view painted
      showNavProgress();
      root.innerHTML = hash.startsWith('/set/')
        ? skelDetail()
        : skelPage(skelCardList(hash === '/build' || hash === '/leaderboard' ? 6 : 4));
    };
    if (root && shown?.matches?.('main, .page')) {
      shown.setAttribute(LEAVING, '');
      skeletonTimer = setTimeout(paintSkeleton, SKELETON_DELAY_MS);
    } else paintSkeleton();
  }

  if (!state.me) {
    try {
      state.me = await api("/api/me");
      // AI trial countdown nudge (last 3 days / just ended), at most once a day.
      const loadedMe = state.me;
      if (getModePref() !== "kids") import('./components/byok-sheet.js').then(m => m.maybeRemindAiTrial(loadedMe)).catch(() => {});
    } catch (e) {
      console.error("Failed to load user profile", e);
      state.me = { display_name: "Guest Collector", handle: null, notify_price_drops: true, currency: "USD", is_guest: true, portfolio_stats: {} };
    }
  }

  // Kids Mode is a locked, price-free sandbox: only the kids home, badges,
  // catalog and scan are reachable. Any other route (incl. "/", set detail,
  // /me, wishlist, leaderboard) bounces back to the kids home.
  if (getModePref() === "kids" && !allowedInKidsMode(hash)) {
    redirect("#/kids"); return;
  }

  if (hash !== "/" && hash !== "") {
    if (state.selectionMode) {
      state.selectionMode = false;
      state.selectedSets.clear();
      document.body.classList.remove("selection-mode");
      $("#selectionBar")?.remove();
    }
  }

  const render = async () => {
    if (hash === "/" || hash === "") await (await import('./views/portfolio.js')).renderPortfolio();
    else if (hash === "/add") await (await import('./views/catalog.js')).renderAdd();
    else if (hash === "/pile") (await import('./views/catalog.js')).renderPile();
    else if (hash === "/minifigs") await (await import('./views/minifigs.js')).renderBlind();
    else if (hash === "/build") await (await import('./views/build.js')).renderBuild();
    else if (hash === "/me") await (await import('./views/me.js')).renderMe();
    else if (hash === "/me/integrations") await (await import('./views/me-integrations.js')).renderMeIntegrations();
    else if (hash === "/me/data") await (await import('./views/me-data.js')).renderMeData();
    else if (hash === "/me/contributions") await (await import('./views/me-contributions.js')).renderMeContributions();
    else if (hash === "/me/admin") await (await import('./views/me-admin.js')).renderMeAdmin();
    else if (hash === "/wishlist") await (await import('./views/portfolio-wishlist.js')).renderWishlist();
    else if (hash === "/room") await (await import('./views/collection-room.js')).renderCollectionRoom();
    else if (hash === "/collections") await (await import('./views/subcollections.js')).renderSubcollections();
    else if (hash === "/game") await (await import('./views/game.js')).renderGame();
    // 2026 redesign screens.
    else if (hash === "/changes") await (await import('./views/changes.js')).renderChanges();
    else if (hash === "/insights") await (await import('./views/insights.js')).renderInsights();
    else if (hash === "/retiring") await (await import('./views/retiring.js')).renderRetiring();
    else if (hash === "/upcoming") await (await import('./views/upcoming.js')).renderUpcoming();
    else if (hash === "/me/notifications") await (await import('./views/me-notifications.js')).renderMeNotifications();
    else if (hash === "/me/insurance") await (await import('./views/me-insurance.js')).renderMeInsurance();
    else if (hash === "/me/sales") await (await import('./views/me-sales.js')).renderMeSales();
    else if (hash === "/family") await (await import('./views/family.js')).renderFamily();
    else if (hash === "/swaps") await (await import('./views/swaps.js')).renderSwaps();
    else if (hash === "/lot") await (await import('./views/lot.js')).renderLot();
    else if (hash === "/quests") await (await import('./views/quests.js')).renderQuests();
    else if (hash === "/promos") await (await import('./views/promotions.js')).renderPromotions();
    else if (hash === "/pro") await (await import('./views/pro.js')).renderPro();
    else if (hash === "/wrapped") await (await import('./views/wrapped.js')).renderWrapped();
    else if (hash === "/advisor") await (await import('./views/advisor-page.js')).renderAdvisorPage();
    else if (hash === "/welcome" || hash.startsWith("/welcome/")) await (await import('./views/welcome.js')).renderWelcome(hash.split("/")[2] || "");
    else if (hash === "/leaderboard") await (await import('./views/portfolio-social.js')).renderLeaderboard();
    else if (hash.startsWith("/set/")) {
      const parts = hash.split("/");
      const setNum = decodeURIComponent(parts[2]);
      state.detail.tab = parts[3] || "info";
      await (await import('./views/portfolio-detail.js')).renderSetDetail(setNum);
    } else if (hash.startsWith("/u/")) {
      const handle = hash.slice(3);
      await (await import('./views/portfolio-social.js')).renderPublicProfile(handle);
    } else if (hash === "/kids") {
      await (await import('./views/kids.js')).renderKidsHome();
    } else if (hash === "/kids/badges") {
      await (await import('./views/kids.js')).renderKidsBadges();
    } else if (hash.startsWith("/kids/set/")) {
      await (await import('./views/kids.js')).renderKidsSet(decodeURIComponent(hash.split("/")[3] || ""));
    } else {
      const root = $("#root");
      if (root) root.innerHTML = notFoundHTML();
      document.title = [t('bvFirst.notFoundTitle'), 'BricksVault'].join(' · ');
    }
  };

  try {
    const cached = hasCachedView(hash);
    await withViewTransition(() => render());
    clearTimeout(skeletonTimer);
    hideNavProgress();
    if (!cached) {
      document.querySelector('#root .page')?.setAttribute('data-fresh', '1');
    }
  } catch (e) {
    clearTimeout(skeletonTimer);
    hideNavProgress();
    if (e && e.__redirect) return;
    const root = $("#root");
    if (root) {
      root.innerHTML = errorStateHTML();
      $("#errorRetry")?.addEventListener("click", () => route());
    }
  }
  // A newer navigation owns the chrome and scroll position now.
  if (gen !== _routeGen) return;
  $("#root")?.firstElementChild?.removeAttribute(LEAVING);
  // renderLogin adds this to drop the reserved bottom-nav space; any route
  // that renders with the nav visible must restore it.
  if (!location.hash.startsWith("#/login")) document.body.classList.remove("nav-hidden");
  track("route_view", routeMetaFor(hash).key, 0.1);
  syncCollectorChrome(meta);
  restoreCollectorScroll(hash);
}

// A bounce (legacy alias, a route Kids Mode can't show) swaps the current
// entry rather than adding one: back from the target used to land on the
// bounced route and bounce straight forward again.
function redirect(hash) {
  history.replaceState(null, '', hash);
  _routeQueued = true;
}

// Navigate + render deterministically. Unlike assigning `location.hash`
// (which only re-renders if the browser fires `hashchange`), this always
// drives a single route() — critical for auth transitions (login/logout)
// where the view must refresh immediately regardless of hashchange timing.
export function go(hash) {
  if (location.hash !== hash) {
    history.pushState(null, '', hash);
  }
  route();
}

export function showNavProgress() {
  const el = document.getElementById('navProgress');
  if (el) {
    el.classList.remove('done');
    el.style.width = '0';
    el.offsetWidth;
    el.classList.add('loading');
  }
}

export function hideNavProgress() {
  const el = document.getElementById('navProgress');
  if (el) {
    el.classList.remove('loading');
    el.classList.add('done');
    setTimeout(() => { el.classList.remove('done'); }, 500);
  }
}

export function hasCachedView(hash) {
  if (hash === "/" || hash === "") return !!state.portfolio;
  if (hash === "/add") return state.catalog.items.length > 0;
  if (hash === "/minifigs") return state.blind.items.length > 0;
  return false;
}

export async function withViewTransition(fn) {
  await fn();
  if (prefersReducedMotion()) return;
  const root = document.getElementById('root');
  if (!root) return;
  root.classList.remove('route-fade');
  void root.offsetWidth;
  root.classList.add('route-fade');
}

// Canvas: ErrorState. Honest and actionable: what failed, that nothing was
// lost, and a Retry that re-runs the route.
export function errorStateHTML() {
  return `<main class="bv-page bv-state" aria-labelledby="errorTitle">
      <section class="bv-empty" role="alert">
        <div class="bv-empty__art">${kitIcon('cloudOff')}</div>
        <h2 id="errorTitle">${escapeHtml(t('bvFirst.errorTitle'))}</h2>
        <p>${escapeHtml(t('bvFirst.errorBody'))}</p>
        <div class="bv-empty__actions">${kitBtn(t('bvFirst.retry'), { id: 'errorRetry', icon: 'refresh' })}${kitBtn(t('bvFirst.goVault'), { href: '#/', kind: 'text' })}</div>
      </section>
    </main>`;
}

// Unknown hash: say so plainly and offer the two places people usually meant.
export function notFoundHTML() {
  return `<main class="bv-page bv-state" aria-labelledby="notFoundTitle">
      <section class="bv-empty" role="status">
        <div class="bv-empty__art">${kitIcon('search')}</div>
        <h1 id="notFoundTitle">${escapeHtml(t('bvFirst.notFoundTitle'))}</h1>
        <p>${escapeHtml(t('bvFirst.notFoundBody'))}</p>
        <div class="bv-empty__actions">${kitBtn(t('bvFirst.goVault'), { href: '#/' })}${kitBtn(t('bvFirst.browseCatalog'), { href: '#/add', kind: 'tonal' })}</div>
      </section>
    </main>`;
}
