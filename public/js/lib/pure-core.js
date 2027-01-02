// @ts-check
// Boot-critical pure helpers, split from pure.js so the app-shell boot graph
// (app.js → utils.js/api.js) doesn't parse the full ~800-line helper module
// for four small functions. pure.js re-exports these, so views and tests keep
// importing everything from lib/pure.js unchanged.

/**
 * Extract the `sub` (user id) claim from a JWT access token. Returns null when
 * the token is missing/malformed. JWT segments are base64url with no padding,
 * so normalize before decoding — plain atob() can choke on missing padding,
 * which previously made account-switch detection silently fail (two valid
 * tokens both resolving to null and comparing "equal").
 * @param {string|null|undefined} token
 * @returns {string|null}
 */
export function jwtSub(token) {
  if (!token || typeof token !== "string") return null;
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  try {
    let s = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    const pad = s.length % 4;
    if (pad) s += "=".repeat(4 - pad);
    const payload = JSON.parse(atob(s));
    return payload.sub || null;
  } catch {
    return null;
  }
}

/** Distinguish an invalid login token from a feature-level 401 response. */
/** @param {unknown} value */
export function isCredentialAuthFailure(value) {
  const message = String(value || "");
  return /unauthorized.*(?:expired|malformed|undecodable|invalid|no token)|(?:expired|malformed|undecodable|invalid) (?:jwt|token)|not an authenticated role|issuer.*mismatch|audience.*mismatch/i.test(message);
}

// Supabase answers a sign-up for an email that already has an account with a
// 200 and a placeholder user whose `identities` list is empty (it hides which
// emails exist), and creates nothing. Spot that so the form can say so instead
// of claiming a new account was made.
/** @param {any} d */
export function isRepeatedSignup(d) {
  if (!d || d.access_token) return false;
  const user = d.user || d;
  return Array.isArray(user.identities) && user.identities.length === 0;
}

/**
 * Value of an OPENED copy (condition "new": box open, not built). BrickLink's
 * new-sale average includes opened boxes, so when it has sales it caps the
 * sealed value; with no BrickLink new sales the sealed value stands. Mirrors
 * openedHoldingValue() in worker/src/lib/market-sources.ts.
 * @param {Record<string, any>} set
 */
export function openedCopyValue(set = {}, sealedValue = 0) {
  const sealed = Number(sealedValue) || 0;
  const bl = Number(set.bl_new_value);
  if (!(bl > 0) || !(Number(set.bl_new_qty) > 0)) return sealed;
  return sealed > 0 ? Math.min(sealed, bl) : bl;
}

/**
 * Typical used-complete price as a share of sealed, by years since release.
 * Mirrors usedToSealedRatio() in worker/src/lib/valuation-v3.ts (measured there).
 * @param {unknown} year
 */
export function usedToSealedRatio(year, nowYear = new Date().getFullYear()) {
  const y = Number(year);
  if (!(y > 1900)) return 0.64;
  const age = nowYear - y;
  return age <= 3 ? 0.75 : age <= 10 ? 0.64 : age <= 20 ? 0.52 : 0.42;
}

/** Per-copy USD. A server valuation applies only to the saved condition.
 * @param {Record<string, any>} row
 * @param {string} [condition]
 */
export function holdingValue(row = {}, condition = row.condition) {
  if (row.value_withheld) return 0;
  if (condition === row.condition && row.holding_market_value != null && Number(row.holding_market_value) >= 0)
    return Number(row.holding_market_value);
  if (row.coming_soon) return Number(row.upcoming_price) || Number(row.retail_price) || 0;
  const v3 = row.valuation?.read_enabled ? row.valuation : null;
  const sealed = Number(v3?.new?.fair_value) || displayValueOf(row) || 0;
  if (String(condition || '').startsWith('used')) {
    // With an engine value, a raw used figure it left out was too thin to use.
    const raw = Number(v3?.new?.fair_value) > 0 ? 0 : Number(row.ebay_used_value) || Number(row.used_value);
    return Number(v3?.used?.fair_value) || raw || Math.round(sealed * usedToSealedRatio(row.year) * 100) / 100;
  }
  return condition === 'new' ? openedCopyValue(row, sealed) : sealed;
}

// THE single source of a set/collection row's display value on the client:
// the blended market value when present, then the persisted blend column, then
// the formula current_value. Every surface (catalog card, vault row, set
// detail, add button, CSV math) must use this — a second copy of this chain
// once let the catalog show a different number than the vault for the same set.
/** @param {{market_value?: unknown, blended_value?: unknown, current_value?: unknown, value_withheld?: unknown}} [row] */
export function displayValueOf(row = {}) {
  // No sales and a swinging estimate: the server withholds the value, and every
  // surface shows its "no price" state instead of $0.
  if (row.value_withheld) return null;
  return Number(row.market_value) > 0 ? Number(row.market_value)
    : Number(row.blended_value) > 0 ? Number(row.blended_value)
    : (Number(row.current_value) || 0);
}

/**
 * Return a shallow copy whose legacy `current_value` points at the canonical
 * display value. This keeps older helpers (target-gap and buy-window math)
 * aligned with cards that already render `market_value`/`blended_value`.
 * @template {Record<string, unknown>} T
 * @param {T} row
 * @returns {T & {current_value: number | null}}
 */
export function withDisplayValue(row) {
  return { ...row, current_value: displayValueOf(row) };
}

