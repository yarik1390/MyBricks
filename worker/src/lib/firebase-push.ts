import type { Env } from '../types';
import { recordIntegrationHealth } from './integration-health';
import { googleAccessToken, parseServiceAccount, type GoogleServiceAccount } from './google-oauth';

const FCM_SCOPE = 'https://www.googleapis.com/auth/firebase.messaging';

type FcmAccount = GoogleServiceAccount & { project_id: string };

function fcmAccount(env: Env): FcmAccount | null {
  return parseServiceAccount(env.FIREBASE_SERVICE_ACCOUNT_JSON, true) as FcmAccount | null;
}

export interface NativePushAction {
  action: string;
  title: string;
  url: string;
}

export interface NativePushPayload {
  title: string;
  body: string;
  url?: string;
  tag?: string;
  actions?: NativePushAction[];
}

export function firebasePushConfigured(env: Env): boolean {
  return fcmAccount(env) !== null;
}

/** Health probe: proves the service account can mint an FCM token (no push sent). */
export async function probeFirebaseAccess(env: Env): Promise<void> {
  const account = fcmAccount(env);
  if (!account) throw new Error('FIREBASE_SERVICE_ACCOUNT_JSON not set');
  await googleAccessToken(account, FCM_SCOPE, 'Firebase');
}

export function decodePayload(payload: string): NativePushPayload | null {
  try {
    const parsed = JSON.parse(payload) as Partial<NativePushPayload>;
    if (!parsed.title || !parsed.body) return null;
    // Up to two buttons, each opening an in-app route (the same set the web
    // push notification shows).
    const actions = (Array.isArray(parsed.actions) ? parsed.actions : [])
      .filter(a => a && a.action && a.title && typeof a.url === 'string' && a.url.startsWith('#/'))
      .slice(0, 2)
      .map(a => ({ action: String(a.action).slice(0, 32), title: String(a.title).slice(0, 40), url: String(a.url).slice(0, 500) }));
    return {
      title: String(parsed.title).slice(0, 120),
      body: String(parsed.body).slice(0, 500),
      url: parsed.url ? String(parsed.url).slice(0, 500) : '#/',
      // Same tag replaces the previous notification for that set instead of stacking.
      ...(parsed.tag ? { tag: String(parsed.tag).slice(0, 64) } : {}),
      ...(actions.length ? { actions } : {}),
    };
  } catch {
    return null;
  }
}

/**
 * The FCM v1 message for one device. Android builds that draw their own
 * notifications (supports_actions) get a data-only message carrying the
 * buttons — a `notification` block would be drawn by the system without them.
 * Every other device keeps the system-drawn notification.
 */
export function fcmMessage(token: string, payload: NativePushPayload, supportsActions: boolean) {
  if (supportsActions && payload.actions?.length) {
    return {
      token,
      data: {
        title: payload.title,
        body: payload.body,
        url: payload.url || '#/',
        ...(payload.tag ? { tag: payload.tag } : {}),
        actions: JSON.stringify(payload.actions),
      },
      android: { priority: 'high' },
    };
  }
  return {
    token,
    notification: { title: payload.title, body: payload.body },
    data: { url: payload.url || '#/' },
    android: { priority: 'high', ...(payload.tag ? { notification: { tag: payload.tag } } : {}) },
  };
}

function isDeadToken(status: number, responseText: string): boolean {
  return status === 404 || /UNREGISTERED|registration-token-not-registered/i.test(responseText);
}

export async function sendNativePushToUser(env: Env, userId: string, payloadJson: string): Promise<void> {
  const account = fcmAccount(env);
  const payload = decodePayload(payloadJson);
  if (!account || !payload) return;

  const { results } = await env.DB.prepare(
    'SELECT token, supports_actions FROM native_push_tokens WHERE user_id=?',
  ).bind(userId).all<{ token: string; supports_actions: number | null }>();
  if (!results.length) return;

  let accessToken: string;
  try {
    accessToken = await googleAccessToken(account, FCM_SCOPE, 'Firebase');
  } catch (error) {
    await recordIntegrationHealth(env, 'firebase', {
      ok: 0,
      fail: 1,
      lastError: error instanceof Error ? error.message : 'Firebase OAuth failed',
    });
    return;
  }
  let ok = 0;
  let fail = 0;
  let lastError: string | null = null;
  for (const row of results) {
    try {
      const response = await fetch(
        `https://fcm.googleapis.com/v1/projects/${encodeURIComponent(account.project_id)}/messages:send`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${accessToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ message: fcmMessage(row.token, payload, row.supports_actions === 1) }),
          // Bounded per-message send; a stalled FCM call must not hang the batch.
          signal: AbortSignal.timeout(8000),
        },
      );
      if (response.ok) {
        ok++;
      } else {
        fail++;
        const responseText = await response.text();
        lastError = `FCM HTTP ${response.status}`;
        if (isDeadToken(response.status, responseText)) {
          await env.DB.prepare('DELETE FROM native_push_tokens WHERE token=?').bind(row.token).run();
        }
      }
    } catch (error) {
      fail++;
      lastError = error instanceof Error ? error.message : 'FCM request failed';
      // Notification delivery is best-effort and must never fail the alert job.
    }
  }
  await recordIntegrationHealth(env, 'firebase', { ok, fail, lastError });
}
