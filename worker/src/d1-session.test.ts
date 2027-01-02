/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { env } from 'cloudflare:test';
import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';

import { BOOKMARK_HEADER, d1Session, sessionStartFor } from './lib/d1-session';

describe('sessionStartFor', () => {
  it('sends every write to the primary', () => {
    for (const m of ['POST', 'PUT', 'PATCH', 'DELETE']) {
      expect(sessionStartFor(m, '/api/sets/search', false, undefined)).toEqual({ kind: 'first-primary' });
    }
  });

  it('reads the signed-in user\'s own data from the primary', () => {
    for (const p of ['/api/collection', '/api/me', '/api/wishlist', '/api/sets/75192-1', '/api/minifigs', '/api/quests']) {
      expect(sessionStartFor('GET', p, true, undefined)).toEqual({ kind: 'first-primary' });
    }
  });

  it('reads shared catalog data, and anything anonymous, from the nearest copy', () => {
    for (const p of ['/api/sets/search', '/api/themes', '/api/upcoming', '/api/promotions', '/api/stores/75192-1', '/api/users/leaderboard', '/api/users/bob/profile', '/api/sales/value-check']) {
      expect(sessionStartFor('GET', p, true, undefined)).toEqual({ kind: 'first-unconstrained' });
    }
    expect(sessionStartFor('GET', '/api/sets/75192-1', false, undefined)).toEqual({ kind: 'first-unconstrained' });
    // A look-alike prefix is not shared data.
    expect(sessionStartFor('GET', '/api/sets/searchx', true, undefined)).toEqual({ kind: 'first-primary' });
  });

  it('starts from a valid bookmark and ignores junk', () => {
    const bm = '0000000c-00000002-00004f2e-6f1a2b3c4d5e6f708192a3b4c5d6e7f8';
    expect(sessionStartFor('GET', '/api/collection', true, bm)).toEqual({ kind: 'bookmark', bookmark: bm });
    expect(sessionStartFor('GET', '/api/collection', true, 'DROP TABLE')).toEqual({ kind: 'first-primary' });
    expect(sessionStartFor('POST', '/api/collection', true, bm)).toEqual({ kind: 'first-primary' });
  });
});

describe('d1Session middleware', () => {
  const app = new Hono<any>();
  app.use('/api/*', d1Session);
  app.get('/api/x', async (c) => {
    const row = await c.env.DB.prepare('SELECT 1 AS one').first() as { one: number } | null;
    return c.json({ one: row?.one, swapped: c.env.DB !== (env as any).DB });
  });

  it('queries through a per-request session and returns a bookmark', async () => {
    const res = await app.request('/api/x', {}, env);
    expect(res.status).toBe(200);
    const body = await res.json() as { one: number; swapped: boolean };
    expect(body.one).toBe(1);
    if (typeof (env as any).DB.withSession === 'function') {
      expect(body.swapped).toBe(true);
      // The shared env object is never mutated.
      expect((env as any).DB.withSession).toBeTypeOf('function');
      // Echoable by the client: it passes our own validation.
      const bm = res.headers.get(BOOKMARK_HEADER)!;
      expect(sessionStartFor('GET', '/api/collection', true, bm)).toEqual({ kind: 'bookmark', bookmark: bm });
    }
  });

  it('passes through untouched when the binding has no sessions', async () => {
    const res = await app.request('/api/x', {}, { ...(env as any), DB: { prepare: (env as any).DB.prepare.bind((env as any).DB) } });
    expect(await res.json()).toMatchObject({ one: 1, swapped: true });
  });
});
