import { Hono } from 'hono';
import OpenAI from 'openai';
import { optionalMember, requireAdmin } from '../auth';
import { confirmTrainingScanPhoto, saveTrainingScanPhoto, trainingPhotosEnabled } from '../lib/training-scan-photos';
import { callGeminiScan, callGeminiScanOutcome } from '../lib/gemini';
import { recordIntegrationAttempt } from '../lib/integration-health';
import { bumpServerMetric, logEvent, recordScanOutcome } from '../lib/analytics';
import { MODELS, gatewayHeaders, gatewayMetadataHeader, SCAN_SYSTEM_PROMPT, SHELF_SCAN_PROMPT } from '../lib/llm';
import { resolveRoute, type LlmWorkload } from '../lib/llm-routing';
import { openAiCompatibleStep } from '../lib/llm-clients';
import { recordAiUsage } from '../lib/ai-usage';
import { identifySetWithBrickognize, BRICKOGNIZE_SCORE_HIGH } from '../lib/brickognize';
import { siglipAvailable, siglipEmbed, siglipSecondOpinion, siglipWarm, warmBucket } from '../lib/siglip';
import { parseOcrSetNumbers, resolveOcrSetNum, sanitizeOcrInput } from '../lib/scan-ocr';
import { callRecognitionValidation } from '../lib/recognition-client';
import { verifyTurnstileToken } from '../lib/turnstile';
import { attestationValid, playIntegrityEnforced } from '../lib/play-integrity';
import { matchSetsToCatalog, matchMinifigsToCatalog, type DescribedSet, type DescribedMinifig } from '../lib/scan-match';
import { hydrateScanSet, hydrateScanSets } from '../lib/scan-hydrate';
import { findSetByBarcodeLocal, findSetByBarcodeRemote } from '../lib/barcodes';
import type { Env, Variables } from '../types';
import { hasProAccess } from '../lib/early-access';
import { aiAccess, readAiTrial, freeOnlySteps } from '../lib/ai-access';
import { spendQuotaFailClosed } from '../lib/api-quota';

const app = new Hono<{ Bindings: Env; Variables: Variables }>();

// Shared server-key scan limits; bypassed when the user supplies their own
// Gemini/OpenAI key (BYOK). Single-set photos are free for everyone with a
// daily cap (Pro gets 5x). Shelf Snap (many sets from one photo) is a Pro perk:
// free accounts get a few a month as a teaser, Pro gets a daily abuse cap.
const SCAN_DAILY_LIMIT = 20;
const PRO_SCAN_DAILY_LIMIT = 100;
const FREE_SHELF_MONTHLY_LIMIT = 3;
// Every shelf attempt (matched or not) counts here, so a free account cannot
// burn provider calls on misses that the monthly allowance gives back.
const FREE_SHELF_DAILY_ATTEMPTS = 10;
const PRO_SHELF_DAILY_LIMIT = 20;
const SINGLE_SCAN_UNITS = 1;
const SHELF_SCAN_UNITS = 1;
// The teaser allowance; a shelf scan that finds nothing gives it back.
const SHELF_MONTH_ENDPOINT = 'scan_shelf_month';

type ScanQuotaBucket = {
  endpoint: string;
  windowStart: string;
  limit: number;
  label: string;
  /** Machine-readable reason sent with a 429 so the app can show the right card. */
  reason: 'scan_limit' | 'shelf_daily_limit' | 'shelf_pro';
};

async function scanRequestFingerprint(mode: 'image' | 'shelf', image: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(JSON.stringify({ mode, image })),
  );
  return Array.from(new Uint8Array(digest)).map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

function windowStarts(now = new Date()): { day: string; month: string } {
  const day = new Date(now);
  day.setUTCHours(0, 0, 0, 0);
  const month = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  return { day: day.toISOString(), month: month.toISOString() };
}

function scanQuotaBuckets(shelf: boolean, pro: boolean, now = new Date()): ScanQuotaBucket[] {
  const { day, month } = windowStarts(now);
  if (!shelf) {
    const limit = pro ? PRO_SCAN_DAILY_LIMIT : SCAN_DAILY_LIMIT;
    return [{ endpoint: 'scan_image', windowStart: day, limit, label: `${limit} scan units per day`, reason: 'scan_limit' }];
  }
  if (pro) {
    return [{ endpoint: 'scan_shelf', windowStart: day, limit: PRO_SHELF_DAILY_LIMIT, label: `${PRO_SHELF_DAILY_LIMIT} shelf scans per day`, reason: 'shelf_daily_limit' }];
  }
  return [
    { endpoint: 'scan_shelf', windowStart: day, limit: FREE_SHELF_DAILY_ATTEMPTS, label: `${FREE_SHELF_DAILY_ATTEMPTS} shelf scans per day`, reason: 'shelf_daily_limit' },
    { endpoint: SHELF_MONTH_ENDPOINT, windowStart: month, limit: FREE_SHELF_MONTHLY_LIMIT, label: `${FREE_SHELF_MONTHLY_LIMIT} free shelf scans per month`, reason: 'shelf_pro' },
  ];
}

async function isProMember(env: Env, userId: string): Promise<boolean> {
  const db = env.DB;
  if (!userId) return false;
  if (hasProAccess(env, false)) return true;
  const pref = await db.prepare('SELECT is_supporter FROM user_prefs WHERE user_id=?')
    .bind(userId).first<{ is_supporter: number }>().catch(() => null);
  return !!pref?.is_supporter;
}

async function bucketUsed(db: D1Database, userId: string, endpoint: string, windowStart: string): Promise<number> {
  const row = await db.prepare(`
    SELECT COALESCE((SELECT hit_count FROM rate_limits
      WHERE user_id=? AND endpoint=? AND window_start=?), 0)
      + COALESCE((SELECT SUM(units) FROM scan_quota_reservations
        WHERE user_id=? AND endpoint=? AND window_start=?
          AND state IN ('reserved', 'consumed')), 0) AS used
  `).bind(userId, endpoint, windowStart, userId, endpoint, windowStart).first<{ used: number }>();
  return Number(row?.used || 0);
}

type ScanAllowance = {
  pro: boolean;
  photo: { used: number; limit: number; remaining: number; period: 'day' };
  /** Free accounts: the monthly teaser. Pro: the daily cap. */
  shelf: { used: number; limit: number; remaining: number; period: 'day' | 'month' };
};

async function scanAllowance(db: D1Database, userId: string, pro: boolean): Promise<ScanAllowance> {
  const [photoBucket] = scanQuotaBuckets(false, pro, new Date());
  const shelfBuckets = scanQuotaBuckets(true, pro);
  const shelfBucket = shelfBuckets[shelfBuckets.length - 1];
  const [photoUsed, shelfUsed] = await Promise.all([
    bucketUsed(db, userId, photoBucket.endpoint, photoBucket.windowStart),
    bucketUsed(db, userId, shelfBucket.endpoint, shelfBucket.windowStart),
  ]);
  return {
    pro,
    photo: { used: photoUsed, limit: photoBucket.limit, remaining: Math.max(0, photoBucket.limit - photoUsed), period: 'day' },
    shelf: {
      used: shelfUsed,
      limit: shelfBucket.limit,
      remaining: Math.max(0, shelfBucket.limit - shelfUsed),
      period: shelfBucket.endpoint === SHELF_MONTH_ENDPOINT ? 'month' : 'day',
    },
  };
}

