// Bump VERSION on every deploy that changes cached assets.
const VERSION = "v676";
const STATIC_CACHE = `brickvault-static-${VERSION}`;
const API_CACHE = `brickvault-api-${VERSION}`;
// Cross-origin product images live in their own UNVERSIONED, bounded cache:
// unversioned so an app update doesn't re-download hundreds of set photos,
// bounded (FIFO, see trimImgCache) so a heavy catalog browser can't grow it
// until the browser evicts the whole origin — app shell included.
const IMG_CACHE = 'brickvault-img-v1';
// Grid images are now ~15KB thumbnails (Transformations zone), so a large cap
// still fits a modest budget (~1800 × ~15KB ≈ 27MB) and leaves far more sets
// available offline. Paired with the first-launch thumbnail prewarm.
const IMG_CACHE_MAX = 1800;
// The bundled offline seed catalog is large (~11 MB) and changes rarely, so it
// lives in its own UNVERSIONED cache — a service-worker VERSION bump must NOT
// force web users to re-download it. Filled on-demand (cache-first), not
// precached. The native app serves it straight from the APK bundle regardless.
const DATA_CACHE = 'brickvault-data-v2';
// Self-hosted web fonts (/fonts/*) never change in place, so they live in their
// own UNVERSIONED cache, served cache-first: a VERSION bump doesn't refetch them.
const FONT_CACHE = 'brickvault-fonts-v1';
const STATIC_ASSETS = [
  '/',
  '/app.css',
  '/collector.css',
  '/admin-console.css',
  '/resale.css',
  '/bv.css',
  '/design-pass.css',
  '/desktop.css',
  '/js/ui/kit.js',
  '/js/ui/first-ui.js',
  '/js/lib/list-detail.js',
  '/js/lib/desktop.js',
  '/js/ui/set-ui.js',
  '/js/ui/vault-ui.js',
  '/js/ui/empty-shelf.js',
  '/js/ui/what-if.js',
  '/js/ui/anniversary.js',
  '/js/lib/share-image.js',
  '/js/lib/vault-insights.js',
  '/js/lib/resale.js',
  '/js/views/changes.js',
  '/js/views/insights.js',
  '/js/views/resale.js',
  '/js/views/retiring.js',
  '/js/views/upcoming.js',
  '/js/views/me-notifications.js',
  '/js/views/me-insurance.js',
  '/js/views/pro.js',
  '/js/views/wrapped.js',
  '/js/views/advisor-page.js',
  '/js/views/welcome.js',
  '/js/components/collector-shell.js',
  '/js/lib/collector-preferences.js',
  '/skin-premium.css',
  '/skin-gold.css',
  '/skin-modular.css',
  '/skin-vivid.css',
  '/skin-kids.css',
  '/theme-init.js',
  '/app-lock-init.js',
  '/manifest.json',
  '/privacy.html',
  '/methodology.html',
  '/data-partners.html',
  '/terms.html',
  '/icon-192.png',
  '/icon-512.png',
  '/icon-maskable-512.png',
  '/apple-touch-icon.png',
  '/icon-glow-512.png',
  '/brand-brick-transparent.png',
  '/img/vault-steel.webp',
  '/img/vault-floor.webp',
  '/img/vault-door.webp',
  '/env.js',
  '/js/app.js',
  '/js/theme.js',
  '/js/state.js',
  '/js/icons.js',
  '/js/utils.js',
  '/js/api.js',
  '/js/router.js',
  '/js/route-meta.js',
  '/js/components/legal-sheet.js',
  '/js/components/empty-vault-brick-3d.js',
  '/js/vendor/three-0.185.1.min.js',
  '/js/vendor/barcode-detector-3.2.5.js',
  '/js/vendor/three.core.min.js',
  '/js/lib/condition-pricing.js',
  '/js/lib/pure-core.js',
  '/js/lib/pure.js',
  '/js/lib/money-input.js',
  '/js/lib/scan-geometry.js',
  '/js/lib/push-delivery.js',
  '/js/lib/deep-links.js',
  '/js/lib/scan-features.js',
  '/js/lib/pdf-writer.js',
  '/js/lib/insurance-report.js',
  '/js/lib/minifig-holding.js',
  '/js/lib/subcollections.js',
  '/js/lib/subcollection-storage.js',
  '/js/views/subcollections.js',
  '/js/lib/collection-room.js',
  '/js/views/collection-room.js',
  '/js/components/collection-room-scene.js',
  '/js/components/collection-room-video-intro.js',
  '/js/lib/admin-issues.js',
  '/js/lib/sold-evidence.js',
  '/js/lib/part-out-decision.js',
  '/js/lib/filter-summary.js',
  '/js/lib/fig-avatar.js',
  '/js/lib/partner-attribution.js',
  '/js/lib/i18n.js',
  '/js/locales/en.js',
  '/js/locales/de.js',
  '/js/locales/es.js',
  '/js/locales/fr.js',
  '/js/locales/hi.js',
  '/js/locales/ja.js',
  '/js/locales/nl.js',
  '/js/locales/uk.js',
  '/js/locales/zh.js',
  '/js/locales/ui-de.js',
  '/js/locales/ui-es.js',
  '/js/locales/ui-fr.js',
  '/js/locales/ui-hi.js',
  '/js/locales/ui-ja.js',
  '/js/locales/ui-nl.js',
  '/js/locales/ui-uk.js',
  '/js/locales/ui-zh.js',
  '/js/lib/seed-catalog.js',
  '/js/lib/seed-catalog-core.js',
  '/js/lib/seed-catalog-worker.js',
  '/js/lib/play-attest.js',
  '/js/lib/image-prewarm.js',
  '/js/lib/native-auth.js',
  '/js/lib/native-ocr.js',
  '/js/lib/native-back.js',
  '/js/lib/native-barcode.js',
  '/js/lib/barcode-detector.js',
  '/js/lib/nav-history.js',
  '/js/lib/scroll-memory.js',
  '/js/lib/motion.js',
  '/js/lib/hero-scrim.js',
  '/js/lib/native-biometric.js',
  '/js/lib/app-lock-boot.js',
  '/js/lib/app-lock.js',
  '/js/lib/horizontal-rail.js',
  '/js/lib/native-net.js',
  '/js/lib/native-push.js',
  '/js/lib/native-share.js',
  '/js/lib/password-toggle.js',
  '/js/lib/rate-share.js',
  '/js/lib/region-detect.js',
  '/js/lib/native-file-export.js',
  '/js/lib/native-widget.js',
  '/js/lib/app-icon.js',
  '/js/lib/amazon-affiliate.js',
  '/js/lib/morphdom.js',
  '/js/lib/local-ai.js',
  '/js/lib/scan-ocr.js',
  '/js/lib/sales-report.js',
  '/js/lib/advisor-local-ai.js',
  '/js/lib/provider-credentials.js',
  '/js/components/sheet.js',
  '/js/components/byok-sheet.js',
  '/js/components/parts-checklist.js',
  '/js/components/copies.js',
  '/js/components/price-it-card.js',
  '/js/components/store-prices.js',
  '/js/components/rebrickable-card.js',

  '/js/components/kids-pin.js',
  '/js/components/methodology.js',
  '/js/components/lightbox.js',
  '/js/components/skeleton.js',
  '/js/components/trust.js',
  '/js/components/scanner.js',
  '/js/components/scan-seek.js',
  '/js/components/scanner-lazy.js',
  '/js/components/advisor.js',
  '/js/components/advisor-lazy.js',
  '/js/components/flip-calc.js',
  '/js/components/onboarding.js',
  '/js/components/feedback.js',
  '/js/components/contribute.js',
  '/js/views/login.js',
  '/js/views/me.js',
  '/js/views/me-shared.js',
  '/js/views/me-integrations.js',
  '/js/views/me-data.js',
  '/js/views/me-sales.js',
  '/js/views/me-receipts.js',
  '/js/views/me-calibration.js',
  '/js/views/lot.js',
  '/js/views/quests.js',
  '/js/views/family.js',
  '/js/views/swaps.js',
  '/js/views/promotions.js',
  '/js/views/me-contributions.js',
  '/js/views/me-admin.js',
  '/js/views/me-admin-reliability.js',
  '/js/views/me-admin-feedback.js',
  '/js/views/me-admin-config.js',
  '/js/views/me-admin-home.js',
  '/js/lib/admin-home.js',
  '/js/views/portfolio.js',
  '/js/views/portfolio-social.js',
  '/js/views/portfolio-wishlist.js',
  '/js/views/portfolio-detail.js',
  '/js/views/portfolio-detail-market.js',
  '/js/views/catalog.js',
  '/js/views/minifigs.js',
  '/js/views/build.js',
  '/js/views/game.js',
  '/js/views/kids.js',
  '/js/lib/kids-xp.js',
  '/js/lib/kids-play.js',
  '/js/lib/kids-guest.js',
  '/js/lib/revenuecat-native.js'
];

