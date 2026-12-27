import { Hono } from 'hono';
import { requireMember } from '../auth';
import type { Env, Variables } from '../types';
import { isAllowedPushEndpoint } from '../lib/webpush';

const app = new Hono<{ Bindings: Env; Variables: Variables }>();

app.use('*', requireMember);

// GET /api/push/vapid-key — return the VAPID public key so the frontend can subscribe
app.get('/vapid-key', (c) => {
  if (!c.env.VAPID_PUBLIC_KEY) return c.json({ error: 'Push not configured' }, 503);
  return c.json({ publicKey: c.env.VAPID_PUBLIC_KEY });
});

// GET /api/push/status - device-specific subscription state without exposing
// endpoint URLs or FCM registration tokens.
app.get('/status', async (c) => {
  const userId = c.get('userId');
  const [web, native] = await Promise.all([
    c.env.DB.prepare('SELECT COUNT(*) AS count FROM push_subscriptions WHERE user_id=?')
      .bind(userId).first<{ count: number }>(),
    c.env.DB.prepare('SELECT COUNT(*) AS count FROM native_push_tokens WHERE user_id=?')
      .bind(userId).first<{ count: number }>(),
  ]);
  return c.json({
    web: Number(web?.count || 0) > 0,
    native: Number(native?.count || 0) > 0,
  });
});

// POST /api/push/native - upsert a Firebase registration token for this user.
app.post('/native', async (c) => {
  const userId = c.get('userId');
  const body = await c.req.json<{ token?: string; platform?: string; actions?: boolean }>()
    .catch(() => ({} as { token?: string; platform?: string; actions?: boolean }));
  const token = String(body.token || '').trim();
  const platform = body.platform === 'ios' ? 'ios' : 'android';
  // Android builds that draw their own notifications (with action buttons)
  // say so; everything else keeps FCM's system-drawn notification.
  const supportsActions = platform === 'android' && body.actions === true ? 1 : 0;
  if (token.length < 20 || token.length > 4096 || /\s/.test(token)) {
    return c.json({ error: 'invalid device token' }, 400);
  }
  // One device, one account: after someone else signs in on this phone, the
  // previous account's alerts must not keep arriving on it.
  await c.env.DB.prepare('DELETE FROM native_push_tokens WHERE token=? AND user_id<>?').bind(token, userId).run();
  await c.env.DB.prepare(`
    INSERT INTO native_push_tokens (user_id, token, platform, supports_actions, updated_at)
    VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP)
    ON CONFLICT (user_id, token) DO UPDATE SET
      platform=excluded.platform,
      supports_actions=excluded.supports_actions,
      updated_at=CURRENT_TIMESTAMP
  `).bind(userId, token, platform, supportsActions).run();
  // A reinstalled app can leave old FCM tokens behind. Keep only the five most
  // recently refreshed devices so one account cannot grow delivery work forever.
  await c.env.DB.prepare(`
    DELETE FROM native_push_tokens
    WHERE user_id=? AND id NOT IN (
      SELECT id FROM native_push_tokens WHERE user_id=? ORDER BY updated_at DESC, id DESC LIMIT 5
    )
  `).bind(userId, userId).run();
  return c.json({ ok: true });
});

// DELETE /api/push/native - remove one device or every native device for the user.
app.delete('/native', async (c) => {
  const userId = c.get('userId');
  const body = await c.req.json<{ token?: string }>()
    .catch(() => ({} as { token?: string }));
  if (body.token) {
    await c.env.DB.prepare('DELETE FROM native_push_tokens WHERE user_id=? AND token=?')
      .bind(userId, body.token).run();
  } else {
    await c.env.DB.prepare('DELETE FROM native_push_tokens WHERE user_id=?').bind(userId).run();
  }
  return c.json({ ok: true });
});

// POST /api/push/subscribe — save a push subscription
app.post('/subscribe', async (c) => {
  const userId = c.get('userId');
  const body = await c.req.json<{ endpoint?: string; p256dh?: string; auth?: string }>()
    .catch(() => ({} as { endpoint?: string; p256dh?: string; auth?: string }));
  const { endpoint, p256dh, auth } = body;
  if (!endpoint || !p256dh || !auth) return c.json({ error: 'endpoint, p256dh, and auth required' }, 400);
  if (endpoint.length > 2048 || !isAllowedPushEndpoint(endpoint)) return c.json({ error: 'invalid endpoint' }, 400);
  // Browser keys: p256dh is a 65-byte P-256 point (~87 base64url chars), auth 16 bytes (~22).
  if (!/^[A-Za-z0-9_+/-]{80,100}={0,2}$/.test(p256dh) || !/^[A-Za-z0-9_+/-]{20,30}={0,2}$/.test(auth)) {
    return c.json({ error: 'invalid keys' }, 400);
  }

  await c.env.DB.prepare('DELETE FROM push_subscriptions WHERE endpoint=? AND user_id<>?').bind(endpoint, userId).run();
  await c.env.DB.prepare(
    `INSERT INTO push_subscriptions (user_id, endpoint, p256dh, auth)
     VALUES (?, ?, ?, ?)
     ON CONFLICT (user_id, endpoint) DO UPDATE SET p256dh=excluded.p256dh, auth=excluded.auth`
  ).bind(userId, endpoint, p256dh, auth).run();
  // Same cap as native tokens: keep the five newest browsers per account.
  await c.env.DB.prepare(`
    DELETE FROM push_subscriptions
    WHERE user_id=? AND id NOT IN (
      SELECT id FROM push_subscriptions WHERE user_id=? ORDER BY created_at DESC, id DESC LIMIT 5
    )
  `).bind(userId, userId).run();
  return c.json({ ok: true });
});

// DELETE /api/push/subscribe — remove a push subscription
app.delete('/subscribe', async (c) => {
  const userId = c.get('userId');
  const body = await c.req.json<{ endpoint?: string }>()
    .catch(() => ({} as { endpoint?: string }));
  if (body.endpoint) {
    await c.env.DB.prepare(
      'DELETE FROM push_subscriptions WHERE user_id=? AND endpoint=?'
    ).bind(userId, body.endpoint).run();
  } else {
    await c.env.DB.prepare('DELETE FROM push_subscriptions WHERE user_id=?').bind(userId).run();
  }
  return c.json({ ok: true });
});

export { app as pushRoute };
