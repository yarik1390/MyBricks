import type { MiddlewareHandler } from 'hono';
import type { Env, Variables } from '../types';

// ---------------------------------------------------------------------------
// D1 read replication through the Sessions API.
//
// The D1 primary sits in US West. Without sessions every query of every
// request crosses to it, so a European user pays a transatlantic round trip
// per query, and a set page or Vault load makes several in a row. With read
// replication on, D1 keeps a copy in each region (WEUR, ENAM, APAC, ...) and a
// session may read from the nearest copy. Writes always go to the primary.
//
// Each API request gets its own session (a shallow copy of env with DB swapped
// for the session, so concurrent requests in one isolate never share one):
//
// * GET with an X-D1-Bookmark header: starts at least as fresh as that
//   bookmark, so a client that echoes the header it last received reads its
//   own writes from any replica.
// * GET of data that is the same for everyone (catalog search, themes, shop
//   offers, upcoming sets, ...) or any GET with no Authorization header:
//   'first-unconstrained', the nearest copy. This data changes on the crons,
//   so a replica a moment behind shows nothing wrong.
// * Everything else ('first-primary'): signed-in reads of the user's own data
//   and every write start at the primary, exactly as before sessions. A user
//   who just added a set must never load a Vault without it.
//
// Every response carries X-D1-Bookmark. Cron jobs (scheduled()) do not pass
// through here and keep using the primary directly.
//
// Safe while replication is off: every session then simply uses the primary.
// ---------------------------------------------------------------------------

export const BOOKMARK_HEADER = 'X-D1-Bookmark';

/** GET paths whose response is the same for every caller (no user table read). */
const SHARED_GET = /^\/api\/(sets\/search|themes|upcoming|promotions|stores|seo|training|catalog|rates|config|geo|img|sales\/value-check|users\/leaderboard|users\/[^/]+\/profile)(?:\/|$)/;

/** D1 bookmarks are dash-separated hex groups; anything else is ignored. */
const BOOKMARK_RE = /^[0-9a-f]{1,32}(?:-[0-9a-f]{1,32}){1,8}$/i;

export type SessionStart = { kind: 'bookmark'; bookmark: string } | { kind: 'first-unconstrained' } | { kind: 'first-primary' };

/** Pure routing rule, exported for tests. */
export function sessionStartFor(method: string, path: string, hasAuth: boolean, bookmark: string | undefined): SessionStart {
  const read = method === 'GET' || method === 'HEAD';
  if (!read) return { kind: 'first-primary' };
  const b = (bookmark || '').trim();
  if (b && b.length <= 256 && BOOKMARK_RE.test(b)) return { kind: 'bookmark', bookmark: b };
  if (!hasAuth || SHARED_GET.test(path)) return { kind: 'first-unconstrained' };
  return { kind: 'first-primary' };
}

type SessionCapable = D1Database & { withSession?: (c?: string) => D1DatabaseSession };

export const d1Session: MiddlewareHandler<{ Bindings: Env; Variables: Variables }> = async (c, next) => {
  const db = c.env?.DB as SessionCapable | undefined;
  if (!db || typeof db.withSession !== 'function') return next();

  const start = sessionStartFor(
    c.req.method,
    new URL(c.req.url).pathname,
    !!c.req.header('authorization'),
    c.req.header(BOOKMARK_HEADER),
  );
  let session: D1DatabaseSession;
  try {
    session = db.withSession(start.kind === 'bookmark' ? start.bookmark : start.kind);
  } catch {
    try { session = db.withSession('first-primary'); } catch { return next(); }
  }

  // Only prepare/batch exist on a session; nothing on the request path uses
  // exec/dump (those stay on the raw binding for scripts and tests).
  c.env = { ...c.env, DB: session as unknown as D1Database };
  await next();

  try {
    const bm = session.getBookmark();
    if (bm) c.header(BOOKMARK_HEADER, bm);
  } catch { /* a bookmark is a hint, never a failure */ }
};
