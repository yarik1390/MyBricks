import { MARKETS } from './lib/region-detect.js';
import { state, invalidatePortfolio, earlyAccessPro } from './state.js';
import { bvIDB, toast, track, fmtMoney } from './utils.js';
import { jwtSub, holdingValue, isCredentialAuthFailure, isRepeatedSignup } from './lib/pure-core.js';
import { t, tPlural } from './lib/i18n.js';
import { getProviderCredential } from './lib/provider-credentials.js';
import { confirmedMinifigHoldingResponse, mergeMinifigHolding, minifigHoldingsCSV, normalizeMinifigHolding } from './lib/minifig-holding.js';

export let _authSession = null;
export let _sbUrl = "";
export let _sbAnonKey = "";
export let _swipeAc = null;
let _authSessionGeneration = 0;

export function setSupabaseConfig(url, anonKey) {
  _sbUrl = url;
  _sbAnonKey = anonKey;
}

export function getSessionUserId() {
  return jwtSub(_authSession?.access_token);
}

// UI-local freshness metadata. It prevents a response started for one account
// from updating a minifigure form after the account changes in the same tab.
export function getSessionOwnerSnapshot() {
  return { userId: getSessionUserId() || null, generation: _authSessionGeneration };
}

function installAuthSession(session) {
  const oldUid = getSessionUserId() || null;
  _authSession = session;
  const newUid = getSessionUserId() || null;
  if (newUid !== oldUid) {
    _authSessionGeneration++;
    try { window.dispatchEvent(new Event('bv:owner-changed')); } catch {}
  }
  return { oldUid, newUid, changed: newUid !== oldUid };
}

export function photoScanNeedsSetup() {
  try {
    if (getSessionUserId()) return false;
    return !getProviderCredential('gemini') && !getProviderCredential('openai');
  } catch {
    return true;
  }
}

/* ---------- Offline outbox (queue mutations for replay when back online) ---------- */
export const OUTBOX_KEY = 'bv_outbox';
let outboxDrainActive = false;
let outboxSequence = 0;
function outboxItemId() {
  const rand = globalThis.crypto?.randomUUID?.() || Math.random().toString(36).slice(2);
  return `${Date.now()}-${++outboxSequence}-${rand}`;
}

const OUTBOX_REPLAY_HEADERS = new Set(['idempotency-key', 'x-request-id']);
function outboxReplayHeaders(headers = {}) {
  return Object.fromEntries(Object.entries(headers).filter(([name]) => OUTBOX_REPLAY_HEADERS.has(name.toLowerCase())));
}

// Tells the offline banner its "N changes will sync" count moved.
function outboxChanged() {
  try { globalThis.dispatchEvent?.(new Event('bv:outbox')); } catch {}
}

export function outboxEnqueue(item) {
  try {
    const q = JSON.parse(localStorage.getItem(OUTBOX_KEY) || '[]');
    q.push({ ...item, id: outboxItemId() });
    localStorage.setItem(OUTBOX_KEY, JSON.stringify(q));
  } catch (err) {
    console.warn('[outbox] enqueue failed:', err);
  }
  outboxChanged();
}

const OUTBOX_MAX_TRIES = 5;

// Failed writes are parked here instead of being deleted silently, so the user's
// action stays inspectable (bounded FIFO).
export const OUTBOX_FAILED_KEY = 'bv_outbox_failed';
const OUTBOX_FAILED_MAX = 50;
// Deterministic client errors — retrying the same request can never succeed.
const PERMANENT_OUTBOX_STATUS = new Set([400, 401, 403, 404, 409, 413, 415, 422]);
function isPermanentOutboxError(error) {
  return PERMANENT_OUTBOX_STATUS.has(Number(error?.status || 0));
}
function quarantineOutboxItem(item, error) {
  try {
    const q = JSON.parse(localStorage.getItem(OUTBOX_FAILED_KEY) || '[]');
    q.push({
      ...item,
      failedAt: Date.now(),
      status: Number(error?.status || 0) || null,
      message: String(error?.message || '').slice(0, 300),
    });
    localStorage.setItem(OUTBOX_FAILED_KEY, JSON.stringify(q.slice(-OUTBOX_FAILED_MAX)));
  } catch {}
}

export async function drainOutbox() {
  if (outboxDrainActive) return;
  outboxDrainActive = true;
  const drainOwner = getSessionOwnerSnapshot();
  const assertDrainOwner = () => {
    const current = getSessionOwnerSnapshot();
    if (current.userId !== drainOwner.userId || current.generation !== drainOwner.generation) {
      throw Object.assign(new Error('Account changed during outbox replay'), { code: 'OUTBOX_OWNER_CHANGED' });
    }
  };
  try {
    assertDrainOwner();
    const q = JSON.parse(localStorage.getItem(OUTBOX_KEY) || '[]');
    if (!q.length) return;
    let synced = 0, dropped = 0, lastOutboxError = '';
    for (const item of q) {
      assertDrainOwner();
      let tries = null;
      try {
        await api(item.path, {
          method: item.method,
          ...(item.body ? { body: item.body } : {}),
          ...(item.headers ? { headers: item.headers } : {}),
          offlineQueue: false,
        });
        assertDrainOwner();
        synced++;
      } catch (error) {
        if (error?.code === 'OUTBOX_OWNER_CHANGED') throw error;
        assertDrainOwner();
        // A permanent client error (bad payload, deleted row, expired session)
        // will never succeed on retry: burning the budget only delays the loss.
        // Park it in the quarantine queue with the server's own message, and keep
        // the retry-budget path for genuinely transient failures.
        if (isPermanentOutboxError(error) || (item.tries || 0) + 1 >= OUTBOX_MAX_TRIES) {
          quarantineOutboxItem(item, error);
          if (!lastOutboxError) lastOutboxError = String(error?.message || '');
          dropped++;
          tries = OUTBOX_MAX_TRIES;
        } else {
          tries = (item.tries || 0) + 1;
        }
      }
      // Acknowledge only this snapshot item. Re-read storage after the await so
      // actions queued during replay remain untouched (including same-tab ones).
      assertDrainOwner();
      try {
        const current = JSON.parse(localStorage.getItem(OUTBOX_KEY) || '[]');
        const index = current.findIndex(entry => entry.id === item.id);
        if (index >= 0) {
          if (tries != null && tries < OUTBOX_MAX_TRIES) current[index] = { ...current[index], tries };
          else current.splice(index, 1);
          localStorage.setItem(OUTBOX_KEY, JSON.stringify(current));
        }
      } catch { /* Keep an unacknowledged action rather than discard the queue. */ }
    }
    assertDrainOwner();
    if (synced) { invalidatePortfolio(); toast(tPlural('common.offlineActionsSynced', synced), 'success'); }
    if (dropped) {
      const detail = lastOutboxError ? ` — ${lastOutboxError}` : '';
      toast(tPlural('common.offlineActionsDiscarded', dropped) + detail, 'error');
    }
  } catch {
    // Account changes stop the replay; pending entries remain in storage.
  } finally {
    outboxDrainActive = false;
  }
}

export function loadSession() {
  let s = null;
  try {
    s = JSON.parse(localStorage.getItem("bv_session") || "null");
  } catch {}
  installAuthSession(s);
  return s;
}

export function saveSession(s, opts = {}) {
  const prevOwner = getSessionOwnerSnapshot();
  try {
    if (s) localStorage.setItem("bv_session", JSON.stringify(s));
    else localStorage.removeItem("bv_session");
  } catch {}
  const { changed } = installAuthSession(s);

  if (changed) {
    state.portfolio = null;
    state.me = null;
    state.catalog.items = [];
    state.blind.items = [];
    state.wishlist = [];
    state.wishlistLoadedAt = 0;
    state.portfolioHistory = null;
    state.ownedFigs = new Set();
    state.ownedSetNums = new Set();
    state.ownedSetNumsLoaded = false;
    state.detail.cache = {};
    
    // Clear user specific local DB
    bvIDB.del('portfolio').catch(() => {});
    bvIDB.del('catalog').catch(() => {});
    bvIDB.del('blind').catch(() => {});
    
    // Clear user specific localStorage
    if (!opts.preserveGuestFigs) localStorage.removeItem("bv_figs");
    localStorage.removeItem("bv_chat");
    // Outbox: writes a GUEST queued offline belong to the account their vault is
    // migrated into, so they are kept for replay. Switching between two signed-in
    // accounts must still drop the previous owner's queue — account A's writes
    // must never be replayed under account B.
    // `dropOutbox` forces the discard even on a guest→account transition: an
    // account installed from an emailed link (recovery) is not a sign-in the
    // holder of this device chose, so this device's pending writes must not be
    // replayed into it.
    const nextOwner = getSessionOwnerSnapshot();
    const migratedFromGuest = !prevOwner.userId && !!nextOwner.userId;
    if (opts.dropOutbox || !migratedFromGuest) localStorage.removeItem(OUTBOX_KEY);
  }
}

// PKCE sign-in: trade the one-time code from the provider redirect, plus the
// verifier this device kept, for a session. A code caught by anyone else is
// useless without the verifier.
export async function sbExchangeCode(authCode, codeVerifier) {
  const r = await fetch(`${_sbUrl}/auth/v1/token?grant_type=pkce`, {
    method: "POST",
    headers: { "Content-Type": "application/json", apikey: _sbAnonKey },
    body: JSON.stringify({ auth_code: authCode, code_verifier: codeVerifier }),
  });
  const d = await r.json().catch(() => ({}));
  if (!r.ok || !d.access_token) {
    throw new Error(d.msg || d.error_description || (typeof d.error === 'string' ? d.error : '') || d.message || "Sign in failed");
  }
  return d;
}