async function consumeSharedScanQuota(
  db: D1Database,
  userId: string,
  requestKey: string,
  units: number,
  buckets: ScanQuotaBucket[],
): Promise<{ allowed: true; buckets: ScanQuotaBucket[] } | { allowed: false; bucket: ScanQuotaBucket }> {
  // Reclaim abandoned leases at admission so a killed invocation cannot hold
  // allowance until the daily hygiene cron.
  await db.prepare(`
    UPDATE scan_quota_reservations
    SET state='released', updated_at=CURRENT_TIMESTAMP
    WHERE state='reserved' AND updated_at < datetime('now', '-30 minutes')
  `).run();
  // D1 exposes transactions only through single statements/batches. Reserve
  // each bucket with an atomic conditional insert, then compensate if a later
  // bucket blocks. The reservation ledger (rather than a decrementing counter)
  // makes that compensation idempotent and prevents undercount races.
  const inserted: Array<(typeof buckets)[number]> = [];
  for (const bucket of buckets) {
    const result = await db.prepare(`
      INSERT INTO scan_quota_reservations
        (user_id, request_key, endpoint, window_start, units, state)
      SELECT ?, ?, ?, ?, ?, 'reserved'
      WHERE
        COALESCE((SELECT hit_count FROM rate_limits
          WHERE user_id=? AND endpoint=? AND window_start=?), 0)
        + COALESCE((SELECT SUM(units) FROM scan_quota_reservations
          WHERE user_id=? AND endpoint=? AND window_start=?
            AND state IN ('reserved', 'consumed')), 0)
        + ? <= ?
      ON CONFLICT(user_id, request_key, endpoint, window_start) DO NOTHING
      RETURNING endpoint
    `).bind(
      userId, requestKey, bucket.endpoint, bucket.windowStart, units,
      userId, bucket.endpoint, bucket.windowStart,
      userId, bucket.endpoint, bucket.windowStart,
      units, bucket.limit,
    ).first<{ endpoint: string }>();
    if (result) {
      inserted.push(bucket);
      continue;
    }
    if (inserted.length > 0) {
      await db.batch(inserted.map((reserved) => db.prepare(`
        UPDATE scan_quota_reservations
        SET state='released', updated_at=CURRENT_TIMESTAMP
        WHERE user_id=? AND request_key=? AND endpoint=? AND window_start=? AND state='reserved'
      `).bind(userId, requestKey, reserved.endpoint, reserved.windowStart)));
    }
    return { allowed: false, bucket };
  }
  return { allowed: true, buckets };
}

// Shelf Snap returns up to this many sets from one photo. Also sizes the
// completion budget: ~25 sets × ~70 tokens of JSON each fits well inside 2400.
const SHELF_MAX_SETS = 25;

// Prompt override threaded through every vision provider. Default (empty)
// keeps the single-set SCAN_SYSTEM_PROMPT / 700-token behavior.
type ScanPromptOpts = { prompt?: string; maxTokens?: number };

function openAIIdentificationMessage(error: unknown): string {
  const status = typeof (error as { status?: unknown })?.status === 'number'
    ? (error as { status: number }).status
    : 0;
  const message = error instanceof Error ? error.message : String(error || '');

  if (status === 401 || status === 403 || /api key|unauthorized|forbidden|permission/i.test(message)) {
    return 'OpenAI key could not be used. Check the key in Settings or try a Gemini key.';
  }
  if (status === 429 || /quota|rate limit/i.test(message)) {
    return 'OpenAI quota or rate limit was reached. Try again later or use your own Gemini/OpenAI key.';
  }
  if (status >= 500 || /timeout|network|fetch/i.test(message)) {
    return 'AI identification service is temporarily unavailable. Try again in a moment.';
  }
  if (/json|parse|unexpected token/i.test(message)) {
    return 'Could not read the AI response. Try another photo with the set number or box art clearly visible.';
  }
  return 'AI identification failed. Try another photo, barcode scan, or catalog search.';
}

// Time budget for the whole shared cascade.
//
// The client aborts at 30s (scanner.js), so the server must give up first and
// return something useful rather than be cut off mid-flight. The cascade can be
// five steps long and an OpenRouter step expands to the whole live free pool,
// so without a deadline a slow tier alone can outlast the client — which is
// exactly what "Took too long" was.
// 24s was still too generous, because the two clocks do not start together:
// the client's 30s begins at UPLOAD, while this budget begins after the body is
// parsed. A phone pushing a ~200KB image over mobile data can spend several
// seconds before the cascade starts, so upload + 24s + catalog matching still
// overran 30s and the client aborted — showing a bare "Took too long" instead
// of the server's own explanation.
//
// 14s leaves real headroom on both sides. The trade is fewer attempts per scan,
// which is the right trade: a fast wrong answer the user can retry beats a slow
// timeout that tells them nothing.
const SCAN_BUDGET_MS = 16_000;
const STEP_TIMEOUT_MS = 8_000;
const SHELF_SCAN_BUDGET_MS = 35_000;
// 16s per shelf step so a slow first provider (OpenCodex) still leaves the free
// Workers AI step a real attempt inside the 35s budget (25s left it ~10s).
const SHELF_STEP_TIMEOUT_MS = 16_000;
// Do not start another model unless there is realistically time to finish it.
const MIN_STEP_MS = 3_000;
const NOT_LEGO_REASON = "Plot twist: that doesn't look like a LEGO set. Try pointing me at some bricks!";


// Describe LEGO set(s) in an image via any OpenAI-compatible client (OpenRouter
// free vision models or OpenAI gpt-4o-mini). Returns AI-described sets + usage.
export async function openaiVisionDescribe(
  client: OpenAI,
  model: string,
  image: string,
  opts: ScanPromptOpts = {},
  timeoutMs = STEP_TIMEOUT_MS,
): Promise<{
  sets: DescribedSet[];
  minifigs: DescribedMinifig[];
  imageClass: 'lego' | 'not_lego' | 'uncertain';
  parsed: boolean;
  usage?: { prompt_tokens?: number; completion_tokens?: number };
}> {
  const userText = (opts.prompt?.includes('shelf') || opts.prompt?.includes('SHELF') || opts.prompt?.includes('cabinet'))
    ? 'Identify EVERY distinct LEGO set visible in this shelf or display image. Respond with JSON.'
    : 'Identify the LEGO set(s) and minifigure(s) in this image. Respond with JSON.';
  const messages: Parameters<typeof client.chat.completions.create>[0]['messages'] = [
    { role: 'system', content: opts.prompt || SCAN_SYSTEM_PROMPT },
    { role: 'user', content: [
      { type: 'image_url', image_url: { url: image } },
      { type: 'text', text: userText },
    ] },
  ];
  // A step that never returns is worse than a step that fails: the caller has a
  // hard deadline, and one hung provider would spend the entire budget.
  const completion = await client.chat.completions.create({
    model,
    max_tokens: opts.maxTokens || 1200,
    stream: false,
    temperature: 0,
    response_format: { type: 'json_object' },
    reasoning_effort: 'low',
    // OpenAI rejects tool_choice when no tools are sent (HTTP 400), which took
    // gpt-4o out of every scan cascade. Other routes accept it as a no-op.
    ...(isOpenAIModel(model) ? {} : { tool_choice: 'none' as const }),
    messages,
  }, { timeout: timeoutMs });
  const text = completion.choices[0]?.message?.content;
  let sets: DescribedSet[] = [];
  let minifigs: DescribedMinifig[] = [];
  let parsed = false;
  let imageClass: 'lego' | 'not_lego' | 'uncertain' = 'uncertain';
  if (text) {
    try {
      // Some Gemini-compatible routes ignore response_format and add one outer
      // Markdown fence. Accept exactly that wrapper, never arbitrary prose.
      const normalized = text.trim().replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/i, '$1').trim();
      const payload = readScanPayload(JSON.parse(normalized));
      if (payload) {
        sets = payload.sets;
        minifigs = payload.minifigs;
        imageClass = payload.imageClass;
        parsed = true;
      }
    } catch { /* malformed model output — let the provider cascade continue */ }
  }
  return { sets, minifigs, imageClass, parsed, usage: completion.usage };
}