// Non-English locale bundles (~0.6 MB compressed for all 8) are listed above so
// every language CAN work offline, but a user only ever needs their own. Install
// precaches English plus whichever locales the previous version already held
// (i.e. the ones this user actually loaded); any other language is fetched and
// cached on demand by the network-first handler the first time it's chosen.
const isOptionalLocale = (url) => url.startsWith('/js/locales/') && url !== '/js/locales/en.js';

// Revalidate one asset against the previous version's copy. Pages serves an
// ETag on every static file, so an unchanged file comes back as a bodiless 304
// and the old response is reused: a VERSION bump then only downloads the files
// that actually changed instead of re-fetching the whole ~1.7 MB shell.
async function precacheOne(cache, url, previous) {
  const old = previous && await previous.match(url);
  const etag = old && old.headers.get('ETag');
  if (etag) {
    try {
      const r = await fetch(new Request(url, { cache: 'no-store', headers: { 'If-None-Match': etag } }));
      if (r.status === 304) return cache.put(url, old);
      if (r.ok) return cache.put(url, r);
    } catch { /* fall through to a plain fetch */ }
  }
  // A new Cache Storage name does not invalidate the browser's HTTP cache.
  // Fetch this release even when the previous files have hours of max-age left.
  return cache.add(new Request(url, { cache: 'reload' }));
}