// Native Google sign-in: trade a Google ID token (from the Android account
// sheet) for a session. `nonce` is the raw value whose SHA-256 went to Google.
export async function sbSignInWithIdToken(provider, idToken, nonce) {
  const body = { provider, id_token: idToken };
  if (nonce) body.nonce = nonce;
  const r = await fetch(`${_sbUrl}/auth/v1/token?grant_type=id_token`, {
    method: "POST",
    headers: { "Content-Type": "application/json", apikey: _sbAnonKey },
    body: JSON.stringify(body),
  });
  const d = await r.json().catch(() => ({}));
  if (!r.ok || !d.access_token) {
    throw new Error(d.msg || d.error_description || (typeof d.error === 'string' ? d.error : '') || d.message || "Sign in failed");
  }
  return {
    access_token: d.access_token,
    refresh_token: d.refresh_token,
    expires_at: Number(d.expires_at) || Date.now() / 1000 + Number(d.expires_in || 3600),
  };
}

export async function sbSignIn(email, password, captchaToken) {
  const body = { email, password };
  // GoTrue CAPTCHA token — included only when supplied. Supabase ignores it
  // unless CAPTCHA protection is enabled, so this is safe before activation.
  if (captchaToken) body.gotrue_meta_security = { captcha_token: captchaToken };
  const r = await fetch(`${_sbUrl}/auth/v1/token?grant_type=password`, {
    method: "POST",
    headers: { "Content-Type": "application/json", apikey: _sbAnonKey },
    body: JSON.stringify(body),
  });
  const d = await r.json();
  if (!r.ok) {
    if (d.error_code === "invalid_credentials") {
      throw new Error("Wrong email or password. If you signed up with Google, use Continue with Google, or tap Forgot password to set one.");
    }
    if (d.error_code === "captcha_failed") throw new Error(t('bvFirst.authCaptcha'));
    if (d.error_code === "email_not_confirmed") {
      throw new Error("Confirm your email first: open the link we sent you, then sign in.");
    }
    const msg = d.msg || d.error_description || (typeof d.error === 'string' ? d.error : (d.error && d.error.message)) || d.message || "Sign in failed";
    throw new Error(msg);
  }
  return d;
}

// Supabase answers 429 / over_email_send_rate_limit when its mail sender is
// saturated; the raw "email rate limit exceeded" means nothing to a tester.
function authErrorMessage(r, d, fallback) {
  const raw = d.msg || d.error_description || (typeof d.error === 'string' ? d.error : (d.error && d.error.message)) || d.message || '';
  if (r.status === 429 || /rate_limit|rate limit/i.test(`${d.error_code || ''} ${raw}`)) return t('bvFirst.authEmailLimit');
  // Supabase CAPTCHA protection is on: a request without a solved Turnstile
  // token answers "captcha protection: request disallowed (no captcha_token found)".
  if (d.error_code === 'captcha_failed' || /captcha/i.test(raw)) return t('bvFirst.authCaptcha');
  // GoTrue lists the whole character alphabet ("abcdefghijklmnopqrstuvwxyz, ABCD…").
  if (d.error_code === 'weak_password') return t('bvFirst.authWeakPassword');
  return raw || fallback;
}

export async function sbSignUp(email, password, captchaToken) {
  const body = { email, password };
  if (captchaToken) body.gotrue_meta_security = { captcha_token: captchaToken };
  const r = await fetch(`${_sbUrl}/auth/v1/signup`, {
    method: "POST",
    headers: { "Content-Type": "application/json", apikey: _sbAnonKey },
    body: JSON.stringify(body),
  });
  const d = await r.json().catch(() => ({}));
  if (!r.ok || d.error) throw new Error(authErrorMessage(r, d, "Sign up failed"));
  if (isRepeatedSignup(d)) {
    throw new Error("An account with this email already exists. Sign in instead, or tap Forgot password.");
  }
  return d;
}

export async function sbRecover(email, captchaToken) {
  const body = { email };
  if (captchaToken) body.gotrue_meta_security = { captcha_token: captchaToken };
  const r = await fetch(`${_sbUrl}/auth/v1/recover`, {
    method: "POST",
    headers: { "Content-Type": "application/json", apikey: _sbAnonKey },
    body: JSON.stringify(body),
  });
  if (!r.ok) {
    const d = await r.json().catch(() => ({}));
    throw new Error(authErrorMessage(r, d, "Couldn't send the reset email"));
  }
}

/* ---------- Password recovery (Supabase email link) ---------- */
// A recovery email links back with a short-lived `access_token` and `type=recovery`
// in the fragment. That grant is NOT a sign-in transaction the tab started, so it
// is parked here (10-minute TTL, sessionStorage) and only used after the user
// explicitly sets a new password — see consumeOAuthHash in app.js for why
// installing it straight away would re-open the login-CSRF hole.
export const RECOVERY_GRANT_KEY = "bv_recovery_grant";
export const RECOVERY_GRANT_TTL_MS = 10 * 60 * 1000;

export function stashRecoveryGrant(grant) {
  try {
    sessionStorage.setItem(RECOVERY_GRANT_KEY, JSON.stringify({ ...grant, startedAt: Date.now() }));
  } catch {}
}