const CONFIDENCE_VALUES = new Set(['high', 'medium', 'low', 'none']);

function nullableString(value: unknown): boolean {
  return value === null || typeof value === 'string';
}

// OpenAI's own models (direct, or "openai/..." through a gateway).
function isOpenAIModel(model: string): boolean {
  return /^(openai\/|gpt-|o\d)/i.test(model);
}

// Validate a model's scan JSON. Entries that break the schema are dropped one
// by one, so a single odd row no longer throws away a whole shelf of good
// ones; the payload is rejected only when nothing valid is left of a non-empty
// list. A missing image_class is inferred instead of failing the response.
function readScanPayload(payload: unknown): {
  imageClass: 'lego' | 'not_lego' | 'uncertain';
  sets: DescribedSet[];
  minifigs: DescribedMinifig[];
} | null {
  if (!payload || typeof payload !== 'object') return null;
  const row = payload as Record<string, unknown>;
  if (!Array.isArray(row.sets)) return null;
  const rawFigs = row.minifigs == null ? [] : row.minifigs;
  if (!Array.isArray(rawFigs)) return null;
  const validSet = (item: unknown) => {
    if (!item || typeof item !== 'object') return false;
    const set = item as Record<string, unknown>;
    return nullableString(set.set_num)
      && typeof set.name === 'string'
      && nullableString(set.theme)
      && (set.year === null || set.year === undefined || (typeof set.year === 'number' && Number.isInteger(set.year)))
      && CONFIDENCE_VALUES.has(String(set.confidence))
      && typeof set.reasoning === 'string';
  };
  const validMinifig = (item: unknown) => {
    if (!item || typeof item !== 'object') return false;
    const fig = item as Record<string, unknown>;
    return typeof fig.name === 'string'
      && nullableString(fig.theme)
      && CONFIDENCE_VALUES.has(String(fig.confidence))
      && typeof fig.reasoning === 'string';
  };
  const sets = row.sets.filter(validSet) as DescribedSet[];
  const minifigs = rawFigs.filter(validMinifig) as DescribedMinifig[];
  if (!sets.length && !minifigs.length && (row.sets.length || rawFigs.length)) return null;
  const declared = String(row.image_class);
  const imageClass = ['lego', 'not_lego', 'uncertain'].includes(declared)
    ? declared as 'lego' | 'not_lego' | 'uncertain'
    : (sets.length || minifigs.length ? 'lego' : 'uncertain');
  return { imageClass, sets, minifigs };
}

/**
 * Vision cascade for the SHARED (keyless) scan, driven by the admin-tunable
 * route in `lib/llm-routing.ts` rather than a hardcoded if-chain.
 *
 * Each step names a provider + model and is tried in order; a step that errors,
 * or returns 200 with nothing usable, falls through to the next. "200 but
 * empty" deliberately counts as a miss — a provider that answers with no sets
 * has not identified anything, and treating it as success would strand the scan
 * on the cheapest tier.
 *
 * The `openrouter` step with an empty model id expands in place to the live
 * free-vision pool (refreshed daily into KV by the model-refresh cron), so that
 * position stays current without anyone editing the route.
 */
interface StepTiming { provider: string; model: string; ms: number; outcome: string }

