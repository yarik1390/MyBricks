import { $, $$, haptic, toast, fetchExchangeRates, hasCachedExchangeRates, bvIDB, installImageFallback, track } from './utils.js';
import { state, invalidatePortfolio } from './state.js';
import { nextOfflineBannerState, shouldUseKeyboardShell } from './lib/pure-core.js';
import { loadSession, saveSession, setSupabaseConfig, drainOutbox, getSessionOwnerSnapshot, snapshotGuestVault, migrateGuestVault, isGuestMode, backfillGuestVault, stashRecoveryGrant, sbExchangeCode } from './api.js';
import { I } from './icons.js';
import { icon as kitIcon } from './ui/kit.js';
import { paintNavBadges } from './components/collector-shell.js';
import { route } from './router.js';
import { installNavHistory, canGoBackInApp } from './lib/nav-history.js';
import { installNavDirection, backDragStart, backDragMove, backDragEnd, BACK_COMMIT_PX } from './lib/motion.js';
import { getThemePref, applyTheme, getModePref, applyMode } from './theme.js';
import { initLocale, t as translate, tPlural, onLocaleChange, applyUiDictionary, startAutoTranslate } from './lib/i18n.js';
import { toggleAdvisor } from './components/advisor-lazy.js';
import { openScan, closeScan, capturePhoto } from './components/scanner-lazy.js';
import { installMethodologySheet } from './components/methodology.js';
import { closeNativeAuthBrowser, getCapacitorPlugin, isNativeCapacitor, nativeOAuthCallbackFromWebBridge, oauthHashFromCallbackUrl } from './lib/native-auth.js';
import { deepLinkHash } from './lib/deep-links.js';
import { installDesktop } from './lib/desktop.js';
import { installPasswordToggles } from './lib/password-toggle.js';

// Number history entries before anything pushes or replaces one (OAuth
// cleanup, the first route) so back arrows know what is behind them.
installNavHistory();
// Registered before the router's own hashchange listener so each page change
// is tagged with its direction (deeper, back, sideways between tabs) first.
installNavDirection();
// onboarding (welcome carousel) is lazy-loaded at the end of boot (see below).

// The visible button is the sole keyboard stop; its click forwards to a native
// file input. The transparent input remains over it for direct pointer picking.
document.addEventListener('click', (event) => {
  const control = event.target instanceof Element
    ? event.target.closest('.csv-file-label[data-file-picker]')
    : null;
  if (!control) return;
  document.getElementById(control.dataset.fileInput || '')?.click();
});

// Setup gestures: swipe-back
// Overlays and the walkable room own touch gestures. Looking around from the
// room's left edge must never trigger swipe-back navigation.
function overlayOpen() {
  const b = document.body.classList;
  return b.contains("sheet-open") || b.contains("scan-active") || b.contains("app-locked")
    || document.body.dataset.route === "collection-room"
    || $("#scanOverlay")?.classList.contains("open");
}
// A touch that starts inside a sideways scroller (chip rows, rails) is that
// row's own swipe, never a back gesture.
function inSidewaysScroller(el) {
  for (let n = el instanceof Element ? el : null; n && n !== document.body; n = n.parentElement) {
    if (n.scrollWidth > n.clientWidth + 1 && /(auto|scroll)/.test(getComputedStyle(n).overflowX)) return true;
  }
  return false;
}
function setupGestures() {
  // swipe-back from left edge (disabled while an overlay owns the gesture, so
  // dragging a sheet near the edge can't navigate back underneath it, and for
  // swipes that start on a sideways-scrolling row such as the theme chips).
  let edgeTouch = null;
  const onMove = e => {
    if (!edgeTouch) return;
    const touch = Array.from(e.touches).find(t => t.identifier === edgeTouch.id);
    if (e.touches.length !== 1 || !touch || overlayOpen()
      || Math.abs(touch.clientY - edgeTouch.y) > Math.max(12, Math.abs(touch.clientX - edgeTouch.x))) {
      if (edgeTouch.follow === 1) backDragEnd(false);
      edgeTouch = null;
    } else if (touch.clientX - edgeTouch.x > 12 && e.cancelable) {
      // Claim only a recognized horizontal swipe, never a tap or vertical drag.
      e.preventDefault();
      // The page follows the finger when there is a screen to go back to.
      if (!edgeTouch.follow && canGoBackInApp()) edgeTouch.follow = backDragStart() ? 1 : -1;
      if (edgeTouch.follow === 1) backDragMove(touch.clientX - edgeTouch.x, () => haptic("light"));
    }
  };
  const onCancel = () => { if (edgeTouch?.follow === 1) backDragEnd(false); edgeTouch = null; };
  const onEnd = e => {
    const start = edgeTouch;
    edgeTouch = null;
    const following = start?.follow === 1;
    if (!start || e.touches.length || overlayOpen()) { if (following) backDragEnd(false); return; }
    const touch = Array.from(e.changedTouches).find(t => t.identifier === start.id);
    if (!touch) { if (following) backDragEnd(false); return; }
    const dx = touch.clientX - start.x;
    // With the page under the finger, going back needs a deliberate pull;
    // letting go early springs the page back (the swipe can be cancelled).
    if (following) { backDragEnd(dx > BACK_COMMIT_PX && canGoBackInApp(), () => history.back()); return; }
    if (dx > 60 && dx > Math.abs(touch.clientY - start.y) && canGoBackInApp()) history.back();
  };
  document.addEventListener("touchstart", e => {
    const touch = e.touches[0];
    edgeTouch = e.touches.length === 1 && touch.clientX < 44 && !overlayOpen() && !inSidewaysScroller(e.target)
      ? { id: touch.identifier, x: touch.clientX, y: touch.clientY }
      : null;
    // A touch keeps targeting the element it began on. If a repaint removes
    // that element mid-swipe (a skeleton swapped for the page), its later
    // events never bubble to document — listen on it directly too.
    const origin = e.target;
    if (edgeTouch && origin?.addEventListener && origin !== document) {
      const opts = { passive: true, once: true };
      origin.addEventListener("touchmove", onMove, { passive: false });
      origin.addEventListener("touchcancel", () => { origin.removeEventListener("touchmove", onMove); onCancel(); }, opts);
      origin.addEventListener("touchend", (ev) => { origin.removeEventListener("touchmove", onMove); if (!origin.isConnected) onEnd(ev); }, opts);
    }
  }, { passive: true });
  document.addEventListener("touchmove", onMove, { passive: false });
  document.addEventListener("touchcancel", onCancel, { passive: true });
  document.addEventListener("touchend", onEnd, { passive: true });
}