async function previousStaticCache() {
  const keys = (await caches.keys()).filter(k => k.startsWith('brickvault-static-') && k !== STATIC_CACHE);
  // Newest previous version first (VERSION is "v<number>").
  keys.sort((a, b) => (parseInt(b.replace(/\D+/g, ''), 10) || 0) - (parseInt(a.replace(/\D+/g, ''), 10) || 0));
  return keys.length ? caches.open(keys[0]) : null;
}

self.addEventListener('install', e => {
  // Per-asset caching (not addAll) so one renamed/404 asset can't fail the WHOLE
  // install and silently pin users to the previous version. Each miss is logged
  // but non-fatal; the fetch handler still network-first's anything uncached.
  e.waitUntil((async () => {
    const [cache, previous] = await Promise.all([caches.open(STATIC_CACHE), previousStaticCache().catch(() => null)]);
    const usedLocales = new Set();
    if (previous) {
      for (const req of await previous.keys()) {
        const path = new URL(req.url).pathname;
        if (isOptionalLocale(path)) usedLocales.add(path);
      }
    }
    const urls = STATIC_ASSETS.filter(url => !isOptionalLocale(url) || usedLocales.has(url));
    await Promise.all(urls.map(url =>
      precacheOne(cache, url, previous).catch(err => console.warn('[sw] precache skipped', url, err && err.message))
    ));
  })());
});

self.addEventListener('activate', e => {
  e.waitUntil(
    caches.keys()
      .then(keys => Promise.all(
        keys.filter(k => k !== STATIC_CACHE && k !== API_CACHE && k !== IMG_CACHE && k !== DATA_CACHE && k !== FONT_CACHE).map(k => caches.delete(k))
      ))
      .then(() => self.clients.claim())
  );
});

// FIFO bound for the image cache: Cache Storage keys() returns entries in
// insertion order, so dropping from the front evicts the oldest images first.
function trimImgCache() {
  return caches.open(IMG_CACHE).then(c =>
    c.keys().then(keys => {
      if (keys.length <= IMG_CACHE_MAX) return;
      return Promise.all(keys.slice(0, keys.length - IMG_CACHE_MAX).map(k => c.delete(k)));
    })
  ).catch(() => {});
}

// Network-first: try the network, fall back to cache (for offline). Always
// refreshes the cache with the latest response so updates land immediately.
function networkFirst(request, cacheName) {
  return fetch(request)
    .then(r => {
      if (r && r.ok) {
        const clone = r.clone();
        caches.open(cacheName).then(c => c.put(request, clone));
      }
      return r;
    })
    // On a network failure fall back to cache; if that misses too (e.g. a
    // cache-busted probe URL like /manifest.json?_=ts), return a real error
    // Response so respondWith() never receives `undefined` (which would break
    // the request rather than surface a clean network error to the caller).
    .catch(() => caches.match(request).then(c => c || Response.error()));
}

// Cache-first: serve from cache, fetch in the background to refresh. Good for
// large immutable assets like product images. Writes to IMG_CACHE are trimmed
// so the image cache stays bounded.
function cacheFirst(request, cacheName) {
  return caches.match(request).then(cached => {
    const fetched = fetch(request).then(r => {
      if (r && r.ok) {
        const clone = r.clone();
        caches.open(cacheName).then(c => c.put(request, clone))
          .then(() => { if (cacheName === IMG_CACHE) return trimImgCache(); });
      }
      return r;
    }).catch(() => cached);
    return cached || fetched;
  });
}

