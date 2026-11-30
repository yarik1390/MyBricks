# CLAUDE.md — Brickvault (MyBricks)

> **Full project handoff:** see [`AGENTS.md`](./AGENTS.md) for the complete
> architecture, repo map, D1 data model, API surface, deploy pipeline + hard
> constraints, env/secret names, conventions, gotchas and changelog. This file
> is the short quick-start; `AGENTS.md` is the comprehensive reference.

Guidance for AI agents working in this repo. Read this before making changes.
Claude Code and the Hermes agent work on this repo in parallel. Hermes reads
[`.hermes.md`](./.hermes.md); both agents coordinate through
[`HANDOFF.md`](./HANDOFF.md) (live state + the "In flight" table). Read
`HANDOFF.md` at the start of every session and update it when you start or
finish work. Changes ship as PRs to `main` from a per-task branch; keep them
small and `git pull` before every push.

## What this is

Brickvault is a mobile-first PWA for LEGO collectors: log owned sets, track
market value/ROI, get AI price forecasts, manage a wishlist with price-drop
alerts, and share a public profile. Live: https://bricksvault.app

## Architecture

- **Backend:** Cloudflare Worker, TypeScript, **Hono** framework — `worker/src`
- **Database:** Cloudflare **D1** (SQLite) — single binding `DB`
- **Auth:** Supabase JWT (HS256) verified in `worker/src/auth.ts` (`requireMember`)
- **Frontend:** vanilla JS SPA, hash routing, **no framework** — `public/js`
- **Hosting:** Worker (API) + Cloudflare Pages (static `public/`)
- **CI/CD:** `.github/workflows/deploy-worker.yml` — auto-deploys on push to
  `main` or the dev branch

### Backend layout (`worker/src`)
- `index.ts` — app entry, route registration, CORS, the `scheduled()` cron switch
- `auth.ts` — `requireMember` middleware, JWT verification, sets `userId` var
- `types.ts` — `Env` (bindings/secrets) and `Variables` (Hono context vars)
- `routes/` — one Hono sub-app per resource (`collection`, `sets`, `wishlist`,
  `me`, `themes`, `minifigs`, `scan`, `admin`, `advisor`, `profile`, `google-sync`)
- `jobs/` — cron job handlers (`valuate-sets`, `snapshot-portfolios`,
  `snapshot-set-values`, `wishlist-alerts`, `import-catalog`, `backfill-upc`)
- `lib/` — external integrations + pure helpers (`bricklink`, `ebay`,
  `brickeconomy`, `brickset`, `gemini`, `valuation`,
  `price-trend`, `retirement-risk`, `advisor-context`)

### Frontend layout (`public/js`)
- `app.js` — bootstrap + router wiring (loaded as `type="module"`)
- `router.js`, `state.js`, `api.js`, `utils.js`, `icons.js` — core modules
- `views/` — one module per page (`portfolio`, `catalog`, `minifigs`, `me`, `login`)
- `components/` — `advisor` (chat drawer), `scanner` (camera), `sheet` (modal)

## Critical constraints — read before editing schema or crons

1. **D1 does NOT support `ALTER TABLE ... ADD COLUMN IF NOT EXISTS`.** It throws
   `near "EXISTS": syntax error`. Schema is managed with **two files**:
   - `worker/schema.sql` — full `CREATE TABLE IF NOT EXISTS` for fresh DBs; embed
     **new columns directly in the CREATE TABLE** here.
   - `worker/schema_migrate.sql` — plain `ALTER TABLE ADD COLUMN` (no `IF NOT
     EXISTS`), **one per line**, for existing DBs. The deploy workflow greps
     these lines, reads the live columns in **one query**, and runs only the
     ALTERs whose column is missing (each independently) — adding a column is
     a one-line edit here, no workflow change needed. All remote D1 calls in
     the deploy go through `worker/scripts/d1-remote.sh`, which retries D1's
     transient "overloaded [7429]" errors; don't add per-line wrangler loops.
   When you add a column, add it to **both schema files**, and extend the
   "Validate schema before deploy" probes in
   `.github/workflows/deploy-worker.yml` (`SELECT <cols> FROM <table> LIMIT 0`)
   so a missed migration fails the deploy instead of breaking the Worker at
   runtime.

2. **Cron strings use day-name form, not `0` for Sunday.** Cloudflare rejects
   `0 4 * * 0` (`invalid cron string [code: 10100]`). Use `0 4 * * SUN`. Crons
   live in `worker/wrangler.toml` `[triggers]` and must have a matching `case`
   in the `scheduled()` switch in `index.ts` (the string must match exactly).