// Hide the advisor FAB while scrolling down, reveal on scroll-up. The FAB used
// to float permanently over content (e.g. the More Prices badge on set detail);
// this keeps it reachable without it covering what the user is reading.
function setupFabScrollAwareness() {
  const fab = document.getElementById("advisorFab");
  if (!fab) return;
  let lastY = window.scrollY;
  let ticking = false;
  const update = () => {
    ticking = false;
    const y = window.scrollY;
    const dy = y - lastY;
    // Only react to meaningful movement — tiny jitter (momentum, rubber-band)
    // must not flap the button. Never hide near the top or while an overlay
    // owns the screen (the sheet-open rule already hides it there).
    if (Math.abs(dy) > 12) {
      fab.classList.toggle("fab-hidden", dy > 0 && y > 120);
      lastY = y;
    } else if (y < 120) {
      fab.classList.remove("fab-hidden");
    }
  };
  document.addEventListener("scroll", () => {
    if (!ticking) { ticking = true; requestAnimationFrame(update); }
  }, { passive: true });
  // A route change repaints from the top — always bring the FAB back.
  window.addEventListener("hashchange", () => {
    lastY = window.scrollY;
    fab.classList.remove("fab-hidden");
  });
}

// Hydrate from IndexedDB
async function hydrateFromIDB() {
  const MAX_AGE = 604_800_000; // 7 days — show last-known data offline; online stale-while-revalidate keeps it fresh
  const now = Date.now();
  const owner = getSessionOwnerSnapshot();
  const currentUid = owner.userId;
  if (!currentUid) return;
  try {
    const [p, c, b, h, w] = await Promise.all([
      bvIDB.get('portfolio'), bvIDB.get('catalog'), bvIDB.get('blind'),
      bvIDB.get('history'), bvIDB.get('wishlist'),
    ]);
    const latest = getSessionOwnerSnapshot();
    if (latest.userId !== currentUid || latest.generation !== owner.generation) return;
    if (p?.ts && now - p.ts < MAX_AGE && p.userId === currentUid) state.portfolio = p.data;
    if (c?.ts && now - c.ts < MAX_AGE && c.data?.items?.length && c.userId === currentUid) {
      Object.assign(state.catalog, c.data);
      state.catalog._stale = true;
    }
    if (b?.ts && now - b.ts < MAX_AGE && b.data?.items?.length && b.userId === currentUid) {
      Object.assign(state.blind, b.data);
      state.blind._stale = true;
    }
    if (h?.ts && now - h.ts < MAX_AGE && h.userId === currentUid && Array.isArray(h.data)) {
      state.portfolioHistory = h.data;
    }
    if (w?.ts && now - w.ts < MAX_AGE && w.userId === currentUid && w.data) {
      state.wishlist = w.data.wishlist || [];
      state.wishlistAlerts = w.data.alerts || [];
      state.wishlistLoadedAt = w.ts; // a known (possibly empty) list: no skeleton
    }
  } catch {}
}