async function describeSharedScan(
  env: Env,
  image: string,
  opts: ScanPromptOpts = {},
  timings: StepTiming[] = [],
  routeDeadline = Date.now() + SCAN_BUDGET_MS,
  workload: LlmWorkload = 'scan',
  freeOnly = false,
): Promise<{
  sets: DescribedSet[];
  minifigs: DescribedMinifig[];
  model: string;
  classification?: 'not_lego';
} | { error: string }> {
  const meta = { ...gatewayHeaders(env), ...gatewayMetadataHeader({ workload: 'scan-shared' }) };
  // Past the AI trial only free providers may answer (never a billed key).
  const route = await resolveRoute(env, workload);
  const steps = freeOnly ? freeOnlySteps(route) : route;
  const stepTimeout = workload === 'shelf' ? SHELF_STEP_TIMEOUT_MS : STEP_TIMEOUT_MS;
  let lastOpenAiError: unknown = null;
  let notLegoVotes = 0;
  let lastNotLegoModel = '';

  // Deadline, not just per-call timeouts: the point is that the CASCADE finishes
  // before the client gives up, however many steps it happens to contain.
  const msLeft = () => routeDeadline - Date.now();

  for (const step of steps) {
    if (msLeft() < MIN_STEP_MS) {
      console.warn(`[scan] budget spent — skipping remaining steps from ${step.provider}`);
      break;
    }
    // Gemini speaks its own REST shape, not the OpenAI one — separate client.
    if (step.provider === 'gemini') {
      // The server Gemini key is billed: a daily cap across all users keeps a
      // swarm of free accounts from running up the bill (Google-side quota is
      // the hard stop behind it).
      if (!(await spendQuotaFailClosed(env, 'gemini_paid'))) {
        timings.push({ provider: 'gemini', model: step.model, ms: 0, outcome: 'skipped: daily paid cap' });
        continue;
      }
      const t0 = Date.now();
      try {
        const outcome = await callGeminiScanOutcome(image, env.GEMINI_API_KEY ?? '', env, {
          routeThroughGateway: true, prompt: opts.prompt,
          model: step.model,
          timeoutMs: Math.min(stepTimeout, msLeft()),
        });
        await recordAiUsage(env, 'gemini', step.model, null);
        if (!outcome.ok) {
          await recordIntegrationAttempt(env, 'gemini', false, outcome.message);
          timings.push({ provider: 'gemini', model: step.model, ms: Date.now() - t0, outcome: outcome.kind });
          continue;
        }
        const r = outcome.value;
        await recordIntegrationAttempt(env, 'gemini', true);
        const hit = outcome.kind === 'match';
        timings.push({ provider: 'gemini', model: step.model, ms: Date.now() - t0, outcome: outcome.kind });
        if (hit) {
          return { sets: (r.sets ?? []) as DescribedSet[], minifigs: (r.minifigs ?? []) as DescribedMinifig[], model: step.model };
        }
        if (r?.image_class === 'not_lego') {
          notLegoVotes += 1;
          lastNotLegoModel = step.model;
          if (notLegoVotes >= 2) {
            return { sets: [], minifigs: [], model: step.model, classification: 'not_lego' };
          }
        }
      } catch (e) {
        await recordIntegrationAttempt(env, 'gemini', false, e);
        timings.push({ provider: 'gemini', model: step.model, ms: Date.now() - t0, outcome: `error: ${(e as Error).message.slice(0, 60)}` });
        console.warn('[scan] Gemini step failed:', (e as Error).message);
      }
      continue;
    }

    // Everything else is OpenAI-compatible; only the baseURL and key differ.
    const { client, models } = await openAiCompatibleStep(env, step, meta);
    if (!client) continue;
    for (const model of models) {
      // An `openrouter` pool step is MANY models; the budget has to be checked
      // per model, not per step, or one slow pool eats the whole request.
      if (msLeft() < MIN_STEP_MS) {
        console.warn(`[scan] budget spent inside ${step.provider} — stopping at ${model}`);
        break;
      }
      const t0 = Date.now();
      try {
        const { sets, minifigs, imageClass, parsed, usage } = await openaiVisionDescribe(
          client, model, image, opts, Math.min(stepTimeout, msLeft()),
        );
        await recordAiUsage(env, step.provider, model, usage, null);
        const hit = sets.length > 0 || minifigs.length > 0;
        timings.push({ provider: step.provider, model, ms: Date.now() - t0, outcome: hit ? 'match' : 'empty' });
        if (hit) {
          await recordIntegrationAttempt(env, step.provider, true);
          return { sets, minifigs, model };
        }
        if (parsed && imageClass === 'not_lego') {
          await recordIntegrationAttempt(env, step.provider, true);
          notLegoVotes += 1;
          lastNotLegoModel = model;
          if (notLegoVotes >= 2) {
            return { sets: [], minifigs: [], model, classification: 'not_lego' };
          }
          continue;
        }
        if (!parsed) await recordIntegrationAttempt(env, step.provider, false, 'Malformed scan response');
      } catch (e) {
        timings.push({ provider: step.provider, model, ms: Date.now() - t0, outcome: `error: ${(e as Error).message.slice(0, 60)}` });
        await recordIntegrationAttempt(env, step.provider, false, (e as Error).message);
        if (step.provider === 'openai') lastOpenAiError = e;
        console.warn(`[scan] ${step.provider} ${model} failed:`, (e as Error).message);
      }
    }
  }

  // One explicit vote is sufficient only after the bounded cascade has had a
  // chance to find LEGO. Two matching votes may return early.
  if (notLegoVotes > 0) {
    return { sets: [], minifigs: [], model: lastNotLegoModel, classification: 'not_lego' };
  }

  if (lastOpenAiError) {
    await recordIntegrationAttempt(env, 'openai', false, lastOpenAiError);
    return { error: openAIIdentificationMessage(lastOpenAiError) };
  }
  // Two very different endings shared one message, and it cost hours of
  // misdiagnosis: "no provider is configured" was returned BOTH when the route
  // resolved to nothing AND when every step ran and came back empty. The second
  // case looks identical from outside while being the opposite problem, so a
  // 24s exhausted cascade read as a missing API key.
  if (!steps.length) {
    return { error: 'No AI provider is configured for photo identification.' };
  }
  return {
    error: `Tried ${timings.length || steps.length} AI provider${(timings.length || steps.length) === 1 ? '' : 's'} without a confident match. Try a clearer photo, or scan the barcode.`,
  };
}

app.use('*', optionalMember);

// Admin-only deployment-validation endpoint. It proves the authenticated
// Worker -> Access -> Tunnel -> Core01 path without making recognition a hard
// dependency of the public app or pretending the placeholder is a real model.
// No user data or image leaves Cloudflare.
app.get('/backend-health', requireAdmin, async (c) => {
  const result = await callRecognitionValidation(c.env);
  if (!result.ok) return c.json({ available: false, reason: result.reason }, result.reason === 'not_configured' ? 501 : 503);
  return c.json({ available: true, service: result.service, version: result.version });
});

// What the signed-in member has left on the shared server quota. The scanner
// shows the shelf count on the Shelf tab; BYOK users are never limited.
// POST /api/scan/training-photo/:id/confirm {set_num}: the member added this
// set after an opted-in photo scan, so it labels that photo.
app.post('/training-photo/:id/confirm', async (c) => {
  const userId = c.get('userId');
  if (!userId) return c.json({ error: 'Sign in required' }, 401);
  const body = await c.req.json<{ set_num?: string }>().catch(() => ({} as { set_num?: string }));
  const ok = await confirmTrainingScanPhoto(c.env, userId, c.req.param('id'), String(body.set_num ?? ''));
  return c.json({ ok });
});

// POST /api/scan/warm: the photo scanner just opened, so wake the SigLIP
// container (it sleeps after 15 idle minutes and a cold start outlasts the
// scan's embedding budget). Answers at once; the wake-up runs in the
// background and its duration is counted as 'siglip_warm' in
// client_metrics_daily ("warm:<1s" = it was already awake).
app.post('/warm', async (c) => {
  if (!c.get('userId')) return c.json({ error: 'Sign in required' }, 401);
  if (!siglipAvailable(c.env)) return c.json({ ok: true, siglip: false });
  c.executionCtx.waitUntil(siglipWarm(c.env).then(async (r) => {
    if (!r.skipped) await bumpServerMetric(c.env, 'siglip_warm', warmBucket(r.ms));
  }).catch(() => {}));
  return c.json({ ok: true, siglip: true }, 202);
});

// POST /api/scan/siglip-check {image} (admin): every recognition step's view
// of one photo, without quota, AI steps or side effects, for the "SigLIP
// check" workflow (scripts/scan-eval/siglip-live.mjs). Waits up to 60 s for
// the container so a cold start never hides SigLIP's answer.
app.post('/siglip-check', requireAdmin, async (c) => {
  const body = await c.req.json<{ image?: string }>().catch(() => ({} as { image?: string }));
  const image = String(body.image || '');
  if (!/^data:image\/(jpeg|png|webp);base64,/i.test(image)) return c.json({ error: 'image (data URL) required' }, 400);
  const t0 = Date.now();
  const [brickognize, vectors] = await Promise.all([
    identifySetWithBrickognize(c.env, image, { timeoutMs: 10_000 }),
    siglipAvailable(c.env) ? siglipEmbed(c.env, { images: [image] }, 60_000) : Promise.resolve(null),
  ]);
  const embedMs = Date.now() - t0;
  const predictions = 'predictions' in brickognize ? brickognize.predictions ?? [] : [];
  const vector = vectors?.[0] ?? null;
  const summarize = (o: Awaited<ReturnType<typeof siglipSecondOpinion>>) => o && ({
    accepted: o.accepted?.id ?? null,
    margin: Number(o.margin.toFixed(3)),
    ranked: o.ranked.slice(0, 5).map((r) => ({ id: r.id, b: Number(r.brickognize.toFixed(3)), sim: Number(r.similarity.toFixed(3)), score: Number(r.score.toFixed(3)) })),
  });
  const [views, noViews] = vector && predictions.length
    ? await Promise.all([
      siglipSecondOpinion(c.env, vector, predictions),
      siglipSecondOpinion({ ...c.env, SIGLIP_VIEWS: '0' }, vector, predictions),
    ])
    : [null, null];
  return c.json({
    brickognize: {
      kind: brickognize.kind,
      reason: 'reason' in brickognize ? brickognize.reason : null,
      top: brickognize.kind === 'accepted' ? brickognize.top.id : null,
      predictions: predictions.map((p) => ({ id: p.id, score: Number(p.score.toFixed(3)) })),
    },
    siglip: { available: siglipAvailable(c.env), vector: !!vector, ms: embedMs },
    fused_views: summarize(views),
    fused_catalog_only: summarize(noViews),
  });
});