3. **Service worker cache version:** bump `VERSION` in `public/sw.js` on any
   change to cached assets, and keep its asset list in sync with `public/js`.

## Conventions

- **Every route** goes through `requireMember` (sets `c.get('userId')`) **except**
  public ones: `GET /api/config`, `GET /api/geo`, `GET /api/users/:handle/profile`, `GET /api/seo/sitemap-sets` (set list for the sitemap), `GET /api/training/photos` (public real-photo list for the scan-model notebook). Be deliberate
  about which middleware a new route gets.
- **BYOK (bring your own key):** `X-Gemini-Key` / `X-OpenAI-Key` request headers
  let users bypass rate limits. Rate limits live in the `rate_limits` table
  (per user, per endpoint, per window). Honor BYOK in any new AI endpoint.
- **Soft deletes:** `user_collection` rows set `deleted_at`; every read filters
  `deleted_at IS NULL`. Don't hard-delete collection rows.
- **Streaming (SSE):** the advisor uses `TransformStream` +
  `c.executionCtx.waitUntil()`. Response is `text/event-stream`, events are
  `data: {...}\n\n`, terminal event `data: {"done":true}\n\n`.
- **Graceful degradation:** external pricing/AI fetchers return `null` on failure
  and callers fall back (eBay → RSS, BrickLink → BrickEconomy → Gemini → formula).
  Keep new integrations non-fatal.
- **Multi-currency:** values are stored in USD; the frontend converts at render
  using `utils.js`. Keep stored values in USD.

## Build / test / verify

From `worker/`:
```bash
npm ci
npm run typecheck   # tsc --noEmit — must pass
npm test            # vitest run (cloudflare pool) — must pass
```

From the repo root (frontend pure helpers):
```bash
node --test public/js/__tests__/pure.test.js   # node:test — must pass
```

**Backend tests** (`worker/src/**/*.test.ts`): ~115 Vitest files (cloudflare pool).
Each suite builds its own D1 schema (see `worker/src/test-schema.ts` and the
`beforeEach` setups) — the test schema is hand-maintained, so update it when a
route needs a new column. Mock `openai` and supply a mock `ExecutionContext`
(so `waitUntil` background tasks don't throw); existing suites show the pattern.

**Frontend tests:** `npm test` from the repo root runs the UI string checks,
`scripts/__tests__/*.test.js` (static contracts: service worker precache, cron
parity, Android, i18n…) and `public/js/__tests__/` (pure helpers, `node:test`).
Put new pure (no-DOM, no-state) helpers in `public/js/lib/pure.js` and test
them there. `scripts/__tests__/sw-asset-coverage.test.js` fails if a module
under `public/js` is missing from `STATIC_ASSETS` in `public/sw.js`.

## Token-efficient command output (rtk)

**rtk is applied automatically — you do not need to prefix commands.** A
`PreToolUse` Bash hook (`.claude/settings.json` → `rtk hook claude`) transparently
rewrites verbose commands to their rtk equivalents (`git status` → `rtk git
status`, `npx tsc` → `rtk tsc`, etc.). The rewrite is shell-aware: it targets only
the verbose segment of a compound/piped command and skips things it shouldn't
touch (heredocs, `cd`, unknown commands). The hook is guarded (`command -v rtk
&& …`), so if the rtk binary isn't installed the command runs unchanged — rtk
stays an optimization that can never block a command.

rtk strips boilerplate but keeps failures verbatim. **When you need the raw,
unfiltered output** (debugging, exact formatting), bypass the rewrite with
`rtk proxy <cmd>` (the hook leaves an already-`rtk`-prefixed command alone).

The `rtk` binary is installed each remote session by
`.claude/hooks/session-start.sh` (builds from source, ~3 min first run; GitHub
release downloads are blocked by the egress policy). If `cargo` is unavailable
the install is skipped and the guarded hook simply no-ops.

## Working in parallel (important)

- Read `HANDOFF.md` first; don't edit files another agent has claimed in its
  "In flight" table, and add your own row before you start.
- `git pull origin main` before each push.
- Prefer **new files** over edits to shared hotspots (`index.ts`,
  `public/js/views/portfolio.js`, `app.css`) to minimize conflicts.
- Commit in small, self-contained chunks with descriptive messages.
- Ship as a PR from your task branch, drive `checks`/`smoke`/`a11y` green, merge
  as `Merge #N: <title>`, then verify Deploy Brickvault, Build Android (.aab),
  e2e-smoke and the live `sw.js` VERSION, and update `HANDOFF.md`.