// Set photos are layered over a brick-tile placeholder. The CSS only reveals the
// photo (hiding the tile and making the frame transparent) once `.photo-loaded`
// is on the container — and the CSP (`script-src 'self'`) forbids inline
// onload/onerror attributes. So wire load/error here via capture-phase
// delegation (these events don't bubble). Registered before the first route()
// so it catches every set photo, including cache-fast loads.
function setupImageHydration() {
  document.addEventListener("load", (e) => {
    const img = e.target;
    if (img instanceof HTMLImageElement && (img.classList.contains("set-photo") || img.classList.contains("fig-photo"))) {
      // A 1×1 (or 0×0) "photo" is the Worker image-proxy's definitive-miss
      // placeholder GIF — treat it as dead so the mystery-minifig avatar /
      // brick-tile underneath stays visible instead of an empty frame.
      if ((img.naturalWidth || 0) <= 2) {
        img.remove();
        return;
      }
      img.parentElement?.classList.add("photo-loaded");
    }
  }, true);
  // A photo already in the memory cache is complete the moment its element is
  // created, but its load event only fires a task later — so every revisit
  // flashed the brick placeholder behind it. Mark those frames before paint.
  const PHOTO = "img.set-photo, img.fig-photo";
  const markIfComplete = (img) => {
    if (img.complete && (img.naturalWidth || 0) > 2) img.parentElement?.classList.add("photo-loaded");
  };
  new MutationObserver((records) => {
    for (const record of records) {
      for (const node of record.addedNodes) {
        if (!(node instanceof Element)) continue;
        if (node.matches(PHOTO)) markIfComplete(node);
        else if (node.firstElementChild) node.querySelectorAll(PHOTO).forEach(markIfComplete);
      }
    }
  }).observe(document.body, { childList: true, subtree: true });
  document.addEventListener("error", (e) => {
    const img = e.target;
    if (!(img instanceof HTMLImageElement)) return;
    // installImageFallback runs first and may have just swapped the failed
    // transformations URL for the Worker proxy or source CDN. Keep the element
    // alive until that retry succeeds or reaches the final `failed` stage.
    if (img.dataset.imgFb === "worker" || img.dataset.imgFb === "cdn") return;
    if (img.classList.contains("set-photo")) {
      // Drop the broken photo so the brick-tile placeholder shows through
      // instead of a broken-image glyph.
      img.remove();
    }
    if (img.classList.contains("fig-photo")) {
      img.remove();
    }
  }, true);
}

// When Android opens the software keyboard, fixed bottom controls otherwise
// remain pinned above it and cover the focused field. Collapse that shell while
// editing, then restore it as soon as focus leaves the control.
function setupKeyboardAwareShell() {
  const editableSelector = 'input:not([type="checkbox"]):not([type="radio"]):not([type="file"]), textarea, select, [contenteditable="true"]';
  const isEditable = (el) => el instanceof Element && el.matches(editableSelector);
  const compactLayout = () => window.matchMedia?.('(max-width: 700px), (pointer: coarse)')?.matches ?? false;

  const update = () => {
    const active = document.activeElement;
    const viewportHeight = window.visualViewport?.height ?? window.innerHeight;
    const open = shouldUseKeyboardShell({
      editable: isEditable(active),
      compact: compactLayout(),
      innerHeight: window.innerHeight,
      viewportHeight,
    });
    document.body.classList.toggle('keyboard-open', open);
    if (open) {
      requestAnimationFrame(() => active?.scrollIntoView?.({ block: 'center', inline: 'nearest', behavior: 'smooth' }));
    }
  };

  document.addEventListener('focusin', update);
  document.addEventListener('focusout', () => setTimeout(update, 120));
  window.visualViewport?.addEventListener('resize', update);
  window.visualViewport?.addEventListener('scroll', update);
}

// Detect a Supabase OAuth return in the URL hash (#access_token=...&refresh_token=...
// or #error=...). Returns true if an auth token was consumed. Safe to call on both
// the initial load (DOMContentLoaded) and on later hashchanges — an installed PWA
// can deliver the redirect to a live window without a full reload, which only fires
// hashchange. Idempotent: strips the hash after handling.
// Web Share Target (manifest share_target): another app shared text/a URL into
// BricksVault via GET params on "/". Turn it into a catalog search and clean
// the URL. Runs before the first route() so the shared query lands directly.
function consumeShareTarget() {
  try {
    if (!location.search) return;
    const sp = new URLSearchParams(location.search);
    const shared = sp.get('text') || sp.get('title') || sp.get('url') || '';
    if (!shared) return;
    // Strip URLs — a set number or name is searchable, a link is not.
    const q = shared.replace(/https?:\/\/\S+/g, ' ').trim().slice(0, 80);
    history.replaceState(null, '', location.pathname);
    if (q) location.hash = '#/add?q=' + encodeURIComponent(q);
  } catch { /* never break boot over a malformed share */ }
}

// A sign-in transaction older than this is treated as abandoned: a stale
// redirect callback must not be able to install a session minutes later.
const AUTH_TRANSACTION_TTL_MS = 10 * 60 * 1000;

// Query keys a provider redirect adds; stripped once the callback is handled.
const OAUTH_QUERY_KEYS = ['auth_state', 'code', 'native_oauth', 'error', 'error_description', 'error_code'];