/**
 * Mobile WebViews resize around the software keyboard inconsistently. Treat a
 * focused editable control as keyboard-open on compact/coarse layouts, while a
 * large VisualViewport occlusion is sufficient on every platform.
 * @param {{editable: boolean, compact: boolean, innerHeight?: number, viewportHeight?: number}} input
 */
export function shouldUseKeyboardShell({ editable, compact, innerHeight = 0, viewportHeight = 0 }) {
  const occluded = Number(innerHeight) - Number(viewportHeight) > 120;
  return editable && (compact || occluded);
}

/**
 * Pure state machine for the offline banner's show/cancel debounce. Kept here
 * (and unit-tested) so the "never flash on load" logic has a single source of
 * truth; app.js maps the returned state onto a real grace timer + the
 * `body.offline` class.
 *
 * States: 'online' (hidden), 'pending' (hidden, grace timer running),
 *         'offline' (banner shown).
 * Events: 'offline' (a we-might-be-offline signal), 'online' (confirmed online),
 *         'grace'   (the grace window elapsed).
 *
 * The flash is prevented by 'pending' + 'online' → 'online': a transient offline
 * blip (e.g. a cold-load navigator.onLine=false quirk) is cancelled before the
 * grace window elapses, so the banner never paints. 'pending' + 'grace' →
 * 'offline' promotes a *persistent* offline state to shown. Any state + 'online'
 * clears immediately. An unknown `current` is treated as 'online'.
 * @param {string} current
 * @param {string} event
 * @returns {"online"|"pending"|"offline"}
 */
export function nextOfflineBannerState(current, event) {
  const state = current === "pending" || current === "offline" ? current : "online";
  if (event === "online") return "online";
  if (event === "offline") return state === "offline" ? "offline" : "pending";
  if (event === "grace") return state === "pending" ? "offline" : state;
  return state;
}

/**
 * Bounded LRU upsert for the offline set-detail cache. Pure — no IndexedDB, no
 * DOM — so it can be unit-tested; utils.js wraps it with the bvIDB read/write.
 *
 * The cache is one object: { uid, items: { [setNum]: { set, entry, ts } } }.
 * It is scoped to a single user — `entry` holds that user's purchase data, so a
 * uid change (sign-out / switch) discards the whole map rather than leaking it.
 * When the map exceeds `cap`, the oldest entries (by ts) are evicted.
 *
 * @param {{uid?: string|null, items?: Record<string, {set: object, entry: object|null, ts: number}>}|null|undefined} store  the previous cache object
 * @param {{setNum: string, set: object, entry?: object|null, ts: number, uid?: string|null, cap?: number}} e
 * @returns {{uid: string|null, items: Record<string, {set: object, entry: object|null, ts: number}>}} the next cache object (new ref)
 */
export function upsertDetailCache(store, { setNum, set, entry = null, ts, uid = null, cap = 40 }) {
  const next = (store && store.uid === uid && store.items)
    ? { uid, items: { ...store.items } }
    : { uid, items: {} };
  next.items[setNum] = { set, entry, ts };
  const keys = Object.keys(next.items);
  if (keys.length > cap) {
    keys.sort((a, b) => (next.items[a].ts || 0) - (next.items[b].ts || 0));
    for (const k of keys.slice(0, keys.length - cap)) delete next.items[k];
  }
  return next;
}

// D1 read replication (worker/src/lib/d1-session.ts): every API response
// carries X-D1-Bookmark, and a GET that sends the newest one back may read
// from the nearest database copy while still seeing the user's own writes.
// Bookmarks are fixed-width hex groups, so a string compare orders them.
const D1_BOOKMARK_RE = /^[0-9a-f]{1,32}(?:-[0-9a-f]{1,32}){1,8}$/i;

/**
 * The newer of two D1 bookmarks; an invalid candidate never replaces a valid one.
 * @param {string|null|undefined} current
 * @param {string|null|undefined} candidate
 * @returns {string}
 */
export function newerD1Bookmark(current, candidate) {
  const cur = typeof current === 'string' && D1_BOOKMARK_RE.test(current) ? current : '';
  const next = typeof candidate === 'string' ? candidate.trim() : '';
  if (!next || next.length > 256 || !D1_BOOKMARK_RE.test(next)) return cur;
  return !cur || next > cur ? next : cur;
}

/**
 * A resized copy of a product photo from our image proxy (/api/img, which
 * Cloudflare resizes and keeps in R2). Accepts a raw CDN URL or an already
 * proxied one (from any of our hosts) and rebuilds it on `base` with `&w=`.
 * Anything that isn't one of our proxyable photos is returned unchanged.
 * @param {string|null|undefined} url
 * @param {number} width
 * @param {string} base origin of the Worker, e.g. https://api.bricksvault.app
 * @returns {string|null|undefined}
 */
export function sizedImageUrl(url, width, base) {
  if (typeof url !== 'string' || !url || url.startsWith('data:')) return url;
  let src = null;
  if (/^https:\/\/(cdn\.rebrickable\.com|images\.brickset\.com|img\.bricklink\.com)\//.test(url)) {
    src = url;
  } else if (url.includes('/api/img?')) {
    try { src = new URL(url, 'https://x.invalid').searchParams.get('u'); } catch { src = null; }
  }
  if (!src || !/^https:\/\//.test(src)) return url;
  return `${base || ''}/api/img?u=${encodeURIComponent(src)}&w=${Math.round(width)}`;
}