app.get('/quota', async (c) => {
  const userId = c.get('userId') || '';
  if (!userId) return c.json({ error: 'Sign in to see your scan allowance.' }, 401);
  const pro = await isProMember(c.env, userId);
  const trial = await readAiTrial(c.env, userId);
  return c.json({
    ...(await scanAllowance(c.env.DB, userId, pro)),
    ai_trial: trial,
  });
});

app.post('/identify', async (c) => {
  const userId = c.get('userId') || '';
  const body = await c.req.json<{ mode?: string; image?: string; barcode?: string; ocr_candidates?: unknown; ocr_lines?: unknown }>();
  const { mode, image, barcode } = body;
  const shelfMode = mode === 'shelf';
  // One deadline covers validation, anti-abuse/quota work, provider calls, and
  // catalog matching. Shelf Snap receives an expanded budget for multi-set analysis.
  const routeDeadline = Date.now() + (shelfMode ? SHELF_SCAN_BUDGET_MS : SCAN_BUDGET_MS);

  if (mode === 'barcode') {
    if (!barcode) return c.json({ error: 'barcode required' }, 400);
    // Local first (catalog upc, every stored UPC/EAN, codes this user taught),
    // then live lookups (Brickset search, UPCitemdb) that save what they find.
    const match = (await findSetByBarcodeLocal(c.env, String(barcode), userId))
      ?? (await findSetByBarcodeRemote(c.env, String(barcode)));
    // Priced exactly like the set page (persisted v3 state), not a recompute.
    const set = match ? await hydrateScanSet(c.env.DB, match.setNum) : null;
    if (!set) {
      await recordScanOutcome(c.env, 'barcode', { identified: false, reason: 'not_in_catalog' }, 200);
      return c.json({ identified: false, reasoning: 'Barcode not in catalog. Try a photo scan instead.' });
    }
    await recordScanOutcome(c.env, 'barcode', { identified: true, barcode_source: match!.source }, 200);
    logEvent(c.env, 'scan_used', userId, { setNum: String(set.set_num || '') });
    const reasoning = match!.source === 'taught_by_you'
      ? 'Matched the barcode you taught us.'
      : 'Barcode matched in catalog.';
    return c.json({ identified: true, set, confidence: 'high', reasoning, barcode_source: match!.source });
  }

  if (mode !== 'image' && mode !== 'shelf') return c.json({ error: 'mode must be image, shelf or barcode' }, 400);
  if (!image) return c.json({ error: 'image required' }, 400);
  if (image.length > 2_000_000) return c.json({ error: 'Image too large (max ~1.5 MB)' }, 413);

  // Shelf Snap: same pipeline, exhaustive prompt + a completion budget sized
  // for up to SHELF_MAX_SETS sets instead of one.
  const promptOpts: ScanPromptOpts = shelfMode ? { prompt: SHELF_SCAN_PROMPT, maxTokens: 3500 } : { maxTokens: 1200 };

  const geminiKey = c.req.header('X-Gemini-Key');
  const openaiKey = c.req.header('X-OpenAI-Key');
  const requestKey = (c.req.header('Idempotency-Key') || '').trim();
  if (requestKey && !/^[A-Za-z0-9._:-]{16,128}$/.test(requestKey)) {
    return c.json({ error: 'Invalid Idempotency-Key.' }, 400);
  }
  let sharedRequestClaimed = false;
  // Legacy/API clients without a replay key still need a unique quota lease;
  // first-party clients always supply Idempotency-Key and receive replay safety.
  const quotaRequestKey = requestKey || crypto.randomUUID();
  const requestFingerprint = await scanRequestFingerprint(shelfMode ? 'shelf' : 'image', image);
  let sharedQuotaReserved = false;
  let sharedQuotaSettled = false;
  let sharedPro = false;
  let sharedFreeOnly = false;
  let sharedBuckets: ScanQuotaBucket[] = [];

  const settleReservedQuota = async (
    quotaState: 'consumed' | 'released',
    terminal?: { payload: Record<string, unknown>; status: number },
    releaseEndpoint?: string,
  ) => {
    if (!sharedQuotaReserved || sharedQuotaSettled) return;
    // A consumed scan can still hand one bucket back (the free monthly shelf
    // allowance on a scan that found nothing). Release it first so the main
    // statement below settles everything else.
    const statements = releaseEndpoint && quotaState === 'consumed' ? [c.env.DB.prepare(`
      UPDATE scan_quota_reservations
      SET state='released', updated_at=CURRENT_TIMESTAMP
      WHERE user_id=? AND request_key=? AND endpoint=? AND state='reserved'
    `).bind(userId, quotaRequestKey, releaseEndpoint)] : [];
    const main = statements.length;
    statements.push(c.env.DB.prepare(`
      UPDATE scan_quota_reservations
      SET state=?, updated_at=CURRENT_TIMESTAMP
      WHERE user_id=? AND request_key=? AND state='reserved'
    `).bind(quotaState, userId, quotaRequestKey));
    if (sharedRequestClaimed) {
      statements.push(c.env.DB.prepare(`
        UPDATE scan_requests
        SET quota_state=?,
            status=CASE WHEN ? IS NULL THEN status ELSE 'completed' END,
            response_json=COALESCE(?, response_json),
            updated_at=CURRENT_TIMESTAMP
        WHERE user_id=? AND request_key=? AND quota_state='reserved'
      `).bind(
        quotaState,
        terminal ? 'terminal' : null,
        terminal ? JSON.stringify(terminal) : null,
        userId,
        requestKey,
      ));
    }
    const results = await c.env.DB.batch(statements);
    if ((results[0]?.meta.changes ?? 0) + (main ? results[main]?.meta.changes ?? 0 : 0) < 1) {
      throw new Error('Scan quota settlement lost its reservation lease.');
    }
    if (sharedRequestClaimed && (results[main + 1]?.meta.changes ?? 0) !== 1) {
      throw new Error('Scan request settlement lost its processing lease.');
    }
    sharedQuotaSettled = true;
  };

  // Which step answered, for the scan_outcome metric (set by the paths below).
  let outcomeStep = '';
  const finalizeShared = async (payload: Record<string, unknown>, status: 200 | 202 | 400 | 402 | 409 | 413 | 429 | 500 | 503 = 200) => {
    // Shelf Snap tells the app what is left so it can show "2 of 3 left".
    if (shelfMode && sharedQuotaReserved && status < 500) {
      const missed = payload.identified === false;
      const allowance = await scanAllowance(c.env.DB, userId, sharedPro);
      // Still-reserved units are counted as used; a miss hands one back below.
      const giveBack = missed && !sharedPro ? 1 : 0;
      payload = {
        ...payload,
        quota: { ...allowance.shelf, used: allowance.shelf.used - giveBack, remaining: Math.min(allowance.shelf.limit, allowance.shelf.remaining + giveBack), pro: sharedPro },
      };
    }
    // Opt-in training photo (Settings > Data): keep this photo scan and hand its
    // id to the app, which confirms the label when the member adds a set.
    if (!shelfMode && status === 200 && userId && image && await trainingPhotosEnabled(c.env, userId)) {
      const predicted = (payload.set as { set_num?: string } | undefined)?.set_num
        ?? (payload.sets as Array<{ set_num?: string }> | undefined)?.[0]?.set_num ?? null;
      const trainingId = await saveTrainingScanPhoto(c.env, userId, image, predicted);
      if (trainingId) payload = { ...payload, training_photo_id: trainingId };
    }
    const terminal = { payload, status };
    // Validation / quota denials (4xx) are not recognition outcomes.
    if (status < 400 || status >= 500) await recordScanOutcome(c.env, shelfMode ? 'shelf' : 'image', { ...payload, provider: payload.provider ?? outcomeStep }, status);
    if (status >= 500) await settleReservedQuota('released', terminal);
    else await settleReservedQuota('consumed', terminal, shelfMode && payload.identified === false ? SHELF_MONTH_ENDPOINT : undefined);
    // A denial has no reservation to settle but is still terminal/replayable.
    if (sharedRequestClaimed && !sharedQuotaReserved) {
      const finalized = await c.env.DB.prepare(`
      UPDATE scan_requests SET status='completed', response_json=?, updated_at=CURRENT_TIMESTAMP
      WHERE user_id=? AND request_key=? AND status='processing'
    `).bind(JSON.stringify(terminal), userId, requestKey).run();
      if ((finalized.meta.changes ?? 0) !== 1) {
        throw new Error('Scan request completion lost its processing lease.');
      }
    }
    return c.json(payload, status);
  };

  const NOT_FOUND = shelfMode
    ? "Couldn't identify any sets on that shelf. Try a closer, well-lit photo — a few sets at a time works best."
    : "Couldn't confidently identify a set. Try a clearer photo, include the box number, or scan the barcode.";
  // Match AI-described sets to the catalog (exact number, then FTS name search)
  // and shape the response. Shared by every provider path below.
  const respondMatched = async (describedSets: DescribedSet[], describedMinifigs: DescribedMinifig[], model: string) => {
    if (Date.now() >= routeDeadline - 250) {
      return finalizeShared({ identified: false, reason: 'provider_timeout', reasoning: 'The scanner ran out of time. Please try again.' }, 503);
    }
    const setMatch = await matchSetsToCatalog(c.env, describedSets.slice(0, SHELF_MAX_SETS));
    const figMatch = await matchMinifigsToCatalog(c.env, describedMinifigs);
    if (!setMatch.sets.length && !figMatch.minifigs.length) return finalizeShared({ identified: false, reasoning: NOT_FOUND });
    const firstId = String((setMatch.sets[0] as Record<string, unknown>)?.set_num || (figMatch.minifigs[0] as Record<string, unknown>)?.fig_num || '');
    logEvent(c.env, 'scan_used', userId, { setNum: firstId });
    return finalizeShared({ identified: true, sets: setMatch.sets, minifigs: figMatch.minifigs, confidence: setMatch.topConfidence, reasoning: setMatch.reasoning, model });
  };

  // 1. BYOK Gemini — the user's own key, called directly on their quota.
  if (geminiKey) {
    outcomeStep = 'own-key';
    let res: Awaited<ReturnType<typeof callGeminiScan>> = null;
    try { res = await callGeminiScan(image, geminiKey, c.env, { prompt: promptOpts.prompt }); }
    catch (e) {
      console.warn('[scan] BYOK Gemini failed:', (e as Error).message);
      return c.json({ identified: false, reasoning: 'Gemini is temporarily unavailable. Please try again.' });
    }
    const sets = res?.sets ?? [];
    const minifigs = res?.minifigs ?? [];
    if (!res) return c.json({ identified: false, reasoning: 'Gemini did not return a usable response. Please try again.' });
    if (res.image_class === 'not_lego' && !sets.length && !minifigs.length) {
      return c.json({ identified: false, reason: 'not_lego', reasoning: NOT_LEGO_REASON });
    }
    if (!sets.length && !minifigs.length) {
      return c.json({ identified: false, reasoning: 'The AI could not confidently classify this photo. Please try a clearer image.' });
    }
    return respondMatched(sets as DescribedSet[], minifigs as DescribedMinifig[], MODELS.scan);
  }

  // Shared (server-key) scanning requires sign-in; BYOK OpenAI needs only the key.
  if (!openaiKey && !userId) {
    return c.json({ error: 'Sign in or add your own Gemini/OpenAI key for photo scanning.' }, 401);
  }

  // 2. BYOK OpenAI — the user's own key, called directly.
  if (openaiKey) {
    outcomeStep = 'own-key';
    const client = new OpenAI({ apiKey: openaiKey, maxRetries: 0 });
    let described: Awaited<ReturnType<typeof openaiVisionDescribe>> = {
      sets: [], minifigs: [], imageClass: 'uncertain', parsed: false,
    };
    try { described = await openaiVisionDescribe(client, MODELS.openaiFallback, image, promptOpts); }
    catch (e) { return c.json({ identified: false, reasoning: openAIIdentificationMessage(e) }); }
    if (!described.parsed) {
      return c.json({ identified: false, reasoning: 'The AI returned an unreadable response. Please try again.' });
    }
    if (described.imageClass === 'not_lego' && !described.sets.length && !described.minifigs.length) {
      return c.json({ identified: false, reason: 'not_lego', reasoning: NOT_LEGO_REASON });
    }
    if (!described.sets.length && !described.minifigs.length) {
      return c.json({ identified: false, reasoning: 'The AI could not confidently classify this photo. Please try a clearer image.' });
    }
    return respondMatched(described.sets, described.minifigs, MODELS.openaiFallback);
  }

  // 3. SHARED keyless path: Turnstile (opt-in) + per-user rate limit +
  //    Brickognize first (unless emergency-disabled), then the admin-tuned AI
  //    cascade. GLM is not added here or to the route defaults.
  // Turnstile tokens are bound to web hostnames and cannot be minted reliably
  // by the bundled Capacitor WebView (`https://localhost`). Authenticated
  // Android scans remain cost-bounded by the per-user quota below. The platform
  // header is not an auth boundary; a spoofed caller still needs a valid member
  // JWT and remains capped to the same daily quota.
  // Once Play Integrity enforcement is on, the Android skip also needs a valid
  // attestation (lib/play-integrity.ts); otherwise the request takes the
  // Turnstile path like the web.
  const claimsAndroid = c.req.header('X-Brickvault-Platform')?.toLowerCase() === 'android' && !!userId;
  const authenticatedAndroid = claimsAndroid && (!playIntegrityEnforced(c.env)
    || await attestationValid(c.env, userId, c.req.header('X-Brickvault-Attestation')));
  if (claimsAndroid && !authenticatedAndroid) console.warn('[scan] android scan without a valid attestation');
  if (c.env.TURNSTILE_SECRET_KEY && !authenticatedAndroid) {
    const token = c.req.header('cf-turnstile-token');
    const verified = await verifyTurnstileToken(
      token,
      c.env.TURNSTILE_SECRET_KEY,
      c.req.header('cf-connecting-ip'),
    );
    if (!verified) {
      // Distinguish "the browser never produced a token" from "the token was
      // rejected". They have completely different causes and the old shared
      // message pointed at neither: the usual reason for a missing token is
      // that the widget's allowed-hostname list has not caught up with the
      // site's current domain, which no amount of refreshing fixes. The client
      // reports why it gave up in X-Turnstile-Reason (see scanner.js).
      const reason = (c.req.header('X-Turnstile-Reason') || '').slice(0, 40);
      console.warn(`[scan] turnstile blocked: token=${token ? 'present-rejected' : 'absent'} reason=${reason || 'n/a'}`);
      return c.json({
        error: token
          ? 'Bot check failed. Refresh and try again, or add your own Gemini/OpenAI key for unlimited scanning.'
          : 'Bot check could not run in this browser. Sign in on the app, or add your own Gemini/OpenAI key in Me > Integrations to scan without it.',
        turnstile: token ? 'rejected' : 'absent',
      }, 403);
    }
  }

  // Claim the logical shared scan before quota or provider work. Replays of a
  // completed request get the stored response; concurrent duplicates do no work.
  if (requestKey) {
    const inserted = await c.env.DB.prepare(`
      INSERT OR IGNORE INTO scan_requests (user_id, request_key, request_fingerprint, status)
      VALUES (?, ?, ?, 'processing')
    `).bind(userId, requestKey, requestFingerprint).run();
    if ((inserted.meta.changes ?? 0) === 0) {
      const prior = await c.env.DB.prepare(`
        SELECT request_fingerprint, status, response_json, quota_state FROM scan_requests
        WHERE user_id=? AND request_key=?
      `).bind(userId, requestKey).first<{
        request_fingerprint: string;
        status: string;
        response_json: string | null;
        quota_state: string;
      }>();
      if (prior && prior.request_fingerprint !== requestFingerprint) {
        return c.json({ error: 'Idempotency-Key was already used for a different scan.', reason: 'key_conflict' }, 409);
      }
      if (prior?.status === 'completed' && prior.response_json) {
        try {
          const saved = JSON.parse(prior.response_json) as { payload: Record<string, unknown>; status: 200 | 202 | 400 | 409 | 413 | 429 | 500 | 503 };
          return c.json(saved.payload, saved.status);
        } catch { /* malformed records fail closed below */ }
      }
      // A Worker can be terminated after claiming a request but before writing a
      // terminal response. Reclaim only old claims with no live quota lease;
      // active or reserved work remains protected from duplicate provider calls.
      const reclaimed = prior?.status === 'processing' && prior.quota_state !== 'reserved'
        ? await c.env.DB.prepare(`
          UPDATE scan_requests
          SET request_fingerprint=?, quota_state='none', updated_at=CURRENT_TIMESTAMP
          WHERE user_id=? AND request_key=? AND status='processing'
            AND quota_state!='reserved' AND updated_at < datetime('now', '-30 minutes')
        `).bind(requestFingerprint, userId, requestKey).run()
        : null;
      if ((reclaimed?.meta.changes ?? 0) !== 1) {
        c.header('Retry-After', '2');
        return c.json({ error: 'This scan is already being processed.', reason: 'in_progress' }, 409);
      }
    }
    sharedRequestClaimed = true;
  }

  // Per-step timings ride along on every non-match reply. Until now a failed
  // scan said only "no match" or was cut off by the client, so there was no way
  // to tell a provider that answered "nothing here" from one that burned the
  // whole budget — the difference between a photo problem and a routing problem.
  const timings: StepTiming[] = [];
  const started = Date.now();

  // Text extraction happened locally on the captured still. Resolve only one
  // catalog identity: an explicit "Set 75313" label, or a bare box-front number
  // that the rest of the box text corroborates (piece count, name or theme).
  // Malformed, unmapped, or ambiguous candidates fall through to Brickognize
  // then AI. This runs BEFORE the quota is reserved: an on-device OCR hit is a
  // free catalog lookup and must not use up one of the day's photo scans.
  if (!shelfMode && (body.ocr_candidates != null || body.ocr_lines != null)) {
    const t0 = Date.now();
    const ocr = await resolveOcrSetNum(c.env.DB, parseOcrSetNumbers(body.ocr_candidates), sanitizeOcrInput(body.ocr_lines));
    timings.push({
      provider: 'local-ocr',
      model: ocr.kind === 'accepted' ? ocr.method : 'set-number',
      ms: Date.now() - t0,
      outcome: ocr.kind,
    });
    if (ocr.kind === 'accepted') {
      const set = await hydrateScanSet(c.env.DB, ocr.setNum);
      if (set) {
        outcomeStep = 'local-ocr';
        logEvent(c.env, 'scan_used', userId, { setNum: ocr.setNum });
        return finalizeShared({
          identified: true,
          sets: [set],
          minifigs: [],
          confidence: 'high',
          reasoning: 'On-device text recognition found an exact catalog match.',
          model: 'ocr/set-number',
          source: 'local-ocr',
          local_recognition: { outcome: 'identified', method: 'ocr', set_num: ocr.setNum },
          timings,
        });
      }
    }
  }

  {
    // Per-user cap on the shared server quota (BYOK above bypasses this entirely).
    // Single photos use the daily photo bucket (Pro gets 5x). Shelf Snap has its
    // own buckets: a monthly teaser for free accounts, a daily cap for Pro.
    const units = shelfMode ? SHELF_SCAN_UNITS : SINGLE_SCAN_UNITS;
    // BYOK-first: past the new-account trial, scans keep working on the free
    // models only (same limits); the paid Gemini step is skipped.
    const access = await aiAccess(c.env, userId, shelfMode ? 'shelf' : 'scan', false);
    sharedFreeOnly = access.mode === 'free';
    sharedPro = await isProMember(c.env, userId);
    sharedBuckets = scanQuotaBuckets(shelfMode, sharedPro, new Date());
    const quota = await consumeSharedScanQuota(c.env.DB, userId, quotaRequestKey, units, sharedBuckets);
    if (!quota.allowed) {
      const shelfPro = quota.bucket.reason === 'shelf_pro';
      return finalizeShared({
        error: shelfPro
          ? `You've used your ${FREE_SHELF_MONTHLY_LIMIT} free shelf scans this month. Shelf scanning is a Pro perk; single photo and barcode scans stay free.`
          : `Rate limit: ${quota.bucket.label}. Add your own Gemini/OpenAI key for unlimited scanning.`,
        reason: quota.bucket.reason,
        ...(sharedFreeOnly ? { code: 'byok_suggested' } : {}),
        ...(shelfMode ? { quota: { used: quota.bucket.limit, limit: quota.bucket.limit, remaining: 0, period: quota.bucket.endpoint === SHELF_MONTH_ENDPOINT ? 'month' : 'day', pro: sharedPro } } : {}),
      }, 429);
    }
    sharedQuotaReserved = true;
    if (sharedRequestClaimed) {
      await c.env.DB.prepare(`
        UPDATE scan_requests
        SET quota_state='reserved', quota_units=?, quota_buckets_json=?, updated_at=CURRENT_TIMESTAMP
        WHERE user_id=? AND request_key=?
      `).bind(
        units,
        JSON.stringify(sharedBuckets.map((bucket) => ({ endpoint: bucket.endpoint, windowStart: bucket.windowStart }))),
        userId,
        requestKey,
      ).run();
    }
  }

  // Brickognize is the first recognizer for ordinary shared single-set photos.
  // Shelf Snap needs multi-object recognition, and BYOK calls promise to use the
  // member's selected provider. Acceptance requires score + result-margin gates
  // in lib/brickognize and an exact local catalog mapping. Every other outcome
  // falls through to the existing non-GLM AI cascade.
  if (!shelfMode && !geminiKey && !openaiKey && c.env.BRICKOGNIZE_ENABLED !== '0') {
    const t0 = Date.now();
    // Preserve enough of the 14s request budget for at least one AI fallback.
    const brickognizeBudget = Math.min(3_000, routeDeadline - Date.now() - MIN_STEP_MS);
    if (brickognizeBudget >= 250) {
      // SigLIP embeds the photo in parallel, so the second opinion costs no
      // extra wait when Brickognize is unsure (lib/siglip.ts).
      const siglipVector = siglipAvailable(c.env)
        ? siglipEmbed(c.env, { images: [image] }, brickognizeBudget).then((v) => v?.[0] ?? null)
        : Promise.resolve(null);
      const brickognize = await identifySetWithBrickognize(c.env, image, {
        timeoutMs: brickognizeBudget,
        signal: c.req.raw.signal,
      });
      timings.push({
        provider: 'brickognize',
      model: 'sets-v1',
      ms: Date.now() - t0,
      outcome: brickognize.kind === 'accepted'
        ? (brickognize.cached ? 'accepted_cache' : 'accepted')
        : brickognize.reason,
    });
    if (brickognize.kind === 'accepted') {
      const bareId = brickognize.top.id.replace(/-\d+$/, '');
      const canonicalId = /-\d+$/.test(brickognize.top.id) ? brickognize.top.id : `${brickognize.top.id}-1`;
      // Prefer the id as returned, then its "-1" form, then the bare number;
      // priced exactly like the set page.
      const hydrated = await hydrateScanSets(c.env.DB, [brickognize.top.id, canonicalId, bareId]);
      const set = hydrated?.get(brickognize.top.id) ?? hydrated?.get(canonicalId) ?? hydrated?.get(bareId) ?? null;
      if (set) {
        const brickognizeConfidence = brickognize.top.score >= BRICKOGNIZE_SCORE_HIGH ? 'high' : 'medium';
        outcomeStep = 'brickognize';
        logEvent(c.env, 'scan_used', userId, { setNum: String(set.set_num || '') });
        return finalizeShared({
          identified: true,
          sets: [{
            ...set,
            match_confidence: brickognizeConfidence,
            match_reasoning: `Brickognize exact catalog match (${brickognize.top.id}, ${(brickognize.top.score * 100).toFixed(1)}%).`,
          }],
          minifigs: [],
          confidence: brickognizeConfidence,
          reasoning: `Brickognize matched ${brickognize.top.name}.`,
          model: 'brickognize/sets-v1',
          diag: {
            timings,
            total_ms: Date.now() - started,
            image_kb: Math.round(image.length / 1024),
          },
        });
      }
      timings[timings.length - 1].outcome = 'unmapped';
    }
    if (siglipAvailable(c.env) && brickognize.kind === 'fallback' && 'predictions' in brickognize && brickognize.predictions.length) {
      const t1 = Date.now();
      const vector = await siglipVector;
      const opinion = vector ? await siglipSecondOpinion(c.env, vector, brickognize.predictions) : null;
      timings.push({
        provider: 'siglip',
        model: 'siglip-base-fusion',
        ms: Date.now() - t1,
        outcome: !vector ? 'no_vector' : !opinion ? 'error' : opinion.accepted ? 'accepted' : 'low_margin',
      });
      const pick = opinion?.accepted;
      // Real-world SigLIP hit rate: accepted / low_margin / no_vector (container
      // asleep or too slow) / error, counted as 'scan_siglip'.
      await bumpServerMetric(c.env, 'scan_siglip', timings[timings.length - 1].outcome);
      if (pick) {
        const hydrated = await hydrateScanSets(c.env.DB, [pick.id, pick.id.replace(/-\d+$/, '')]);
        const set = hydrated?.get(pick.id) ?? hydrated?.get(pick.id.replace(/-\d+$/, '')) ?? null;
        if (set) {
          outcomeStep = 'siglip';
          logEvent(c.env, 'scan_used', userId, { setNum: String(set.set_num || '') });
          return finalizeShared({
            identified: true,
            sets: [{
              ...set,
              match_confidence: 'medium',
              match_reasoning: `Brickognize + SigLIP image match (${pick.id}, margin ${opinion!.margin.toFixed(2)}).`,
            }],
            minifigs: [],
            confidence: 'medium',
            reasoning: `Brickognize and SigLIP image similarity agree on ${set.name || pick.id}.`,
            model: 'brickognize+siglip',
            diag: {
              timings,
              total_ms: Date.now() - started,
              image_kb: Math.round(image.length / 1024),
            },
          });
        }
        timings[timings.length - 1].outcome = 'unmapped';
      }
    }
    }
  }

  let desc: Awaited<ReturnType<typeof describeSharedScan>>;
  try {
    desc = await describeSharedScan(c.env, image, promptOpts, timings, routeDeadline, shelfMode ? 'shelf' : 'scan', sharedFreeOnly);
  } catch (error) {
    await settleReservedQuota('released');
    throw error;
  }
  const diag = {
    timings,
    total_ms: Date.now() - started,
    image_kb: Math.round(image.length / 1024),
  };
  if ('error' in desc) return finalizeShared({ identified: false, reason: 'provider_unavailable', reasoning: desc.error, diag }, 503);
  if (desc.classification === 'not_lego' && !desc.sets.length && !desc.minifigs.length) {
    return finalizeShared({ identified: false, reason: 'not_lego', reasoning: NOT_LEGO_REASON, diag });
  }
  outcomeStep = timings.filter((t) => t.outcome === 'match' || t.outcome === 'identified').pop()?.provider || 'ai';
  return respondMatched(desc.sets, desc.minifigs, desc.model);
});

export { app as scanRoute };