async function consumeOAuthHash() {
  // PKCE returns ?code=…&auth_state=… in the query on the web; the native
  // bridge hands the same pair over in the fragment.
  const query = new URLSearchParams(location.search);
  const hashParams = new URLSearchParams(location.hash.slice(1));
  const queryCallback = query.has('auth_state') && (query.has('code') || query.has('error'));
  if (queryCallback && query.has('error') && !hashParams.has('access_token')) {
    const errorMsg = query.get('error_description')?.replace(/\+/g, ' ') || query.get('error') || "Authentication failed";
    try { sessionStorage.removeItem("bv_pending_signin"); } catch {}
    const clean = new URL(location.href);
    for (const key of OAUTH_QUERY_KEYS) clean.searchParams.delete(key);
    history.replaceState(null, '', clean.pathname + clean.search + location.hash);
    toast(errorMsg, "error");
    return true;
  }
  if (location.hash.includes('access_token=') || hashParams.has('code') || queryCallback) {
    try {
      const hp = hashParams.has('access_token') || hashParams.has('code') ? hashParams : query;
      if (hp.has('access_token') || hp.has('code')) {
        // Password-recovery links arrive from the email with `type=recovery` and no
        // auth_state: this tab never started a sign-in transaction, so the CSRF guard
        // below would refuse them and a user could never reset a password. Do NOT
        // install the grant here — that is exactly the hole the guard closes (a
        // crafted link installing an attacker's session, then uploading the victim's
        // guest vault into it). Park it for an explicit set-password action in the
        // sign-in view instead, and never migrate the guest vault from it.
        if (hp.get('type') === 'recovery') {
          stashRecoveryGrant({
            access_token: hp.get('access_token'),
            refresh_token: hp.get('refresh_token') || null,
            expires_at: Date.now() / 1000 + parseInt(hp.get('expires_in') || '3600'),
            type: 'recovery',
          });
          // Strip the token before routing so it never lingers in the address bar
          // or history, then let the router open the sign-in view.
          history.replaceState(null, '', location.pathname + location.search);
          location.hash = '#/login';
          return true;
        }
        // SECURITY: only accept a token that answers a sign-in THIS tab started.
        // Without this, any crafted link carrying an attacker's access_token signs
        // the visitor into that account and then uploads their guest vault into it
        // (login CSRF -> data exfiltration). A tab that never began a transaction
        // is an unsolicited callback and is discarded without touching the session.
        let pending = null;
        try {
          const raw = sessionStorage.getItem("bv_pending_signin");
          if (raw) {
            const parsed = JSON.parse(raw);
            const age = Date.now() - Number(parsed?.startedAt);
            if (parsed && typeof parsed.nonce === 'string' && /^[a-f0-9]{64}$/.test(parsed.nonce)
                && Number.isFinite(age) && age >= 0 && age < AUTH_TRANSACTION_TTL_MS) pending = parsed;
          }
        } catch {}
        const queryState = new URLSearchParams(location.search).get('auth_state');
        const fragmentState = hp.get('auth_state');
        const callbackState = fragmentState || queryState;
        const conflictingState = fragmentState && queryState && fragmentState !== queryState;
        // A PKCE transaction must come back as a code: tokens in the URL for
        // it mean the redirect did not come from the flow this tab started.
        const tokenForPkce = !!pending?.verifier && hp.has('access_token');
        if (!pending || tokenForPkce || !callbackState || conflictingState || callbackState !== pending.nonce) {
          // Never install credentials that were not returned to the random,
          // transaction-specific redirect URL supplied to the auth server.
          // Remove callback state and tokens even on an unsolicited link.
          const clean = new URL(location.href);
          for (const key of OAUTH_QUERY_KEYS) clean.searchParams.delete(key);
          history.replaceState(null, '', clean.pathname + clean.search);
          return true;
        }
        // Consume the transaction before any await so a replay of the same URL
        // cannot reuse it, and never carry it across a different tab/flow.
        try { sessionStorage.removeItem("bv_pending_signin"); } catch {}
        const clean = new URL(location.href);
        for (const key of OAUTH_QUERY_KEYS) clean.searchParams.delete(key);
        history.replaceState(null, '', clean.pathname + clean.search);
        let oauthSess;
        if (hp.has('code')) {
          if (!pending.verifier) return true;
          try {
            const grant = await sbExchangeCode(hp.get('code'), pending.verifier);
            oauthSess = {
              access_token: grant.access_token,
              refresh_token: grant.refresh_token,
              expires_at: Number(grant.expires_at) || Date.now() / 1000 + Number(grant.expires_in || 3600),
            };
          } catch (e) {
            toast(e?.message || "Authentication failed", "error");
            return true;
          }
        } else {
          oauthSess = {
            access_token: hp.get('access_token'),
            refresh_token: hp.get('refresh_token'),
            expires_at: Date.now() / 1000 + parseInt(hp.get('expires_in') || '3600'),
          };
        }
        let guestSnapshot = snapshotGuestVault();
        try {
          const pendingSnap = JSON.parse(sessionStorage.getItem("bv_pending_guest_migration") || "null");
          if (pendingSnap) guestSnapshot = pendingSnap;
        } catch {}
        saveSession(oauthSess, { preserveGuestFigs: true });
        const migrated = await migrateGuestVault(guestSnapshot);
        try { sessionStorage.removeItem("bv_pending_guest_migration"); } catch {}
        if (migrated.migrated) toast(tPlural('common.localItemsSynced', migrated.migrated), "success");
        if (migrated.errors?.length) {
          // Keep the snapshot so the user can retry from You → Data instead of
          // silently losing whichever local items didn't make it across.
          try { localStorage.setItem("bv_failed_guest_migration", JSON.stringify(migrated.remaining || guestSnapshot)); } catch {}
          toast("Some local items couldn't sync — retry from You → Data", "error");
        }
        // Force a clean slate for the freshly-authenticated account so a prior
        // account's profile/portfolio can never linger in memory (saveSession
        // also clears on user change, but this guards non-reload returns too).
        state.me = null;
        invalidatePortfolio();
        state.portfolioHistory = null;
        history.replaceState(null, '', location.pathname + location.search);
        return true;
      }
    } catch {}
  } else if (location.hash.includes('error=')) {
    try {
      const hp = new URLSearchParams(location.hash.slice(1));
      const errorMsg = hp.get('error_description')?.replace(/\+/g, ' ') || hp.get('error') || "Authentication failed";
      toast(errorMsg, "error");
      history.replaceState(null, '', location.pathname + location.search);
    } catch {}
  }
  return false;
}

