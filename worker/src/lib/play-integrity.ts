// Google Play Integrity for the Android app's scan path.
//
// The Turnstile bot check can't run inside the bundled WebView, so signed-in
// Android scans skip it. The "android" platform header alone is spoofable, so
// the app can prove it is the genuine Play build on a real device:
//   1. POST /api/attest/nonce   → short-lived, HMAC-signed nonce bound to the user
//   2. the app asks Play Integrity for a token carrying that nonce
//   3. POST /api/attest/android → we decode it with Google and, if the app is
//      Play-recognized on a device that meets basic integrity, return a 24 h
//      attestation (HMAC over user + expiry) the app sends as
//      X-Brickvault-Attestation.
// Enforcement is a separate switch (PLAY_INTEGRITY_ENFORCED=1) so the app
// update can roll out first. Everything fails closed to "not attested", which
// only matters once enforcement is on.

import type { Env } from '../types';
import { base64UrlEncode, timingSafeEqual } from './encoding';
import { googleAccessToken, parseServiceAccount } from './google-oauth';

export const PACKAGE_NAME = 'app.bricksvault';
const NONCE_TTL_S = 10 * 60;
export const ATTESTATION_TTL_S = 24 * 60 * 60;

const encoder = new TextEncoder();

function secretOf(env: Env): string {
  return env.ATTESTATION_SECRET || env.SUPABASE_JWT_SECRET || '';
}

async function hmac(env: Env, message: string): Promise<string> {
  const key = await crypto.subtle.importKey('raw', encoder.encode(`attest:${secretOf(env)}`), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return base64UrlEncode(new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(message))));
}

export function playIntegrityConfigured(env: Env): boolean {
  return !!secretOf(env) && parseServiceAccount(env.PLAY_INTEGRITY_SERVICE_ACCOUNT_JSON) !== null;
}

export function playIntegrityEnforced(env: Env): boolean {
  return env.PLAY_INTEGRITY_ENFORCED === '1' && playIntegrityConfigured(env);
}

// ── nonce ────────────────────────────────────────────────────────────────────
// Format (URL-safe, 16-500 chars as Play requires): <ts>.<rand>.<sig>, where
// sig = HMAC(user|ts|rand). Stateless: no D1 write per attestation.

export async function issueNonce(env: Env, userId: string, now = Date.now()): Promise<string> {
  const ts = Math.floor(now / 1000);
  const rand = base64UrlEncode(crypto.getRandomValues(new Uint8Array(12)));
  return `${ts}.${rand}.${await hmac(env, `nonce|${userId}|${ts}|${rand}`)}`;
}

export async function nonceValid(env: Env, userId: string, nonce: unknown, now = Date.now()): Promise<boolean> {
  if (typeof nonce !== 'string' || nonce.length > 200) return false;
  const [ts, rand, sig] = nonce.split('.');
  if (!ts || !rand || !sig || !/^\d+$/.test(ts)) return false;
  const age = Math.floor(now / 1000) - Number(ts);
  if (age < -60 || age > NONCE_TTL_S) return false;
  return timingSafeEqual(sig, await hmac(env, `nonce|${userId}|${ts}|${rand}`));
}

// ── attestation token ────────────────────────────────────────────────────────

export async function issueAttestation(env: Env, userId: string, now = Date.now()): Promise<{ token: string; expires_at: number }> {
  const exp = Math.floor(now / 1000) + ATTESTATION_TTL_S;
  return { token: `${exp}.${await hmac(env, `att|${userId}|${exp}`)}`, expires_at: exp };
}

export async function attestationValid(env: Env, userId: string | undefined, token: string | undefined, now = Date.now()): Promise<boolean> {
  if (!userId || !token || token.length > 200 || !secretOf(env)) return false;
  const [exp, sig] = token.split('.');
  if (!exp || !sig || !/^\d+$/.test(exp) || Number(exp) < Math.floor(now / 1000)) return false;
  return timingSafeEqual(sig, await hmac(env, `att|${userId}|${exp}`));
}

// ── Google decode ────────────────────────────────────────────────────────────

export interface IntegrityPayload {
  requestDetails?: { requestPackageName?: string; nonce?: string; timestampMillis?: string };
  appIntegrity?: { appRecognitionVerdict?: string; packageName?: string };
  deviceIntegrity?: { deviceRecognitionVerdict?: string[] };
}

/** Pure verdict check (unit-tested): why a decoded payload fails, or null. */
export function integrityProblem(payload: IntegrityPayload | null | undefined): string | null {
  if (!payload) return 'no payload';
  if (payload.requestDetails?.requestPackageName !== PACKAGE_NAME) return 'wrong package';
  if (payload.appIntegrity?.appRecognitionVerdict !== 'PLAY_RECOGNIZED') return `app ${payload.appIntegrity?.appRecognitionVerdict || 'unknown'}`;
  const device = payload.deviceIntegrity?.deviceRecognitionVerdict || [];
  if (!device.includes('MEETS_DEVICE_INTEGRITY') && !device.includes('MEETS_STRONG_INTEGRITY')) return 'device integrity';
  return null;
}

/** Ask Google to decrypt + verify a token. Null on any failure. */
export async function decodeIntegrityToken(env: Env, integrityToken: string): Promise<IntegrityPayload | null> {
  const account = parseServiceAccount(env.PLAY_INTEGRITY_SERVICE_ACCOUNT_JSON);
  if (!account) return null;
  try {
    const res = await fetch(`https://playintegrity.googleapis.com/v1/${PACKAGE_NAME}:decodeIntegrityToken`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${await googleAccessToken(account, 'https://www.googleapis.com/auth/playintegrity', 'Play Integrity')}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ integrity_token: integrityToken }),
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) {
      console.warn(`[attest] decode failed: ${res.status}`);
      return null;
    }
    const out = await res.json<{ tokenPayloadExternal?: IntegrityPayload }>();
    return out.tokenPayloadExternal || null;
  } catch (e) {
    console.warn(`[attest] decode error: ${(e as Error).message}`);
    return null;
  }
}
