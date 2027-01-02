// OAuth access tokens for Google service accounts (Firebase Cloud Messaging,
// Play Integrity): sign an RS256 JWT assertion, trade it for a bearer token,
// and cache the token per account + scope until a minute before it expires.

import { base64UrlEncode } from './encoding';

export interface GoogleServiceAccount {
  client_email: string;
  private_key: string;
  project_id?: string;
}

/** Parses a service-account JSON secret; null when unset, malformed or missing a key. */
export function parseServiceAccount(raw: string | undefined, requireProjectId = false): GoogleServiceAccount | null {
  if (!raw) return null;
  try {
    const p = JSON.parse(raw) as Partial<GoogleServiceAccount>;
    if (!p.client_email || !p.private_key || (requireProjectId && !p.project_id)) return null;
    return p as GoogleServiceAccount;
  } catch {
    return null;
  }
}

const encoder = new TextEncoder();
const tokenCache = new Map<string, { token: string; expiresAt: number }>();

function privateKeyBytes(pem: string): Uint8Array<ArrayBuffer> {
  const body = pem.replace(/-----(BEGIN|END) PRIVATE KEY-----/g, '').replace(/\s/g, '');
  return Uint8Array.from(atob(body), (ch) => ch.charCodeAt(0));
}

async function signedAssertion(account: GoogleServiceAccount, scope: string): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const json = (v: unknown) => base64UrlEncode(encoder.encode(JSON.stringify(v)));
  const unsigned = `${json({ alg: 'RS256', typ: 'JWT' })}.${json({
    iss: account.client_email,
    scope,
    aud: 'https://oauth2.googleapis.com/token',
    iat: now,
    exp: now + 3600,
  })}`;
  const key = await crypto.subtle.importKey(
    'pkcs8', privateKeyBytes(account.private_key), { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign'],
  );
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, encoder.encode(unsigned));
  return `${unsigned}.${base64UrlEncode(sig)}`;
}

/**
 * Returns a bearer token for `scope`. Throws `<label> OAuth failed (status)`
 * or `<label> OAuth returned no access token`; callers record those messages
 * in integration health.
 */
export async function googleAccessToken(account: GoogleServiceAccount, scope: string, label: string): Promise<string> {
  const cacheKey = `${account.client_email}|${scope}`;
  const cached = tokenCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now() + 60_000) return cached.token;

  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion: await signedAssertion(account, scope),
    }),
    signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) throw new Error(`${label} OAuth failed (${res.status})`);
  const out = await res.json<{ access_token?: string; expires_in?: number }>();
  if (!out.access_token) throw new Error(`${label} OAuth returned no access token`);
  tokenCache.set(cacheKey, {
    token: out.access_token,
    expiresAt: Date.now() + Math.max(60, out.expires_in || 3600) * 1000,
  });
  return out.access_token;
}