let nativeAuthBridgeReady = false;

// Launcher shortcuts and bricksvault.app links land on their hash route
// (#/pile?scan=barcode opens the scanner). A cold launch replaces the entry so
// Back doesn't return to an empty start page.
function openDeepLink(url, { replace = false } = {}) {
  const hash = deepLinkHash(url);
  if (!hash || hash === location.hash) return false;
  if (replace) history.replaceState(null, '', `${location.pathname}${location.search}${hash}`);
  else location.hash = hash;
  return true;
}

async function consumeNativeOAuthCallback(url, { reroute = false } = {}) {
  const hash = oauthHashFromCallbackUrl(url);
  if (!hash) return false;
  try { await closeNativeAuthBrowser(); } catch {}
  history.replaceState(null, '', `${location.pathname}${location.search}${hash}`);
  const consumed = await consumeOAuthHash();
  if (consumed && reroute) await route();
  return consumed;
}

async function setupNativeAuthBridge() {
  if (nativeAuthBridgeReady || !isNativeCapacitor()) return false;
  nativeAuthBridgeReady = true;
  const App = getCapacitorPlugin('App');
  if (!App) return false;
  try {
    App.addListener?.('appUrlOpen', event => {
      consumeNativeOAuthCallback(event?.url, { reroute: true }).then(consumed => {
        // Not a sign-in callback: a launcher shortcut or app link → its route.
        if (!consumed) openDeepLink(event?.url);
      }).catch(err => {
        console.warn('[native-auth] failed to consume OAuth callback:', err);
      });
    });
  } catch (err) {
    console.warn('[native-auth] appUrlOpen listener unavailable:', err);
  }
  try {
    const launch = await App.getLaunchUrl?.();
    if (launch?.url) {
      const consumed = await consumeNativeOAuthCallback(launch.url, { reroute: false });
      if (!consumed) openDeepLink(launch.url, { replace: true });
      return consumed;
    }
  } catch (err) {
    console.warn('[native-auth] launch URL unavailable:', err);
  }
  return false;
}

// Service-worker update prompt: surface a tappable "Update ready" toast instead
// of silently reloading mid-session. Reload only happens after the user opts in.
function showUpdatePrompt(worker) {
  if (!worker || document.getElementById("swUpdateBar")) return;
  const bar = document.createElement("div");
  bar.id = "swUpdateBar";
  bar.setAttribute("role", "status");
  // Sit above the bottom navigation rather than covering page-level header actions.
  bar.className = "sw-update-toast";
  const msg = document.createElement("span");
  msg.textContent = "Update ready";
  const btn = document.createElement("button");
  btn.type = "button";
  btn.textContent = "Refresh";
  btn.className = "sw-update-action";
  btn.addEventListener("click", () => {
    navigator.serviceWorker.addEventListener("controllerchange", () => location.reload(), { once: true });
    try { worker.postMessage("SKIP_WAITING"); } catch {}
    bar.remove();
  });
  bar.append(msg, btn);
  document.body.appendChild(bar);
}

// Client error telemetry: message + source only (no stacks, no user data).
// Every error is sent (sampling at 25% hid most of them), capped per page load
// so an error loop can't flood the endpoint.
let _errorReports = 0;
const reportClientError = (detail) => { if (++_errorReports <= 10) track("client_error", detail); };
window.addEventListener("error", (e) => {
  reportClientError(`${String(e.message || "").slice(0, 80)} @${String(e.filename || "").split("/").pop()}:${e.lineno || 0}`);
});
window.addEventListener("unhandledrejection", (e) => {
  reportClientError(`unhandled: ${String(e.reason?.message || e.reason || "").slice(0, 90)}`);
});