export function readRecoveryGrant() {
  try {
    const parsed = JSON.parse(sessionStorage.getItem(RECOVERY_GRANT_KEY) || "null");
    if (!parsed || typeof parsed.access_token !== "string") return null;
    const age = Date.now() - Number(parsed.startedAt);
    if (!Number.isFinite(age) || age < 0 || age >= RECOVERY_GRANT_TTL_MS) {
      clearRecoveryGrant();
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export function clearRecoveryGrant() {
  try { sessionStorage.removeItem(RECOVERY_GRANT_KEY); } catch {}
}

// Installs the session produced by a completed password-recovery flow. It lives
// here, not in the sign-in view, because that view must never assemble OAuth
// credentials itself (enforced by public/js/__tests__/oauth-callback-guard.test.js).
export function installRecoverySession(grant) {
  const session = {
    access_token: grant.access_token,
    refresh_token: grant.refresh_token,
    expires_at: grant.expires_at,
  };
  // dropOutbox: this account came from an emailed link, not a sign-in the device
  // holder chose, so pending guest writes are discarded rather than replayed into
  // it (a crafted recovery link must not be able to collect them).
  saveSession(session, { preserveGuestFigs: true, dropOutbox: true });
}

// Sets a new password using the recovery grant as the bearer credential.
export async function sbSetPassword(recoveryAccessToken, password) {
  const r = await fetch(`${_sbUrl}/auth/v1/user`, {
    method: "PUT",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${recoveryAccessToken}`,
      apikey: _sbAnonKey,
    },
    body: JSON.stringify({ password }),
  });
  const d = await r.json().catch(() => ({}));
  if (!r.ok || d.error) throw new Error(authErrorMessage(r, d, "Couldn't set the new password"));
  return d;
}

export async function sbRefresh(refreshToken) {
  const r = await fetch(`${_sbUrl}/auth/v1/token?grant_type=refresh_token`, {
    method: "POST",
    headers: { "Content-Type": "application/json", apikey: _sbAnonKey },
    body: JSON.stringify({ refresh_token: refreshToken }),
  });
  const d = await r.json();
  if (!r.ok) {
    const msg = d.msg || d.error_description || (typeof d.error === 'string' ? d.error : (d.error && d.error.message)) || d.message || "Session expired";
    throw new Error(msg);
  }
  return d;
}

export async function sbSignOut() {
  if (!_authSession?.access_token) return;
  await fetch(`${_sbUrl}/auth/v1/logout`, {
    method: "POST",
    headers: { Authorization: `Bearer ${_authSession.access_token}`, apikey: _sbAnonKey },
  }).catch(() => {});
  saveSession(null);
}

/* ---------- Guest mode (local-only vault) ---------- */
const GUEST_PREFS_KEY = 'bv_guest_prefs';
const GUEST_COLLECTION_KEY = 'bv_guest_collection';
const GUEST_WISHLIST_KEY = 'bv_guest_wishlist';
const GUEST_FIG_DETAILS_KEY = 'bv_guest_fig_details';
// Sales a guest recorded with "Mark as sold": the holding leaves the vault and
// the realized gain stays on this device (Insights, Vault "What changed").
const GUEST_SALES_KEY = 'bv_guest_sales';

const SET_FIELDS = [
  'set_num','name','theme','year','pieces','minifigs','retail_price','current_value',
  // Blended market valuation (v2) — MUST be kept so a guest vault card shows the
  // SAME price the catalog/detail show (both prefer market_value over the formula
  // current_value). Dropping these made the vault fall back to current_value and
  // disagree with the catalog for the same set.
  'market_value','blended_value','market_value_confidence',
  'forecast_2y','forecast_5y','image_url','retired','retirement_risk_score','lego_retiring_soon','exit_date','used_value',
  'ebay_value','ebay_new_value','ebay_used_value','ebay_new_qty','ebay_used_qty',
  'ebay_new_cached_at','ebay_used_cached_at','cached_at','valuation_method','bl_new_value','bl_new_qty','bl_used_qty',
  'source','brickset','trend','market_sources','primary_value_source','confidence',
  'value_withheld','coming_soon','upcoming_price','be_retail','retail_local',
  'freshness','valuation_explanation','valuation_expires_at','ebay_cached_at'
];

export function isGuestMode() {
  return !_authSession?.access_token;
}

function readLocalJSON(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch {
    return fallback;
  }
}

function writeLocalJSON(key, value) {
  try { localStorage.setItem(key, JSON.stringify(value)); } catch {}
}

function nowISO() {
  return new Date().toISOString();
}

function numberOrNull(v) {
  if (v === '' || v == null) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function boolValue(v, fallback = true) {
  if (v === 0 || v === false || v === 'false') return false;
  if (v === 1 || v === true || v === 'true') return true;
  return fallback;
}

function pickSetFields(set = {}) {
  const out = {};
  for (const k of SET_FIELDS) {
    if (set[k] !== undefined) out[k] = set[k];
  }
  // Keep the condition prices, not the full evidence and forecast payload.
  if (set.valuation) {
    out.valuation = {
      read_enabled: !!set.valuation.read_enabled,
      new: { fair_value: set.valuation.new?.fair_value ?? null },
      used: { fair_value: set.valuation.used?.fair_value ?? null },
    };
  }
  return out;
}

function readGuestCollection() {
  return readLocalJSON(GUEST_COLLECTION_KEY, []);
}

function writeGuestCollection(items) {
  localStorage.setItem(GUEST_COLLECTION_KEY, JSON.stringify(items));
}

function readGuestWishlist() {
  return readLocalJSON(GUEST_WISHLIST_KEY, []);
}

function writeGuestWishlist(items) {
  writeLocalJSON(GUEST_WISHLIST_KEY, items);
}

function readGuestFigDetails() {
  const details = readLocalJSON(GUEST_FIG_DETAILS_KEY, {});
  if (!details || typeof details !== 'object' || Array.isArray(details)) return {};
  return Object.fromEntries(Object.entries(details).map(([key, fig]) => {
    const value = fig && typeof fig === 'object' && !Array.isArray(fig) ? fig : { fig_num: key };
    const rawHolding = Object.hasOwn(value, 'holding') ? value.holding : (state.ownedFigs.has(key) ? value : null);
    const holding = normalizeMinifigHolding(rawHolding);
    return [key, holding ? { ...value, holding, quantity: holding.quantity, owned_qty: holding.quantity } : value];
  }));
}

function writeGuestFigDetails(details) {
  writeLocalJSON(GUEST_FIG_DETAILS_KEY, projectGuestFigDetails(details));
}

function projectGuestFigDetails(details) {
  return Object.fromEntries(Object.entries(details).map(([key, fig]) => {
    const value = fig && typeof fig === 'object' && !Array.isArray(fig) ? fig : { fig_num: key };
    const rawHolding = Object.hasOwn(value, 'holding') ? value.holding : (state.ownedFigs.has(key) ? value : null);
    const holding = normalizeMinifigHolding(rawHolding);
    return [key, holding ? { ...value, holding, quantity: holding.quantity, owned_qty: holding.quantity } : value];
  }));
}

function writeGuestFigDetailsStrict(details) {
  localStorage.setItem(GUEST_FIG_DETAILS_KEY, JSON.stringify(projectGuestFigDetails(details)));
}

function persistGuestFigHoldingMutation(details, ownedFigs) {
  const previousDetails = localStorage.getItem(GUEST_FIG_DETAILS_KEY);
  const previousOwned = localStorage.getItem('bv_figs');
  try {
    writeGuestFigDetailsStrict(details);
    localStorage.setItem('bv_figs', JSON.stringify([...ownedFigs]));
  } catch (error) {
    try {
      if (previousDetails == null) localStorage.removeItem(GUEST_FIG_DETAILS_KEY);
      else localStorage.setItem(GUEST_FIG_DETAILS_KEY, previousDetails);
      if (previousOwned == null) localStorage.removeItem('bv_figs');
      else localStorage.setItem('bv_figs', previousOwned);
    } catch {}
    throw error;
  }
}

function rememberGuestFigDetails(figs = []) {
  const details = readGuestFigDetails();
  let changed = false;
  for (const fig of figs) {
    if (!fig?.fig_num) continue;
    const existing = details[fig.fig_num];
    details[fig.fig_num] = existing?.holding
      ? { ...fig, holding: existing.holding, quantity: existing.holding.quantity, owned_qty: existing.holding.quantity }
      : fig;
    changed = true;
  }
  if (changed) writeGuestFigDetails(details);
}

export function snapshotGuestVault() {
  return {
    collection: readGuestCollection(),
    wishlist: readGuestWishlist(),
    ownedFigs: readLocalJSON("bv_figs", []),
    figDetails: readGuestFigDetails(),
    prefs: readLocalJSON(GUEST_PREFS_KEY, {}),
  };
}

function guestSnapshotHasData(snapshot = {}) {
  return !!(
    snapshot.collection?.length ||
    snapshot.wishlist?.length ||
    snapshot.ownedFigs?.length ||
    Object.values(snapshot.figDetails || {}).some(fig => normalizeMinifigHolding(fig?.holding)) ||
    Object.keys(snapshot.prefs || {}).length
  );
}

function clearGuestVault() {
  try {
    localStorage.removeItem(GUEST_COLLECTION_KEY);
    localStorage.removeItem(GUEST_WISHLIST_KEY);
    localStorage.removeItem(GUEST_FIG_DETAILS_KEY);
    localStorage.removeItem(GUEST_PREFS_KEY);
    localStorage.removeItem('bv_guest_history');
    localStorage.removeItem(GUEST_SALES_KEY);
    localStorage.removeItem("bv_figs");
  } catch {}
}

export async function migrateGuestVault(snapshot = snapshotGuestVault()) {
  if (!_authSession?.access_token || !guestSnapshotHasData(snapshot)) return { migrated: 0, errors: [] };
  const migrationOwner = getSessionOwnerSnapshot();
  const assertMigrationOwner = () => {
    const current = getSessionOwnerSnapshot();
    if (current.userId !== migrationOwner.userId || current.generation !== migrationOwner.generation) {
      throw Object.assign(new Error('Account changed during guest migration'), { code: 'OUTBOX_OWNER_CHANGED' });
    }
  };
  const result = { migrated: 0, errors: [], collection: null, wishlist: 0, minifigs: 0 };

  // Keep the original guest vault as a backup. Retry only unconfirmed rows
  // so an already imported set or figure never becomes its own conflict.
  const pending = new Set((snapshot.collection || []).map((_, i) => i));
  const remaining = { wishlist: [], ownedFigs: [], figDetails: {}, prefs: {} };
  if (snapshot.collection?.length) {
    assertMigrationOwner();
    try {
      const totals = { imported: 0, skipped: 0, errors: [] };
      result.collection = totals;
      for (let i = 0; i < snapshot.collection.length; i += 500) {
        assertMigrationOwner();
        const rows = snapshot.collection.slice(i, i + 500);
        const receipt = await api("/api/collection/import", {
          method: "POST", body: { rows, overwrite: false, receipt: true }, offlineQueue: false,
        });
        assertMigrationOwner();
        const imported = Number(receipt?.imported || 0);
        totals.imported += imported;
        totals.skipped += Number(receipt?.skipped || 0);
        totals.errors.push(...(receipt?.errors || []));
        result.migrated += imported;
        // A 200 response may include collisions or unresolved catalog rows.
        // Leave the local copy intact until every row is accounted for.
        if (imported !== rows.length || receipt?.errors?.length || receipt?.skipped) {
          const accepted = new Set(Array.isArray(receipt?.accepted) ? receipt.accepted : []);
          if (accepted.size === imported && [...accepted].every(n => Number.isInteger(n) && n >= 0 && n < rows.length)) {
            for (const n of accepted) pending.delete(i + n);
          }
          result.errors.push(`Collection: ${imported}/${rows.length} imported. Local copies retained for review.`);
        } else {
          rows.forEach((_, n) => pending.delete(i + n));
        }
      }
    } catch (e) {
      if (e?.code === 'OUTBOX_OWNER_CHANGED') throw e;
      result.errors.push(`Collection: ${e.message}`);
    }
  }

  for (const item of snapshot.wishlist || []) {
    assertMigrationOwner();
    const setNum = String(item?.set_num || "").trim();
    if (!setNum) continue;
    try {
      // The guest's per-set switches travel in the same POST, so they survive
      // a queued (offline) create and can't be lost to a failed follow-up.
      await api("/api/wishlist", {
        method: "POST",
        body: {
          set_num: setNum,
          target_price: numberOrNull(item.target_price),
          notes: item.notes || null,
          ...Object.fromEntries(['notify_target', 'notify_retiring', 'notify_stock'].filter((key) => item[key] != null).map((key) => [key, item[key] !== 0])),
        },
      });
      assertMigrationOwner();
      result.wishlist++;
      result.migrated++;
    } catch (e) {
      if (e?.code === 'OUTBOX_OWNER_CHANGED') throw e;
      remaining.wishlist.push(item);
      result.errors.push(`Wishlist ${setNum}: ${e.message}`);
    }
  }

  const figDetails = snapshot.figDetails && typeof snapshot.figDetails === 'object' ? snapshot.figDetails : {};
  const figNums = [...new Set([
    ...(snapshot.ownedFigs || []),
    ...Object.keys(figDetails).filter(key => normalizeMinifigHolding(figDetails[key]?.holding)),
  ].map(v => String(v || "").trim()).filter(Boolean))];
  for (const figNum of figNums) {
    assertMigrationOwner();
    const retainFig = () => {
      remaining.ownedFigs.push(figNum);
      if (figDetails[figNum]) remaining.figDetails[figNum] = figDetails[figNum];
    };
    try {
      const holding = normalizeMinifigHolding(figDetails[figNum]?.holding) || {
        quantity: 1, condition: 'unknown', purchase_price: null, purchased_at: null, notes: null,
      };
      const existing = await api(`/api/minifigs/${encodeURIComponent(figNum)}`);
      assertMigrationOwner();
      if (existing?.holding) {
        retainFig();
        result.errors.push(`Minifig ${figNum}: already exists in this account; local details were kept for manual reconciliation`);
        continue;
      }
      const saved = await api(`/api/minifigs/${encodeURIComponent(figNum)}`, {
        method: "PUT",
        body: holding,
        retry: false,
        offlineQueue: false,
      });
      assertMigrationOwner();
      if (!confirmedMinifigHoldingResponse(saved, figNum)) throw new Error(t('minifigs.saveUnconfirmed'));
      result.minifigs++;
      result.migrated++;
    } catch (e) {
      if (e?.code === 'OUTBOX_OWNER_CHANGED') throw e;
      retainFig();
      result.errors.push(`Minifig ${figNum}: ${e.message}`);
    }
  }

  const prefs = snapshot.prefs || {};
  const prefPatch = {};
  if (prefs.display_name && prefs.display_name !== "Guest Collector") prefPatch.display_name = prefs.display_name;
  if (prefs.currency) prefPatch.currency = prefs.currency;
  if (prefs.retail_market) prefPatch.retail_market = prefs.retail_market;
  if (prefs.notify_price_drops !== undefined) prefPatch.notify_price_drops = !!prefs.notify_price_drops;
  for (const key of ['notify_sell_targets', 'notify_big_moves', 'notify_retiring', 'notify_back_in_stock', 'quiet_hours']) {
    if (typeof prefs[key] === 'boolean') prefPatch[key] = prefs[key];
  }
  if (Object.keys(prefPatch).length) {
    assertMigrationOwner();
    try {
      await api("/api/me", { method: "PATCH", body: prefPatch });
      assertMigrationOwner();
    } catch (e) {
      if (e?.code === 'OUTBOX_OWNER_CHANGED') throw e;
      remaining.prefs = prefs;
      result.errors.push(`Preferences: ${e.message}`);
    }
  }

  assertMigrationOwner();
  if (!result.errors.length) clearGuestVault();
  else result.remaining = { ...remaining, collection: (snapshot.collection || []).filter((_, i) => pending.has(i)) };
  if (result.migrated) invalidatePortfolio();
  return result;
}

function sameSetNum(a, b) {
  if (!a || !b) return false;
  const clean = s => String(s).replace(/-1$/, '');
  return String(a) === String(b) || clean(a) === clean(b);
}

function nextLocalId(items) {
  return items.reduce((m, item) => Math.max(m, Number(item.id) || 0), 0) + 1;
}

function guestCollectionEntry(setNum) {
  return readGuestCollection().find(item => sameSetNum(item.set_num, setNum)) || null;
}

function normalizeCollectionItem(item) {
  const quantity = Math.max(1, parseInt(String(item.quantity ?? 1), 10) || 1);
  const current = holdingValue(item);
  const paid = Number(item.purchase_price) || 0;
  let annualized = null;
  if (item.purchased_at && paid > 0 && current > 0) {
    const years = (Date.now() - new Date(item.purchased_at).getTime()) / (365.25 * 24 * 3600 * 1000);
    if (years >= 0.08) annualized = Math.pow(current / paid, 1 / years) - 1;
  }
  return {
    ...item,
    quantity,
    purchase_price: numberOrNull(item.purchase_price),
    retired: !!item.retired,
    is_complete: boolValue(item.is_complete, true),
    missing_pieces: parseInt(String(item.missing_pieces ?? 0), 10) || 0,
    annualized_roi: annualized,
    trend: item.trend || 'stable',
    slope_90d: Number(item.slope_90d) || 0,
  };
}

function guestCollectionPayload() {
  const items = readGuestCollection()
    .map(normalizeCollectionItem)
    .sort((a, b) => new Date(b.added_at || 0) - new Date(a.added_at || 0));
  const totalValue = items.reduce((s, r) => s + holdingValue(r) * Number(r.quantity || 1), 0);
  const totalPaid = items.reduce((s, r) => s + (Number(r.purchase_price) || 0) * Number(r.quantity || 1), 0);
  const minifigCount = items.reduce((s, r) => s + (Number(r.minifigs) || 0) * Number(r.quantity || 1), 0);
  const figDetails = readGuestFigDetails();
  const ownedFigNums = [...state.ownedFigs];
  const figCount = ownedFigNums.reduce((sum, num) => sum + (normalizeMinifigHolding(figDetails[num]?.holding)?.quantity || 1), 0);
  const figValue = ownedFigNums.reduce((s, num) => {
    const fig = figDetails[num];
    return s + (Number(fig?.current_value ?? fig?.value) || 0) * (normalizeMinifigHolding(fig?.holding)?.quantity || 1);
  }, 0);
  recordGuestSnapshot(totalValue, totalPaid, items.length);
  const sales = readLocalJSON(GUEST_SALES_KEY, []).filter(x => x && Number(x.sold_price) > 0);
  const realizedSales = sales.filter(x => x.cost_basis != null);
  return {
    ...(realizedSales.length ? {
      realized_gain: realizedSales.reduce((sum, x) => sum + (Number(x.sold_price) - (Number(x.sold_fees) || 0) - Number(x.cost_basis)), 0),
      realized_sales: realizedSales.length,
    } : {}),
    items,
    total_value: totalValue,
    total_paid: totalPaid,
    count: items.length,
    minifig_count: minifigCount,
    fig_value: figValue,
    fig_count: figCount,
    total_value_with_figs: totalValue + figValue,
  };
}

// Local daily portfolio snapshots so guests get the same history sparkline as
// members. Today's entry is overwritten on each load (values move during the
// day); older entries are immutable. Capped at a year.
const GUEST_HISTORY_KEY = 'bv_guest_history';

function recordGuestSnapshot(totalValue, totalPaid, setCount) {
  try {
    if (!setCount) return;
    const today = new Date().toISOString().slice(0, 10);
    const snapshots = readLocalJSON(GUEST_HISTORY_KEY, []).filter(s => s && s.snapshot_date);
    const idx = snapshots.findIndex(s => s.snapshot_date === today);
    const entry = { snapshot_date: today, total_value: totalValue, total_paid: totalPaid, set_count: setCount };
    if (idx >= 0) snapshots[idx] = entry;
    else snapshots.push(entry);
    snapshots.sort((a, b) => a.snapshot_date.localeCompare(b.snapshot_date));
    writeLocalJSON(GUEST_HISTORY_KEY, snapshots.slice(-365));
  } catch {}
}

// A brand-new guest vault shows "trend appears after the next daily snapshot"
// for up to 24h because the sparkline needs two points. Seed a same-day
// baseline (zero value) right before the first set lands so the chart renders
// immediately: day 1 = 0, today = real value. Older entries stay immutable.
function seedGuestHistoryBaseline() {
  try {
    const existing = readLocalJSON(GUEST_HISTORY_KEY, []).filter(s => s && s.snapshot_date);
    if (existing.length > 0) return;
    const today = new Date().toISOString().slice(0, 10);
    writeLocalJSON(GUEST_HISTORY_KEY, [
      { snapshot_date: today, total_value: 0, total_paid: 0, set_count: 0 },
    ]);
  } catch {}
}

function guestHistoryPayload(path) {
  const url = new URL(path, location.origin);
  const days = Math.min(parseInt(url.searchParams.get('days') || '90', 10) || 90, 365);
  const cutoff = new Date(Date.now() - days * 86400000).toISOString().slice(0, 10);
  const snapshots = readLocalJSON(GUEST_HISTORY_KEY, [])
    .filter(s => s && s.snapshot_date >= cutoff);
  // During early access every Pro feature is open to guests too (the welcome
  // screen and Pro page promise it), so the 1Y/All ranges aren't locked.
  return { snapshots, pro: earlyAccessPro() };
}

function readGuestPrefs() {
  const prefs = readLocalJSON(GUEST_PREFS_KEY, {});
  return {
    display_name: prefs.display_name || 'Guest Collector',
    currency: prefs.currency || 'USD',
    retail_market: prefs.retail_market || 'FR',
    notify_price_drops: prefs.notify_price_drops !== false,
    // Alert categories stay on this device for guests (no push/email without
    // an account); unset categories follow the master switch like the Worker.
    ...Object.fromEntries(GUEST_NOTIFY_KEYS.map((key) => [key, prefs[key] ?? (prefs.notify_price_drops !== false)])),
    quiet_hours: prefs.quiet_hours === true,
    quiet_start: Number.isInteger(prefs.quiet_start) ? prefs.quiet_start : 22,
    quiet_end: Number.isInteger(prefs.quiet_end) ? prefs.quiet_end : 8,
  };
}
const GUEST_NOTIFY_KEYS = ['notify_sell_targets', 'notify_big_moves', 'notify_retiring', 'notify_back_in_stock'];

function guestMe() {
  const prefs = readGuestPrefs();
  const p = guestCollectionPayload();
  return {
    ...prefs,
    handle: null,
    is_public: false,
    expose_public_value: false,
    is_admin: false,
    is_guest: true,
    ebay_configured: !!state.config?.status?.ebay,
    bricklink_configured: !!state.config?.status?.bricklink,
    brickeconomy_configured: !!state.config?.status?.brickeconomy,
    portfolio_stats: {
      set_count: p.count,
      total_value: p.total_value,
      total_paid: p.total_paid,
    },
  };
}

async function fetchGuestPublicJSON(path, opts = {}) {
  const geminiKey = getProviderCredential('gemini');
  const openaiKey = getProviderCredential('openai');
  const init = {
    method: opts.method || 'GET',
    headers: {
      "content-type": "application/json",
      ...(geminiKey ? { "X-Gemini-Key": geminiKey } : {}),
      ...(openaiKey ? { "X-OpenAI-Key": openaiKey } : {}),
      ...(opts.headers || {}),
    },
    body: opts.body ? JSON.stringify(opts.body) : undefined,
    signal: opts.signal,
  };
  const r = await fetch((window.WORKER_BASE || '') + path, init);
  if (!r.ok) {
    let msg = r.statusText;
    try {
      const b = await r.json();
      msg = b.error || msg;
      if (b.reason) msg += ': ' + b.reason;
    } catch {}
    throw new Error(msg);
  }
  if (r.status === 204) return null;
  return r.json();
}

function fetchGuestDetail(path) {
  const market = readGuestPrefs().retail_market;
  if (!market || market === 'FR') return fetchGuestPublicJSON(path);
  const url = new URL(path, location.origin);
  url.searchParams.set('market', market);
  return fetchGuestPublicJSON(url.pathname + url.search);
}

async function guestHydrateSet(setNum) {
  const sources = [
    ...Object.values(state.detail.cache || {}).map(hit => hit?.set),
    ...(state.portfolio?.items || []),
    ...(state.catalog?.items || []),
    ...(state.wishlist || []),
  ].filter(Boolean);
  let set = sources.find(s => sameSetNum(s.set_num, setNum));
  if (!set?.valuation) {
    try {
      const data = await fetchGuestDetail("/api/sets/" + encodeURIComponent(setNum));
      set = data?.set || data;
    } catch {}
  }
  return {
    set_num: set?.set_num || setNum,
    name: set?.name || `LEGO ${setNum}`,
    theme: set?.theme || '',
    year: set?.year || null,
    pieces: set?.pieces || 0,
    minifigs: set?.minifigs || 0,
    current_value: Number(set?.current_value) || 0,
    retail_price: numberOrNull(set?.retail_price),
    forecast_2y: numberOrNull(set?.forecast_2y),
    forecast_5y: numberOrNull(set?.forecast_5y),
    image_url: set?.image_url || null,
    retired: !!set?.retired,
    retirement_risk_score: Number(set?.retirement_risk_score) || 0,
    used_value: numberOrNull(set?.used_value),
    ebay_value: numberOrNull(set?.ebay_value),
    ebay_new_value: numberOrNull(set?.ebay_new_value),
    ebay_used_value: numberOrNull(set?.ebay_used_value),
    ebay_new_qty: numberOrNull(set?.ebay_new_qty),
    ebay_used_qty: numberOrNull(set?.ebay_used_qty),
    valuation_method: set?.valuation_method || 'local',
    ...pickSetFields(set || {}),
  };
}

async function guestAddCollection(body = {}) {
  const setNum = String(body.set_num || '').trim();
  if (!setNum) throw new Error('set_num required');
  const quantity = Math.max(1, parseInt(String(body.quantity ?? 1), 10) || 1);
  const validConditions = ['new', 'used_good', 'used_acceptable', 'sealed'];
  // Same default as the Worker: a quick add is a sealed box, not "opened".
  const condition = validConditions.includes(body.condition) ? body.condition : 'sealed';
  const items = readGuestCollection();
  const idx = items.findIndex(item => sameSetNum(item.set_num, setNum));
  const existing = idx >= 0 ? items[idx] : null;
  if (!existing && items.length === 0) seedGuestHistoryBaseline();
  const set = await guestHydrateSet(setNum);
  const item = normalizeCollectionItem({
    ...(existing || {}),
    ...pickSetFields(set),
    price_checked_at: set.valuation ? Date.now() : 0,
    id: existing?.id || nextLocalId(items),
    set_num: set.set_num || setNum,
    quantity,
    condition,
    purchase_price: body.purchase_price !== undefined ? numberOrNull(body.purchase_price) : (existing?.purchase_price ?? null),
    notes: body.notes !== undefined ? (body.notes || null) : (existing?.notes ?? null),
    purchased_at: body.purchased_at || existing?.purchased_at || null,
    storage_location: existing?.storage_location || null,
    acquisition_source: existing?.acquisition_source || null,
    is_complete: existing?.is_complete ?? true,
    missing_pieces: existing?.missing_pieces ?? 0,
    added_at: existing?.added_at || nowISO(),
    last_modified: nowISO(),
  });
  if (idx >= 0) items[idx] = item;
  else items.unshift(item);
  writeGuestCollection(items);
  // Same as the Worker: a set new to the vault leaves the wishlist.
  let removed = false;
  if (!existing) {
    const wl = readGuestWishlist();
    const kept = wl.filter(w => !sameSetNum(w.set_num, item.set_num));
    if (kept.length !== wl.length) { writeGuestWishlist(kept); removed = true; }
  }
  return removed ? { item, removed_from_wishlist: true } : { item };
}

function guestPatchCollection(ref, body = {}) {
  const items = readGuestCollection();
  // Match by id OR set_num — legacy/imported guest items may have no id, in
  // which case the client addresses them by set_num (see selRef in portfolio.js).
  const idx = items.findIndex(item => String(item.id) === String(ref) || sameSetNum(item.set_num, ref));
  if (idx < 0) throw new Error('Not found');
  const allowed = ['quantity','condition','purchase_price','purchased_at','notes','storage_location','acquisition_source','is_complete','missing_pieces'];
  const next = { ...items[idx] };
  for (const key of allowed) {
    if (!(key in body)) continue;
    next[key] = key === 'purchase_price' ? numberOrNull(body[key]) : body[key];
  }
  next.quantity = Math.max(1, parseInt(String(next.quantity ?? 1), 10) || 1);
  next.is_complete = boolValue(next.is_complete, true);
  next.missing_pieces = parseInt(String(next.missing_pieces ?? 0), 10) || 0;
  next.last_modified = nowISO();
  items[idx] = normalizeCollectionItem(next);
  writeGuestCollection(items);
  return { item: items[idx] };
}

// Mirrors POST /api/collection/sell: the whole holding is sold for one total
// price (all copies), recorded locally, and leaves the vault.
function guestSellCollection(body = {}) {
  const setNum = String(body.set_num || '').trim();
  if (!setNum) throw new Error('set_num required');
  const soldPrice = Number(body.sold_price);
  if (!Number.isFinite(soldPrice) || soldPrice <= 0) throw new Error('sold_price must be a number > 0');
  const today = new Date().toISOString().slice(0, 10);
  const soldAt = body.sold_at ?? today;
  if (typeof soldAt !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(soldAt) ||
      !Number.isFinite(Date.parse(soldAt)) || new Date(soldAt).toISOString().slice(0, 10) !== soldAt || soldAt > today) {
    throw new Error(t('bvSet.invalidSaleDate'));
  }
  const saleMarket = body.sale_market ?? null;
  if (saleMarket !== null && !MARKETS.includes(saleMarket)) throw new Error(t('bvSet.invalidSaleMarket'));
  const fees = body.sold_fees == null ? null : Number(body.sold_fees);
  if (fees != null && (!Number.isFinite(fees) || fees < 0 || fees >= soldPrice)) throw new Error('sold_fees must be a number >= 0 and below the sold price');
  const items = readGuestCollection();
  const holding = items.find(item => sameSetNum(item.set_num, setNum));
  if (!holding) throw new Error('Set not in your vault');
  const qty = Math.max(1, parseInt(String(holding.quantity ?? 1), 10) || 1);
  const paid = numberOrNull(holding.purchase_price);
  const sales = readLocalJSON(GUEST_SALES_KEY, []);
  sales.push({
    id: nextLocalId(sales), set_num: holding.set_num, name: holding.name || null, quantity: qty,
    condition: holding.condition || null, cost_basis: paid != null ? paid * qty : null,
    purchased_at: holding.purchased_at || null, sold_price: soldPrice, sold_fees: fees, sold_at: soldAt, sale_market: saleMarket,
  });
  writeLocalJSON(GUEST_SALES_KEY, sales.slice(-500));
  writeGuestCollection(items.filter(item => item !== holding));
  return { ok: true, set_num: holding.set_num, sold_price: soldPrice, sold_at: soldAt, sold_fees: fees };
}

function guestDeleteCollection(ref) {
  const items = readGuestCollection();
  // Remove the row matching by id OR set_num (legacy items may lack an id).
  writeGuestCollection(items.filter(item => String(item.id) !== String(ref) && !sameSetNum(item.set_num, ref)));
  return null;
}

// Re-read after the network request so concurrent edits and deletions survive.
function refreshGuestPrices(updates, checkedAt = Date.now()) {
  if (!isGuestMode() || !updates.size) return false;
  const items = readGuestCollection();
  let changed = false;
  let checked = false;
  for (const item of items) {
    if (Number(item.price_checked_at) > checkedAt) continue;
    const set = updates.get(item.set_num);
    if (!set?.set_num || !sameSetNum(set.set_num, item.set_num)) continue;
    const fields = pickSetFields(set);
    if (!fields.valuation && !fields.value_withheld && !(holdingValue(fields) > 0)) continue;
    checked = true;
    item.price_checked_at = checkedAt;
    for (const key of ['valuation','value_withheld','current_value','market_value','blended_value',
      'used_value','ebay_used_value','bl_new_qty','bl_new_value','coming_soon','upcoming_price','retail_local']) {
      if (JSON.stringify(fields[key]) === JSON.stringify(item[key])) continue;
      if (fields[key] === undefined) delete item[key];
      else item[key] = fields[key];
      changed = true;
    }
  }
  if (checked) writeGuestCollection(items);
  if (changed) state.portfolio = null;
  return changed;
}

export async function backfillGuestVault() {
  if (!isGuestMode()) return false;
  const owner = getSessionOwnerSnapshot();
  const items = readGuestCollection();
  let maxId = items.reduce((m, it) => Math.max(m, Number(it.id) || 0), 0);
  let changed = false;
  for (const it of items) {
    if (!it.id) { it.id = ++maxId; changed = true; }
  }
  if (changed) { writeGuestCollection(items); state.portfolio = null; }
  // Limit background traffic. Failed or outstanding rows retry on next boot.
  const checkedAt = Date.now();
  const lastCheck = item => Number(item.price_checked_at) || 0;
  const missing = items.filter(it => checkedAt - lastCheck(it) >= 86400000)
    .sort((a, b) => lastCheck(a) - lastCheck(b));
  const updates = new Map();
  for (const it of missing.slice(0, 40)) {
    if (!isGuestMode() || owner.generation !== getSessionOwnerSnapshot().generation) return false;
    try {
      const data = await fetchGuestDetail('/api/sets/' + encodeURIComponent(it.set_num));
      updates.set(it.set_num, data?.set || data);
    } catch { /* offline: keep local prices */ }
  }
  if (owner.generation !== getSessionOwnerSnapshot().generation) return false;
  return refreshGuestPrices(updates, checkedAt) || changed;
}

async function guestImportCollection(rows = [], overwrite = false) {
  if (!Array.isArray(rows) || rows.length === 0) throw new Error('rows array required');
  if (rows.length > 500) throw new Error('max 500 rows per import');
  const before = readGuestCollection();
  const seen = new Set(before.map(item => String(item.set_num || '').replace(/-1$/, '')));
  let imported = 0;
  let skipped = 0;
  const errors = [];
  for (const row of rows) {
    const setNum = String(row?.set_num || '').trim();
    if (!setNum) { errors.push({ row, reason: 'missing set_num' }); continue; }
    const key = setNum.replace(/-1$/, '');
    if (!overwrite && seen.has(key)) { skipped++; continue; }
    try {
      await guestAddCollection(row);
      seen.add(key);
      imported++;
    } catch (e) {
      skipped++;
      errors.push({ set_num: setNum, reason: e.message });
    }
  }
  return { imported, skipped, errors: errors.slice(0, 20), allDuplicates: imported === 0 && skipped === rows.length };
}

function guestCollectionCSV() {
  const headers = [
    'set_num','name','theme','year','pieces','minifigs',
    'condition','quantity','purchase_price','purchased_at',
    'current_value','retail_price','roi_pct',
    'storage_location','acquisition_source',
    'is_complete','missing_pieces','notes','added_at',
  ];
  const csvCell = (v) => {
    if (v == null) return '';
    const s = String(v);
    return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  };
  const rows = guestCollectionPayload().items.map(r => {
    const pp = Number(r.purchase_price);
    const cv = holdingValue(r);
    const roi = pp > 0 && cv > 0 ? ((cv - pp) / pp * 100).toFixed(2) : '';
    return [
      r.set_num, r.name, r.theme, r.year, r.pieces, r.minifigs,
      r.condition, r.quantity, r.purchase_price ?? '', r.purchased_at ? String(r.purchased_at).slice(0, 10) : '',
      cv || '', r.retail_price ?? '', roi,
      r.storage_location ?? '', r.acquisition_source ?? '',
      r.is_complete == null ? 'true' : String(!!r.is_complete), r.missing_pieces ?? 0,
      r.notes ?? '', r.added_at ? String(r.added_at).slice(0, 10) : '',
    ].map(csvCell).join(',');
  });
  return [headers.join(','), ...rows].join('\n');
}

export function guestCollectionCSVBlob() {
  return new Blob([guestCollectionCSV()], { type: 'text/csv' });
}

async function guestAddWishlist(body = {}) {
  const setNum = String(body.set_num || '').trim();
  if (!setNum) throw new Error('set_num required');
  const items = readGuestWishlist();
  const idx = items.findIndex(item => sameSetNum(item.set_num, setNum));
  const existing = idx >= 0 ? items[idx] : null;
  const set = await guestHydrateSet(setNum);
  const item = {
    ...(existing || {}),
    ...pickSetFields(set),
    id: existing?.id || nextLocalId(items),
    set_num: set.set_num || setNum,
    target_price: body.target_price !== undefined ? numberOrNull(body.target_price) : (existing?.target_price ?? null),
    notes: body.notes !== undefined ? (body.notes || null) : (existing?.notes ?? null),
    added_at: existing?.added_at || nowISO(),
    alerted_at: null,
  };
  if (idx >= 0) items[idx] = item;
  else items.unshift(item);
  writeGuestWishlist(items);
  return { item };
}

function guestWishlistPayload() {
  return { wishlist: readGuestWishlist(), unread_alerts: [] };
}

async function guestMinifigs(path) {
  const url = new URL(path, location.origin);
  const ownedFilter = url.searchParams.get('owned');
  const limit = Math.min(parseInt(url.searchParams.get('limit') || '30', 10), 100);
  const offset = Math.max(parseInt(url.searchParams.get('offset') || '0', 10), 0);
  const details = readGuestFigDetails();
  if (ownedFilter === 'yes') {
    const owned = [...state.ownedFigs].map(num => details[num]).filter(Boolean);
    // Same shape as the signed-in list: owned_qty + the holding's purchase_price.
    const page = owned.slice(offset, offset + limit).map(fig => {
      const holding = normalizeMinifigHolding(fig.holding);
      return { ...fig, owned_qty: holding?.quantity || 1, purchase_price: holding?.purchase_price ?? null };
    });
    return { minifigs: page, total: owned.length, hasMore: offset + page.length < owned.length };
  }
  const publicUrl = new URL(path, location.origin);
  publicUrl.searchParams.delete('owned');
  const data = await fetchGuestPublicJSON(publicUrl.pathname + publicUrl.search);
  let figs = (data.minifigs || []).map(fig => ({ ...fig, owned_qty: state.ownedFigs.has(fig.fig_num) ? (normalizeMinifigHolding(details[fig.fig_num]?.holding)?.quantity || 1) : 0 }));
  rememberGuestFigDetails(figs);
  if (ownedFilter === 'no') figs = figs.filter(fig => !state.ownedFigs.has(fig.fig_num));
  return { ...data, minifigs: figs, total: ownedFilter === 'no' ? Math.max(0, (data.total || figs.length) - state.ownedFigs.size) : data.total };
}

function guestAdvisorResponse(q = '') {
  const p = guestCollectionPayload();
  const items = (p.items || []).map((i) => ({ ...i, current_value: holdingValue(i) }));
  // Amounts in the currency the app shows (they used to be hard-coded "$").
  const money = (usd) => fmtMoney(Number(usd) || 0, { cents: 0 });
  const label = (s) => `${s.name} (${s.set_num})`;
  const topValue = items.slice().sort((a, b) => (Number(b.current_value) || 0) - (Number(a.current_value) || 0)).slice(0, 3);
  const topRoi = items
    .filter(i => Number(i.purchase_price) > 0 && Number(i.current_value) > 0)
    .map(i => ({ ...i, roi: (Number(i.current_value) - Number(i.purchase_price)) / Number(i.purchase_price) }))
    .sort((a, b) => b.roi - a.roi)
    .slice(0, 3);
  const prompt = String(q || '').toLowerCase();
  const has = (...words) => words.some(w => prompt.includes(w));
  // A set named in the question, by number or by name.
  const named = items.find(i => {
    const num = String(i.set_num || '').replace(/-\d+$/, '').toLowerCase();
    const name = String(i.name || '').toLowerCase();
    return (num && prompt.includes(num)) || (name.length > 3 && prompt.includes(name));
  });
  const signIn = ' Sign in for full AI answers to any question.';
  let text = '';
  if (!items.length) {
    text = "You are in guest mode, so I can use local data on this device only. Add a few sets to your vault and I can summarize value, themes, ROI, retiring sets and sell candidates here." + signIn;
  } else if (has('retir')) {
    // Same rule as the set page's "Retiring soon" status: LEGO's flag, an
    // announced exit date ahead, or a high retirement-risk score.
    const retiringSoon = (i) => !i.retired && (Number(i.lego_retiring_soon) === 1 || i.lego_retiring_soon === true
      || Date.parse(i.exit_date) > Date.now() || Number(i.retirement_risk_score) >= 60);
    const retiring = items.filter(retiringSoon)
      .sort((a, b) => Number(b.lego_retiring_soon || 0) - Number(a.lego_retiring_soon || 0) || Number(b.retirement_risk_score || 0) - Number(a.retirement_risk_score || 0));
    const retired = items.filter(i => i.retired);
    const parts = [];
    const exitNote = (i) => (Date.parse(i.exit_date) > Date.now() ? ` (expected to leave shops by ${new Date(i.exit_date).toLocaleDateString(undefined, { month: 'short', year: 'numeric' })})` : '');
    if (retiring.length) parts.push(`Likely to retire soon: ${retiring.slice(0, 5).map(i => label(i) + exitNote(i)).join(', ')}. Sealed copies of retiring sets usually gain value once shops run out.`);
    else parts.push('None of your sets is flagged as retiring soon right now.');
    if (retired.length) parts.push(`Already retired: ${retired.slice(0, 5).map(label).join(', ')}.`);
    parts.push('See Discover → Retiring soon for every set about to leave the shelves.');
    text = parts.join(' ');
  } else if (named && !has('sell', 'roi', 'gain')) {
    const v = Number(named.current_value) || 0;
    const paid = Number(named.purchase_price) || 0;
    const qty = Number(named.quantity) || 1;
    text = `${label(named)}: about ${money(v)} each${qty > 1 ? `, ${money(v * qty)} for your ${qty} copies` : ''}.`
      + (paid > 0 ? ` You paid ${money(paid)} each, ${v >= paid ? 'a gain' : 'a loss'} of ${money(Math.abs(v - paid) * qty)} on paper.` : '')
      + (named.retired ? ' It is retired.' : (Number(named.lego_retiring_soon) === 1 || named.lego_retiring_soon === true || Date.parse(named.exit_date) > Date.now() || Number(named.retirement_risk_score) >= 60) ? ' It is likely to retire soon.' : '');
  } else if (has('sell')) {
    text = `Guest-mode readout: your vault has ${p.count} sets worth about ${money(p.total_value)}. Start sell reviews with ${topValue.map(label).join(', ') || 'your highest-value sets'}, then check condition and recent market price before listing.`;
  } else if (has('roi', 'gain', 'profit')) {
    text = topRoi.length
      ? `Your strongest local ROI leaders are ${topRoi.map(s => `${s.name} at ${(s.roi * 100).toFixed(1)}%`).join(', ')}. Sets without a purchase price are excluded from this ROI view.`
      : "I need purchase prices before I can rank ROI. Add purchase prices in each set's Your copy sheet and I will calculate gains locally.";
  } else {
    const themes = {};
    for (const item of items) themes[item.theme || 'Other'] = (themes[item.theme || 'Other'] || 0) + Number(item.quantity || 1);
    const topTheme = Object.entries(themes).sort((a, b) => b[1] - a[1])[0];
    text = `In guest mode I answer from the data on this device: value, gains, selling and retiring sets. Your vault: ${p.count} sets, about ${money(p.total_value)} market value, ${money(p.total_paid)} invested. ${topTheme ? `Your largest theme is ${topTheme[0]} with ${topTheme[1]} set${topTheme[1] === 1 ? '' : 's'}.` : ''}` + signIn;
  }
  const enc = new TextEncoder();
  return new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(enc.encode(`data: ${JSON.stringify({ text })}\n\n`));
      controller.enqueue(enc.encode(`data: ${JSON.stringify({ done: true })}\n\n`));
      controller.close();
    }
  }), { headers: { 'Content-Type': 'text/event-stream' } });
}

async function guestSetDetail(path) {
  const setNum = decodeURIComponent(path.split('/').pop() || '');
  const localEntry = guestCollectionEntry(setNum);
  try {
    const data = await fetchGuestDetail(path);
    const set = data?.set || data;
    if (localEntry) {
      try { refreshGuestPrices(new Map([[localEntry.set_num, set]])); }
      catch { /* A full device must not prevent viewing the live price. */ }
    }
    return { ...data, set, entry: guestCollectionEntry(set?.set_num || setNum) };
  } catch (e) {
    if (localEntry) return { set: pickSetFields(localEntry), entry: localEntry };
    throw e;
  }
}

async function guestApi(path, opts = {}, streamMode = false) {
  const method = (opts.method || 'GET').toUpperCase();
  const url = new URL(path, location.origin);
  const pathname = url.pathname;
  const body = opts.body || {};

  if (pathname === '/api/me') {
    if (method === 'GET') return { handled: true, value: guestMe() };
    if (method === 'PATCH') {
      if ('handle' in body || 'is_public' in body || 'expose_public_value' in body) {
        throw new Error('Sign in to create a public profile');
      }
      const prefs = readGuestPrefs();
      if (body.display_name && String(body.display_name).length > 40) throw new Error('display_name max 40 chars');
      if (body.display_name !== undefined && !String(body.display_name || '').trim()) throw new Error('Display name cannot be empty');
      const next = {
        ...prefs,
        ...(body.display_name !== undefined ? { display_name: String(body.display_name).trim() } : {}),
        ...(body.currency !== undefined ? { currency: String(body.currency || 'USD') } : {}),
        ...(body.retail_market !== undefined ? { retail_market: String(body.retail_market || 'FR').toUpperCase() } : {}),
        ...(body.notify_price_drops !== undefined ? { notify_price_drops: !!body.notify_price_drops } : {}),
        ...Object.fromEntries([...GUEST_NOTIFY_KEYS, 'quiet_hours'].filter((key) => body[key] !== undefined).map((key) => [key, !!body[key]])),
        ...Object.fromEntries(['quiet_start', 'quiet_end'].filter((key) => Number.isInteger(body[key]) && body[key] >= 0 && body[key] <= 23).map((key) => [key, body[key]])),
      };
      writeLocalJSON(GUEST_PREFS_KEY, next);
      state.me = guestMe();
      return { handled: true, value: { ok: true } };
    }
  }

  // Kids Mode play layer (built/favourite marks, daily game, badges) lives in
  // localStorage for guests; lib/kids-guest.js mirrors routes/kids.ts.
  if (pathname.startsWith('/api/kids/')) {
    const { guestKids } = await import('./lib/kids-guest.js');
    return { handled: true, value: guestKids(pathname, method, body, readGuestCollection()) };
  }
  if (pathname === '/api/google/status' && method === 'GET') {
    return { handled: true, value: { connected: false, spreadsheet_id: null } };
  }
  if (pathname.startsWith('/api/google/')) {
    throw new Error('Sign in to sync with Google Sheets');
  }

  if (pathname === '/api/collection') {
    if (method === 'GET') return { handled: true, value: guestCollectionPayload() };
    if (method === 'POST') return { handled: true, value: await guestAddCollection(body) };
  }
  if (pathname === '/api/collection/history' && method === 'GET') {
    return { handled: true, value: guestHistoryPayload(path) };
  }
  if (pathname === '/api/collection/sell' && method === 'POST') {
    return { handled: true, value: guestSellCollection(body) };
  }
  if (pathname === '/api/collection/import' && method === 'POST') {
    return { handled: true, value: await guestImportCollection(body.rows, !!body.overwrite) };
  }
  const collectionMatch = pathname.match(/^\/api\/collection\/([^/]+)$/);
  if (collectionMatch) {
    // Callers may percent-encode the ref ("guest%3A75192-1"); match on the
    // decoded id, or the delete silently matches nothing.
    let ref = collectionMatch[1];
    try { ref = decodeURIComponent(ref); } catch { /* keep the raw ref */ }
    if (method === 'PATCH') return { handled: true, value: guestPatchCollection(ref, body) };
    if (method === 'DELETE') return { handled: true, value: guestDeleteCollection(ref) };
  }

  if (method === 'POST' && pathname.endsWith('/acknowledge-alert')) {
    const m = pathname.match(/^\/api\/wishlist\/([^/]+)\/acknowledge-alert$/);
    if (m) {
      const items = readGuestWishlist();
      const item = items.find((x) => String(x.id) === m[1]);
      if (!item) return { handled: true, value: null };
      item.acknowledged_at = new Date().toISOString();
      writeGuestWishlist(items);
      return { handled: true, value: { ok: true, id: Number(m[1]) } };
    }
  }

  if (pathname === '/api/wishlist') {
    if (method === 'GET') return { handled: true, value: guestWishlistPayload() };
    if (method === 'POST') return { handled: true, value: await guestAddWishlist(body) };
  }
  const bySetMatch = pathname.match(/^\/api\/wishlist\/by-set\/([^/]+)$/);
  if (bySetMatch && method === 'DELETE') {
    let ref = bySetMatch[1];
    try { ref = decodeURIComponent(ref); } catch { /* keep the raw ref */ }
    writeGuestWishlist(readGuestWishlist().filter(item => !sameSetNum(item.set_num, ref)));
    return { handled: true, value: null };
  }
  const wishlistMatch = pathname.match(/^\/api\/wishlist\/([^/]+)$/);
  if (wishlistMatch) {
    if (method === 'DELETE') {
      writeGuestWishlist(readGuestWishlist().filter(item => String(item.id) !== String(wishlistMatch[1])));
      return { handled: true, value: null };
    }
    if (method === 'POST') return { handled: true, value: { ok: true } };
    if (method === 'PATCH') {
      // Price alert sheet on a guest vault: same validation as the Worker.
      const items = readGuestWishlist();
      const item = items.find((x) => String(x.id) === String(wishlistMatch[1]));
      if (!item) throw new Error('Not found');
      if (body.target_price !== undefined) {
        const tp = body.target_price;
        if (tp !== null && !(typeof tp === 'number' && Number.isFinite(tp) && tp > 0)) throw new Error('Target price must be a positive number or null');
        item.target_price = tp;
        item.acknowledged_at = null;
      }
      for (const key of ['notify_target', 'notify_retiring', 'notify_stock']) {
        if (body[key] !== undefined) item[key] = body[key] ? 1 : 0;
      }
      writeGuestWishlist(items);
      return { handled: true, value: { item } };
    }
  }

  if (pathname === '/api/minifigs' && method === 'GET') {
    return { handled: true, value: await guestMinifigs(path) };
  }
  if (pathname === '/api/minifigs/export' && method === 'GET') {
    const details = readGuestFigDetails();
    const rows = [...state.ownedFigs].map(figNum => details[figNum]).filter(fig => fig?.holding);
    return { handled: true, value: new Blob([minifigHoldingsCSV(rows)], { type: 'text/csv' }) };
  }
  const figMatch = pathname.match(/^\/api\/minifigs\/([^/]+)$/);
  if (figMatch) {
    const figNum = decodeURIComponent(figMatch[1]);
    const isFigDetail = !['series', 'rare-finds', 'export'].includes(figNum);
    if (method === 'GET' && isFigDetail) {
      const details = readGuestFigDetails();
      let fig = details[figNum] || state.blind.items.find(item => item.fig_num === figNum) || null;
      if (!fig) {
        const data = await fetchGuestPublicJSON(path);
        fig = data?.minifig || data || null;
        if (fig?.fig_num) rememberGuestFigDetails([fig]);
      }
      const holding = state.ownedFigs.has(figNum) ? normalizeMinifigHolding(readGuestFigDetails()[figNum]?.holding) : null;
      return { handled: true, value: { minifig: fig ? { ...fig, owned_qty: holding?.quantity || 0 } : null, holding } };
    }
    if (method === 'PUT' && isFigDetail) {
      const details = readGuestFigDetails();
      const fig = details[figNum] || state.blind.items.find(f => f.fig_num === figNum) || { fig_num: figNum };
      const holding = mergeMinifigHolding(details[figNum]?.holding, body);
      details[figNum] = { ...fig, quantity: holding.quantity, owned_qty: holding.quantity, holding };
      const nextOwned = new Set(state.ownedFigs);
      nextOwned.add(figNum);
      persistGuestFigHoldingMutation(details, nextOwned);
      state.ownedFigs.add(figNum);
      return { handled: true, value: { ok: true, fig_num: figNum, quantity: holding.quantity, holding } };
    }
    if (method === 'DELETE' && isFigDetail) {
      const details = readGuestFigDetails();
      if (details[figNum]) {
        const { holding: _holding, quantity: _quantity, owned_qty: _ownedQty, ...catalog } = details[figNum];
        details[figNum] = { ...catalog, holding: null };
      }
      const nextOwned = new Set(state.ownedFigs);
      nextOwned.delete(figNum);
      persistGuestFigHoldingMutation(details, nextOwned);
      state.ownedFigs.delete(figNum);
      return { handled: true, value: null };
    }
  }

  if (pathname === '/api/advisor' && method === 'POST' && streamMode) {
    return { handled: true, value: guestAdvisorResponse(body.q || '') };
  }

  if (/^\/api\/sets\/[^/]+$/.test(pathname) && method === 'GET') {
    return { handled: true, value: await guestSetDetail(path) };
  }

  if (pathname.startsWith('/api/admin/') || pathname.startsWith('/api/users/')) {
    throw new Error('Sign in to use this feature');
  }

  return { handled: false };
}

/* ---------- API ---------- */
// Bounded route key for error telemetry: "/api/sets/10305-1/offers?x" ->
// "sets/:id/offers". Ids (anything with a digit) collapse so the D1 mirror's
// primary key stays small.
export function apiRouteKey(path) {
  const segs = String(path || '').split('?')[0].split('/').filter(Boolean);
  if (segs[0] === 'api') segs.shift();
  return segs.slice(0, 3).map((s) => (/\d/.test(s) ? ':id' : s)).join('/').slice(0, 28);
}

export async function api(path, opts = {}) {
  const token = _authSession?.access_token;
  const requestOwner = getSessionOwnerSnapshot();
  const requestRefreshToken = _authSession?.refresh_token;
  const ownerChanged = () => Object.assign(new Error('Account changed during request'), { code: 'OUTBOX_OWNER_CHANGED' });
  const assertRequestOwner = () => {
    const current = getSessionOwnerSnapshot();
    if (current.userId !== requestOwner.userId || current.generation !== requestOwner.generation) throw ownerChanged();
  };
  const streamMode = opts.stream === true;
  if (!token) {
    const guest = await guestApi(path, opts, streamMode);
    if (guest.handled) { assertRequestOwner(); return guest.value; }
  }
  const geminiKey = getProviderCredential('gemini');
  const openaiKey = getProviderCredential('openai');
  const platform = globalThis.window?.Capacitor?.isNativePlatform?.() ? 'android' : 'web';
  // Android scans carry a Play Integrity attestation (lib/play-attest.js).
  let attestation = '';
  if (platform === 'android' && token && String(path).startsWith('/api/scan')) {
    try {
      const [{ ensureAttestation }, { getCapacitorPlugin }] = await Promise.all([
        import('./lib/play-attest.js'),
        import('./lib/native-auth.js'),
      ]);
      attestation = await ensureAttestation(requestOwner.userId, api, getCapacitorPlugin('PlayIntegrity'));
    } catch { /* best-effort: scan without it */ }
  }
  // rawBody sends a plain-text body verbatim (e.g. a tab-separated upload) — the
  // server reads it via req.text(); JSON.stringify would escape tabs and break it.
  const isRaw = typeof opts.rawBody === 'string';
  const init = {
    ...opts,
    cache: "no-store",
    headers: {
      "content-type": isRaw ? "text/plain; charset=utf-8" : "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(geminiKey ? { "X-Gemini-Key": geminiKey } : {}),
      ...(openaiKey ? { "X-OpenAI-Key": openaiKey } : {}),
      "X-Brickvault-Platform": platform,
      ...(attestation ? { "X-Brickvault-Attestation": attestation } : {}),
      ...(opts.headers || {}),
    },
    body: isRaw ? opts.rawBody : (opts.body ? JSON.stringify(opts.body) : undefined),
  };
  delete init.stream;
  delete init.rawBody;
  delete init.timeoutMs;
  delete init.retry;
  delete init.responseType;
  delete init.offlineQueue;
  const _url = (window.WORKER_BASE || '') + path;
  // Abort a hung request after 15s so the UI never waits forever on a stuck
  // Worker response. Slow endpoints (live scrape probes) can pass a longer
  // opts.timeoutMs. Fresh controller per attempt (a signal can't be reused).
  const timeoutMs = Number(opts.timeoutMs) || 15000;
  const fetchT = (u, i) => {
    const ac = new AbortController();
    const callerSignal = i.signal;
    const abortFromCaller = () => ac.abort(callerSignal?.reason);
    if (callerSignal?.aborted) abortFromCaller();
    else callerSignal?.addEventListener('abort', abortFromCaller, { once: true });
    const t = setTimeout(() => ac.abort(), timeoutMs);
    return fetch(u, { ...i, signal: ac.signal }).finally(() => {
      clearTimeout(t);
      callerSignal?.removeEventListener('abort', abortFromCaller);
    });
  };
  const retryNetworkFailure = opts.retry !== false;
  let r;
  try {
    r = await fetchT(_url, init);
  } catch (_e) {
    if (opts.signal?.aborted) throw _e;
    if (opts.offlineQueue !== false && !navigator.onLine && (init.method === "POST" || init.method === "PATCH" || init.method === "DELETE")) {
      assertRequestOwner();
      outboxEnqueue({ path, method: init.method, body: opts.body, headers: outboxReplayHeaders(opts.headers) });
      toast("Saved offline — will sync when connected", "info");
      return init.method === "DELETE" ? null : { item: opts.body || {} };
    }
    // Mutations with side effects must opt into retries only when the endpoint
    // has an idempotency contract. A timed-out fetch can still be executing on
    // the Worker, so blindly replaying it can duplicate quota/cost/state.
    if (!retryNetworkFailure) { assertRequestOwner(); throw _e; }
    await new Promise(res => setTimeout(res, 600));
    if (opts.signal?.aborted) throw _e;
    assertRequestOwner();
    try {
      r = await fetchT(_url, init);
    } catch (e2) {
      // Both attempts failed at the network level — signal a confirming probe.
      try { window.dispatchEvent(new Event("bv:api-fail")); } catch { /* non-browser ctx */ }
      if (navigator.onLine) track("api_error", `net ${apiRouteKey(path)}`);
      // Only queue-and-fake-success when genuinely OFFLINE. When online, a double
      // failure (timeout/DNS/5xx-at-network-level) is a real error and must
      // surface to the caller — never masked as a fake success.
      if (opts.offlineQueue !== false && !navigator.onLine && (init.method === "POST" || init.method === "PATCH" || init.method === "DELETE")) {
        assertRequestOwner();
        outboxEnqueue({ path, method: init.method, body: opts.body, headers: outboxReplayHeaders(opts.headers) });
        toast("Saved offline — will sync when connected", "info");
        return init.method === "DELETE" ? null : { item: opts.body || {} };
      }
      throw e2;
    }
  }

  // Any HTTP response means the server is reachable — clear a stale offline
  // banner immediately (the one-shot manifest probe can race/stick at boot).
  try { window.dispatchEvent(new Event("bv:api-ok")); } catch { /* non-browser ctx */ }
  assertRequestOwner();

  if (r.status === 401) {
    let unauthorized = {};
    try { unauthorized = await r.clone().json(); } catch {}
    const unauthorizedMessage = [unauthorized.error, unauthorized.message, unauthorized.reason].filter(Boolean).join(': ');
    const credentialFailure = isCredentialAuthFailure(unauthorizedMessage);

    // Feature-level access/setup responses must not erase a valid login. Only
    // an explicit JWT/token failure is allowed to refresh or clear the session.
    if (token && !credentialFailure) {
      throw Object.assign(new Error(unauthorizedMessage || 'This feature needs additional setup'), { status: 401 });
    }

    if (credentialFailure && requestRefreshToken) {
      try {
        assertRequestOwner();
        const fresh = await sbRefresh(requestRefreshToken);
        assertRequestOwner();
        if (jwtSub(fresh?.access_token) !== requestOwner.userId) throw ownerChanged();
        saveSession(fresh);
        assertRequestOwner();
        init.headers["Authorization"] = `Bearer ${fresh.access_token}`;
        r = await fetchT(_url, init);
        assertRequestOwner();
      } catch (error) {
        if (error?.code === 'OUTBOX_OWNER_CHANGED') throw error;
        assertRequestOwner();
        saveSession(null);
        location.hash = "#/login";
        throw new Error("Session expired — please sign in again");
      }
    } else {
      if (credentialFailure) {
        saveSession(null);
        location.hash = "#/login";
      }
      throw Object.assign(new Error(unauthorizedMessage || "Please sign in to sync this feature"), { status: 401 });
    }
  }
  if (!r.ok) {
    let msg = r.statusText;
    let body = null;
    try { body = await r.json(); msg = body.error || msg; if (body.reason) msg += ': ' + body.reason; } catch {}
    if (r.status >= 500) track("api_error", `${r.status} ${apiRouteKey(path)}`);
    // BYOK-first AI: a post-trial daily limit on the free models was hit (429
    // byok_suggested). The app opens the "add your free key" sheet.
    if (body && (body.code === 'byok_required' || body.code === 'byok_suggested')) {
      try { window.dispatchEvent(new CustomEvent('bv:byok', { detail: { code: body.code, feature: body.feature || (path.includes('/scan') ? 'scan' : '') } })); } catch { /* non-browser ctx */ }
    }
    // Callers that render the server's own explanation (scan misses) read it here.
    throw Object.assign(new Error(msg), { status: r.status, body });
  }
  assertRequestOwner();
  if (r.status === 204) return null;
  if (streamMode) return r;
  if (opts.responseType === 'blob') return r.blob();
  return r.json();
}
