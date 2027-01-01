#!/usr/bin/env node
// Promote an Android build that is already on the Play internal track to the
// production track, through the Google Play Developer API (no dependencies).
//
//   MODE=status  -> print every track's releases, change nothing (default)
//   MODE=draft   -> create/replace a DRAFT production release (nothing goes
//                   live; the owner reviews and rolls it out in Play Console,
//                   or this script runs again with MODE=rollout)
//   MODE=rollout -> production release goes out to USER_FRACTION of users
//                   (0 < f < 1 = staged rollout, 1 = everyone) and is sent
//                   for review
//
// Env: PLAY_JSON (service-account JSON), PACKAGE_NAME (default app.bricksvault),
// VERSION_CODE (default: newest build on the internal track), USER_FRACTION,
// RELEASE_NOTES (en-US "What's new" text, <= 500 chars).
import { createSign } from 'node:crypto';

const API = 'https://androidpublisher.googleapis.com/androidpublisher/v3/applications';
const MODE = (process.env.MODE || 'status').trim();
const PKG = process.env.PACKAGE_NAME || 'app.bricksvault';

function b64url(buf) {
  return Buffer.from(buf).toString('base64').replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
}

async function accessToken(sa) {
  const now = Math.floor(Date.now() / 1000);
  const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claims = b64url(JSON.stringify({
    iss: sa.client_email,
    scope: 'https://www.googleapis.com/auth/androidpublisher',
    aud: 'https://oauth2.googleapis.com/token',
    iat: now,
    exp: now + 3600,
  }));
  const signer = createSign('RSA-SHA256');
  signer.update(`${header}.${claims}`);
  const jwt = `${header}.${claims}.${b64url(signer.sign(sa.private_key))}`;
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: jwt }),
  });
  const body = await res.json();
  if (!res.ok) throw new Error(`token: ${res.status} ${JSON.stringify(body)}`);
  return body.access_token;
}

export function pickLatestVersionCode(track) {
  const codes = (track?.releases || []).flatMap((r) => r.versionCodes || []).map(Number);
  return codes.length ? Math.max(...codes) : null;
}

export function buildProductionRelease({ mode, versionCode, versionName, userFraction, notes }) {
  const release = {
    name: versionName || String(versionCode),
    versionCodes: [String(versionCode)],
    status: 'draft',
  };
  if (mode === 'rollout') {
    const f = Number(userFraction);
    if (!(f > 0 && f <= 1)) throw new Error(`USER_FRACTION must be in (0, 1], got ${userFraction}`);
    if (f < 1) { release.status = 'inProgress'; release.userFraction = f; } else { release.status = 'completed'; }
  }
  if (notes) release.releaseNotes = [{ language: 'en-US', text: notes.slice(0, 500) }];
  return release;
}

async function main() {
  if (!['status', 'draft', 'rollout'].includes(MODE)) throw new Error(`unknown MODE ${MODE}`);
  if (!process.env.PLAY_JSON) throw new Error('PLAY_JSON is not set');
  const token = await accessToken(JSON.parse(process.env.PLAY_JSON));
  const call = async (method, path, body) => {
    const res = await fetch(`${API}/${PKG}${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${text}`);
    return text ? JSON.parse(text) : {};
  };

  const edit = await call('POST', '/edits', {});
  const e = `/edits/${edit.id}`;
  const { tracks = [] } = await call('GET', `${e}/tracks`);
  for (const t of tracks) {
    for (const r of t.releases || []) {
      console.log(`track=${t.track} status=${r.status} name=${r.name || ''} versionCodes=${(r.versionCodes || []).join(',')}${r.userFraction ? ` userFraction=${r.userFraction}` : ''}`);
    }
  }
  if (MODE === 'status') {
    // Countries the production track is available in (set in Play Console).
    try {
      const ca = await call('GET', `${e}/countryAvailability/production`);
      const codes = (ca.countries || []).map((c) => c.countryCode).sort();
      console.log(`production countries=${codes.length} restOfWorld=${!!ca.restOfWorld}${['BY', 'RU'].map((c) => ` ${c}=${codes.includes(c) ? 'yes' : 'no'}`).join('')}`);
    } catch (err) {
      console.log(`production countries: unavailable (${String(err.message).slice(0, 200)})`);
    }
    await call('DELETE', e);
    return;
  }

  const internal = tracks.find((t) => t.track === 'internal');
  const versionCode = process.env.VERSION_CODE?.trim() || pickLatestVersionCode(internal);
  if (!versionCode) throw new Error('no build found on the internal track; pass VERSION_CODE');
  const fromInternal = (internal?.releases || []).find((r) => (r.versionCodes || []).map(String).includes(String(versionCode)));
  const release = buildProductionRelease({
    mode: MODE,
    versionCode,
    versionName: fromInternal?.name,
    userFraction: process.env.USER_FRACTION || '1',
    notes: process.env.RELEASE_NOTES?.trim(),
  });
  console.log(`production release -> ${JSON.stringify(release)}`);
  await call('PUT', `${e}/tracks/production`, { track: 'production', releases: [release] });
  await call('POST', `${e}:commit`);
  console.log(`committed: production ${release.status} ${release.name}`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => { console.error(String(err?.message || err)); process.exit(1); });
}