document.addEventListener("DOMContentLoaded", async () => {
  if (isNativeCapacitor()) {
    document.body.classList.add('is-native');
    // CSS-positioned skip links help keyboard users on the PWA, but Android
    // WebView exposes this offscreen link as a zero-sized TalkBack node.
    const skipLink = document.querySelector('.skip-link');
    skipLink?.setAttribute('aria-hidden', 'true');
    skipLink?.setAttribute('tabindex', '-1');
  }
  // Fetch /api/config with a few retries. If it never comes back, the most
  // common cause (the app runs on *.workers.dev) is an ad-blocker / privacy
  // extension or a network blocking the API — surface that honestly instead
  // of letting login fail later with a misleading "Auth not configured" or an
  // "Unexpected end of JSON input" from an empty response.
  // The request starts HERE, before the language and App Lock awaits below,
  // so on a first visit (no cached config) it runs in parallel with them
  // instead of adding a network round trip after them.
  const configUrl = (window.WORKER_BASE || '') + "/api/config";
  const CONFIG_CACHE_KEY = "bv_config_cache";
  const applyCfg = (c) => {
    state.config = c;
    setSupabaseConfig(c.supabase_url || "", c.supabase_anon_key || "");
  };
  const fetchConfig = async (attempts) => {
    for (let attempt = 0; attempt < attempts; attempt++) {
      if (attempt) await new Promise(r => setTimeout(r, 400 * attempt));
      try {
        const res = await fetch(configUrl, { cache: "no-store" });
        if (!res.ok) throw new Error("HTTP " + res.status);
        return await res.json();
      } catch (e) {
        console.warn("[config] attempt " + (attempt + 1) + " failed:", (e && e.message) || e);
      }
    }
    return null;
  };
  const saveCfg = (c) => { try { localStorage.setItem(CONFIG_CACHE_KEY, JSON.stringify(c)); } catch {} };
  let cachedCfg = null;
  try { cachedCfg = JSON.parse(localStorage.getItem(CONFIG_CACHE_KEY) || "null"); } catch {}
  const configFetch = fetchConfig(cachedCfg && cachedCfg.supabase_url ? 1 : 3);

  // Await native App Lock before session restoration or initial routing. The
  // head script has already hidden the body when the lock is enabled.
  const appLockReady = import('./lib/app-lock.js')
    .then(({ initAppLock }) => initAppLock(window))
    .catch((e) => {
      document.documentElement.classList.remove('app-lock-pending');
      console.warn('[app-lock] init failed:', e?.message || e);
    });

  // Resolve the language BEFORE anything renders, so the UI never paints in
  // English and then flips. Non-fatal: a failure here leaves the bundled
  // English catalogue active rather than blocking boot.
  await initLocale().catch((e) => console.warn("[i18n] init failed:", e && e.message));
  // Load the exact-match UI dictionary for the active language and keep it
  // applied as the app re-renders. Non-fatal — no dictionary just means English.
  await applyUiDictionary().catch(() => {});
  startAutoTranslate();
  onLocaleChange(() => applyUiDictionary());
  installMethodologySheet();
  // Native OAuth returns through the allow-listed Pages URL first, then this
  // one-time bridge immediately opens the app callback before Chrome persists a
  // browser-only session.
  const nativeOAuthCallback = nativeOAuthCallbackFromWebBridge(location.href);
  if (nativeOAuthCallback) {
    location.replace(nativeOAuthCallback);
    return;
  }

  await appLockReady;

  // Grid thumbnails route through img.bricksvault.app; if that host fails to
  // load an <img> on a device, transparently fall back to the Worker proxy so
  // cards never sit on bare placeholders.
  installImageFallback(window);

  // Load session and Supabase config before any routing.
  let session = loadSession();
  // The /api/config request already started above (configFetch).
  state.configError = false;
  if (cachedCfg && cachedCfg.supabase_url) {
    // Stale-while-revalidate: boot instantly on the cached copy (config
    // rarely changes) and refresh in the background for the NEXT launch.
    // This removes a full network round trip from every cold start.
    applyCfg(cachedCfg);
    configFetch.then((fresh) => { if (fresh) { saveCfg(fresh); applyCfg(fresh); } });
  } else {
    const cfg = await configFetch;
    if (cfg) {
      saveCfg(cfg);
      applyCfg(cfg);
    } else {
      state.configError = true;
      toast("Can't reach the server — an ad-blocker or privacy extension may be blocking it. Disable it for this site, or try another browser.", "error");
    }
  }

  const consumedNativeOAuth = await setupNativeAuthBridge();
  if (!consumedNativeOAuth) await consumeOAuthHash();
  consumeShareTarget();

  // Nav labels come from the active language. The markup ships English so the
  // shell is readable before this runs (and if i18n ever fails to load).
  const navKeys = { "/": "vault", "/add": "catalog", "/pile": "scan", "/minifigs": "minifigs", "/kids/badges": "badges", "/me": "me", "/wishlist": "wishlist" };
  const paintNavLabels = () => {
    $$("#nav .nav-tab").forEach(tab => {
      const key = navKeys[tab.dataset.route];
      if (!key) return;
      const label = tab.querySelector(".nav-label");
      const collectorKey = { '/add': 'discover', '/me': 'profile', '/wishlist': 'wishlist' }[tab.dataset.route];
      const text = collectorKey ? translate(`collector.${collectorKey}`) : translate(`nav.${key}`);
      if (label) label.textContent = text;
      tab.setAttribute("aria-label", text);
    });
  };
  paintNavLabels();
  paintNavBadges();
  onLocaleChange(() => { paintNavLabels(); paintNavBadges(); });

  // Wire nav icons using icon library
  const kit = (name) => () => kitIcon(name);
  const icons = { "/": kit('vault'), "/add": kit('search'), "/minifigs": I.figure, "/kids/badges": I.star, "/me": kit('user'), "/wishlist": kit('heart') };
  $$("#nav .nav-tab").forEach(t => {
    const r = t.dataset.route;
    const iconFn = icons[r];
    const iconEl = t.querySelector(".nav-icon");
    if (iconFn && iconEl) iconEl.innerHTML = iconFn();
    const orb = t.querySelector(".scan-orb");
    if (orb) orb.innerHTML = I.scan();
    t.addEventListener("click", () => {
      haptic("light");
      if (t.classList.contains("active")) window.scrollTo({ top: 0, behavior: "smooth" });
    });
  });

  $("#advisorFab")?.addEventListener("click", toggleAdvisor);
  // Wide screens: labelled sidebar extras and keyboard shortcuts.
  installDesktop();
  // Eye button on password fields (sign-in, reset, partner logins).
  installPasswordToggles();

  // Re-assert the stored theme (the inline bootstrap set it pre-paint; this
  // wires up meta theme-color + keeps state consistent after hydration).
  applyTheme(getThemePref());
  applyMode(getModePref());

  // OS theme change listener
  if (window.matchMedia) {
    window.matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => {
      if (getThemePref() === "auto") applyTheme("auto");
    });
  }

  // PWA install prompt — preventDefault so we can surface our own install card.
  window.addEventListener("beforeinstallprompt", e => { e.preventDefault(); state.pwa.deferredPrompt = e; });

  // Offline indicator. navigator.onLine is unreliable — a cold page load / PWA
  // launch can momentarily read "offline" while actually connected, and it
  // claims "online" when the API is merely blocked. So we (a) treat a real
  // reachability probe as the source of truth — assuming online until a probe
  // proves otherwise, so a transient navigator.onLine=false at boot can't strand
  // the user — and (b) DEBOUNCE *showing* the banner: a sub-second offline blip
  // (the boot quirk, or a brief flap) must never paint. Clearing is immediate.
  let offlineProbeBusy = false;
  let offlineUiState = "online";
  let offlineShowTimer = null;
  let offlineRetryTimer = null;
  const OFFLINE_GRACE_MS = 1200;
  const OFFLINE_REPROBE_MS = 5000;
  // Decision logic is nextOfflineBannerState() (lib/pure.js, unit-tested); this
  // layer maps the reducer's state onto the grace timer + the body.offline class.
  function dispatchOffline(event) {
    const prev = offlineUiState;
    offlineUiState = nextOfflineBannerState(prev, event);
    if (offlineUiState === "pending" && prev !== "pending") {
      // Debounced show: paint only if still offline when the grace window elapses.
      offlineShowTimer = setTimeout(() => dispatchOffline("grace"), OFFLINE_GRACE_MS);
    } else if (offlineUiState !== "pending" && offlineShowTimer) {
      clearTimeout(offlineShowTimer);
      offlineShowTimer = null;
    }
    document.body.classList.toggle("offline", offlineUiState === "offline");
    const offlineBannerEl = document.getElementById("offlineBanner");
    if (offlineBannerEl) offlineBannerEl.hidden = offlineUiState !== "offline";
    // Presentation only: say when the values are from and what will sync.
    if (offlineUiState === "offline" && prev !== "offline") {
      import('./ui/first-ui.js').then(m => m.paintOfflineBanner()).catch(() => {});
    }
    // Self-heal: while we believe we're offline (or pending), keep re-probing so a
    // transient boot/SW race that stranded the banner recovers on its own — the
    // boot probe is one-shot and only re-checks on the browser "online" event,
    // which never fires when navigator.onLine was already true at a failed probe.
    if (offlineUiState === "online") {
      if (offlineRetryTimer) { clearInterval(offlineRetryTimer); offlineRetryTimer = null; }
      // The window "online" event is the only other drain trigger, and it never
      // fires when connectivity returns without navigator.onLine changing (stalled
      // probe, captive-portal recovery, flaky Android WebView) — so queued writes
      // would otherwise wait for the next launch. drainOutbox() no-ops on an empty
      // queue and holds its own re-entrancy guard.
      if (prev !== "online") drainOutbox().catch(() => {});
    } else if (!offlineRetryTimer) {
      offlineRetryTimer = setInterval(() => refreshOfflineState(), OFFLINE_REPROBE_MS);
    }
  }
  const applyOfflineState = (isOffline) => dispatchOffline(isOffline ? "offline" : "online");
  async function refreshOfflineState() {
    if (offlineProbeBusy) return;
    offlineProbeBusy = true;
    try {
      // Source of truth = the probe, not navigator.onLine. Same-origin
      // /manifest.json is fast and (on first load) not intercepted by the SW.
      let online = true;
      try {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 4000);
        const res = await fetch("/manifest.json?_=" + Date.now(), { cache: "no-store", signal: ctrl.signal });
        clearTimeout(timer);
        online = res.ok;
      } catch { online = false; }
      applyOfflineState(!online);
    } finally {
      offlineProbeBusy = false;
    }
  }
  // Seed from a real connectivity probe — assume online until proven otherwise.
  refreshOfflineState();
  window.addEventListener("online", () => { refreshOfflineState(); drainOutbox(); });
  // A browser-reported disconnect shows the banner (debounced, so a flap that
  // immediately recovers never flashes).
  window.addEventListener("offline", () => applyOfflineState(true));
  // A successful API response is definitive proof of connectivity — clear any
  // banner the one-shot boot probe stranded (e.g. a cold-load SW/network race).
  // An API network-failure triggers a confirming probe rather than showing the
  // banner directly, so a single failed request can't flash it on its own.
  window.addEventListener("bv:api-ok", () => { if (offlineUiState !== "online") applyOfflineState(false); });
  window.addEventListener("bv:api-fail", () => { refreshOfflineState(); });
  // Trial over / post-trial scan limit: offer the free Gemini key sheet.
  window.addEventListener("bv:byok", (event) => {
    const d = event.detail || {};
    import('./components/byok-sheet.js')
      .then(m => m.openByokSheet({ feature: d.feature, ended: d.code === 'byok_required' || d.code === 'byok_suggested' }))
      .catch(() => {});
  });
  // Edits made while already offline land in the outbox — keep the banner's
  // "N changes will sync" count current.
  window.addEventListener("bv:outbox", () => {
    if (offlineUiState === "offline") import('./ui/first-ui.js').then(m => m.paintOfflineBanner()).catch(() => {});
  });

  setupGestures();
  setupFabScrollAwareness();
  setupImageHydration();
  setupKeyboardAwareShell();
  import('./lib/list-detail.js').then(m => m.initListDetail()).catch(() => {});

  if ("serviceWorker" in navigator && !isNativeCapacitor()) {
    navigator.serviceWorker.register("/sw.js")
      .then(reg => {
        reg.update();
        if (reg.waiting && navigator.serviceWorker.controller) showUpdatePrompt(reg.waiting);
        reg.addEventListener("updatefound", () => {
          const nw = reg.installing;
          if (!nw) return;
          nw.addEventListener("statechange", () => {
            if (nw.state === "installed" && navigator.serviceWorker.controller) showUpdatePrompt(nw);
          });
        });
      })
      .catch(() => {});
    // Push notification clicks focus an open window and ask it to navigate.
    navigator.serviceWorker.addEventListener("message", (e) => {
      if (e.data?.type === "navigate" && typeof e.data.url === "string") {
        location.hash = e.data.url.startsWith("#") ? e.data.url : "#/";
      }
    });
  } else if ("serviceWorker" in navigator && isNativeCapacitor()) {
    // The installed app is versioned by Play/App Store and serves assets from
    // its APK bundle. A Web service worker can survive an in-place APK update,
    // show a meaningless "Update ready" prompt, and serve an older shell.
    navigator.serviceWorker.getRegistrations?.()
      .then(registrations => Promise.all(registrations.map(reg => reg.unregister())))
      .catch(() => {});
  }

  // Hydrate in-memory state from IDB so first tab visit is instant.
  if (session) await hydrateFromIDB();

  // Currency rates: a cached copy (even a stale one) is good enough for the
  // first paint; refresh in the background and repaint only if they changed.
  // Only a signed-in first launch with no cached rates waits for the network.
  if (hasCachedExchangeRates()) {
    fetchExchangeRates({ background: true }).then(changed => {
      // Repaint with the fresh rates unless the user is mid-task in an overlay.
      const busy = ['sheet-open', 'scan-active', 'advisor-open', 'selection-mode'].some(c => document.body.classList.contains(c));
      if (changed && !busy) route();
    }).catch(() => {});
  } else if (!session) {
    // A first visit with no account (guest) waits for nothing: a new guest
    // vault is empty, so there is no money on screen to convert yet, and the
    // first screen is usually the welcome flow. No repaint, so the welcome
    // screen is never redrawn under the user's finger.
    fetchExchangeRates().catch(() => {});
  } else {
    await fetchExchangeRates();
  }

  // Initial route — after config and session are loaded.
  await route();

  // Re-register an opted-in native device after app/Firebase token rotation and
  // install the notification-tap route handler. This never prompts by itself.
  if (state.config?.status?.native_push) {
    import('./lib/native-push.js').then(m => m.restoreNativePush()).catch(() => {});
  }

  // First-run welcome carousel (self-contained; no-op after the first time or
  // on the login screen, and never throws into boot). The coach-mark tour
  // remains replayable from the You tab and from the carousel's last slide.
  // Lazy-loaded so its code stays out of the initial bundle.
  import('./components/onboarding.js').then(m => m.maybeShowWelcome()).catch(() => {});

  // One-time heal for guest vaults saved before the blended market value was
  // stored locally: re-hydrate values (and assign missing ids) in the
  // background, then repaint the vault if it's the current view.
  if (isGuestMode()) {
    (window.requestIdleCallback || (fn => setTimeout(fn, 3000)))(() => {
      backfillGuestVault().then(changed => {
        const h = location.hash;
        if (changed && (h === '' || h === '#' || h === '#/')) route();
      }).catch(() => {});
    });
  }

  // If the user has the Gemma model and is online, load MediaPipe + wasm into
  // the SW cache while idle so offline scanning works after next visit.
  (window.requestIdleCallback || (fn => setTimeout(fn, 3000)))(() => {
    if (localStorage.getItem('bv_ai_engine') === 'local' && navigator.onLine) {
      import('./lib/local-ai.js').then(({ checkGemma3Downloaded, prewarmMediaPipeCache }) => {
        checkGemma3Downloaded().then(ready => { if (ready) prewarmMediaPipeCache(); }).catch(() => {});
      }).catch(() => {});
    }
  });

  // First-launch (once, wifi-gated): warm the top sets' images into the SW
  // cache so the catalog shows pictures offline even before you've browsed to
  // them. Gentle + best-effort — see lib/image-prewarm.js.
  (window.requestIdleCallback || (fn => setTimeout(fn, 4000)))(() => {
    import('./lib/image-prewarm.js').then(({ prewarmTopImages }) => prewarmTopImages()).catch(() => {});
  });

  // Android hardware back button: dismiss overlays / step back through the SPA
  // instead of Capacitor's default (walk history → exit the app). Native only.
  import('./lib/native-back.js').then(({ initNativeBack }) => initNativeBack(window)).catch(() => {});
});

window.addEventListener("hashchange", async () => {
  // An OAuth redirect can land on an already-open window (no reload), arriving
  // as a hashchange. Consume the token first so we render the new session, not
  // a "route not found" bounce on the raw #access_token=... fragment.
  await consumeOAuthHash();
  route();
});
window.bv = { openScan, closeScan, capturePhoto };