self.addEventListener('fetch', e => {
  const { request } = e;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);

  // Proxied catalog images: /api/img serves immutable image bytes — the one
  // API path that belongs in the image cache (offline images, fewer Worker
  // hits). Must precede the blanket /api/ bypass below.
  if (url.pathname === '/api/img') {
    e.respondWith(cacheFirst(request, IMG_CACHE));
    return;
  }

  // Self-hosted fonts: immutable files (a changed stylesheet gets a new name,
  // fonts-v2.css), cache-first in their own unversioned cache.
  if (url.origin === self.location.origin && url.pathname.startsWith('/fonts/')) {
    e.respondWith(cacheFirst(request, FONT_CACHE));
    return;
  }
  // Revalidate the snapshot on first use and preserve offline lookup on HTTP errors.
  if (url.origin === self.location.origin && url.pathname === '/data/seed-catalog.json') {
    e.respondWith((async () => {
      const cache = await caches.open(DATA_CACHE);
      try {
        const response = await fetch(request);
        if (response.ok && response.headers.get('content-type')?.includes('application/json')) {
          await cache.put(request, response.clone()).catch(() => {});
          return response;
        }
      } catch { /* use the last offline copy */ }
      return (await cache.match(request)) || Response.error();
    })());
    return;
  }

  // API — bypass the SW entirely. The API runs on a separate origin
  // (brickvault-api.*.workers.dev), so this must come BEFORE the cross-origin
  // branch below or every data request gets served cache-first (stale). Fetch
  // natively so no cache/SW state can serve stale data or break a request.
  if (url.pathname.startsWith('/api/')) return;

  // Cross-origin (e.g. Rebrickable CDN images) — cache-first, opaque OK.
  if (url.origin !== self.location.origin) {
    // AI model downloads are multi-GB — cloning them into Cache Storage OOMs
    // mobile devices (they stream straight to OPFS instead). Let the browser
    // fetch natively, bypassing the SW cache entirely.
    if (/(^|\.)huggingface\.co$|(^|\.)hf\.co$/.test(url.hostname) ||
        url.pathname.endsWith('.bin') || url.pathname.endsWith('.task') ||
        url.pathname.endsWith('.litertlm')) {
      return;
    }
    e.respondWith(cacheFirst(request, IMG_CACHE));
    return;
  }

  // The room intro movie is intentionally fetched only after entering #/room.
  // Do not precache it during SW install or pull a large video onto unrelated pages.
  if (url.origin === self.location.origin && url.pathname === '/video/vault-door-intro.mp4') return;

  // Navigations get the precached app shell as a last resort, so an offline
  // deep link / first visit shows the app instead of a browser error page.
  if (request.mode === 'navigate') {
    e.respondWith(
      networkFirst(request, STATIC_CACHE)
        .then(r => (r && r.ok) ? r : caches.match('/').then(shell => shell || r))
    );
    return;
  }

  // App shell (HTML / JS / CSS) — network-first so code updates always reach
  // users on their next visit instead of being pinned to a stale cache.
  e.respondWith(networkFirst(request, STATIC_CACHE));
});

self.addEventListener('message', e => {
  if (e.data === 'SKIP_WAITING') self.skipWaiting();
});

self.addEventListener('push', e => {
  let data = { title: 'BricksVault', body: 'New alert', url: '/' };
  try { if (e.data) data = { ...data, ...e.data.json() }; } catch {}
  // Up to two action buttons, each deep-linking to its own route
  // ("Sell options" → #/set/…/sell). The tag makes a newer alert for the same
  // set replace the older one instead of stacking.
  const actions = Array.isArray(data.actions)
    ? data.actions.filter(a => a && a.action && a.title && typeof a.url === 'string').slice(0, 2)
    : [];
  const actionUrls = Object.fromEntries(actions.map(a => [a.action, a.url]));
  e.waitUntil(
    self.registration.showNotification(data.title, {
      body: data.body,
      icon: '/icon-192.png',
      badge: '/icon-192.png',
      ...(data.tag ? { tag: String(data.tag), renotify: true } : {}),
      actions: actions.map(a => ({ action: a.action, title: a.title })),
      data: { url: data.url, actions: actionUrls },
    })
  );
});

self.addEventListener('notificationclick', e => {
  e.notification.close();
  const byAction = e.action && e.notification.data?.actions?.[e.action];
  const url = byAction || e.notification.data?.url || '/';
  // Payload urls are hash routes ("#/catalog/123-1") or app paths ("/").
  const target = self.location.origin + (url.startsWith('#') ? '/' + url : url.startsWith('/') ? url : '/' + url);
  e.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(clients => {
      for (const client of clients) {
        if (client.url.includes(self.location.origin) && 'focus' in client) {
          client.postMessage({ type: 'navigate', url });
          return client.focus();
        }
      }
      return self.clients.openWindow(target);
    })
  );
});
