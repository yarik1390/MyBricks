import { Hono } from 'hono';
import OpenAI from 'openai';
import { requireMember } from '../auth';
import { buildAdvisorContext } from '../lib/advisor-context';
import { buildAdvisorLookups, sanitizeHistory, type AdvisorTurn } from '../lib/advisor-lookups';
import { fetchTracked } from '../lib/http';
import { recordIntegrationAttempt } from '../lib/integration-health';
import { logEvent } from '../lib/analytics';
import { MODELS, geminiUrl, gatewayHeaders, gatewayMetadataHeader } from '../lib/llm';
import { resolveRoute, type LlmProvider } from '../lib/llm-routing';
import { openAiCompatibleStep } from '../lib/llm-clients';
import { recordAiUsage } from '../lib/ai-usage';
import type { Env, Variables } from '../types';
import { hasProAccess } from '../lib/early-access';
import { aiAccess, byokSuggested, freeOnlySteps } from '../lib/ai-access';
import { spendQuotaFailClosed } from '../lib/api-quota';

const app = new Hono<{ Bindings: Env; Variables: Variables }>();

// Free-tier server-key limit; bypassed entirely when the user supplies their own Gemini key.
const ADVISOR_DAILY_LIMIT = 10;
// Pro (is_supporter) gets five times the server-key quota.
const ADVISOR_PRO_DAILY_LIMIT = 50;

/** Route-step provider -> the label the user-facing error names. */
function providerLabelFor(provider: LlmProvider): 'gemini' | 'openai' {
  return provider === 'gemini' ? 'gemini' : 'openai';
}

function providerUserMessage(provider: 'gemini' | 'openai', error: unknown): string {
  const message = error instanceof Error ? error.message : String(error || '');
  const statusFromMessage = Number(message.match(/HTTP\s+(\d{3})/i)?.[1] || 0);
  const status = typeof (error as { status?: unknown })?.status === 'number'
    ? (error as { status: number }).status
    : statusFromMessage;
  const label = provider === 'gemini' ? 'Gemini' : 'OpenAI';

  if (status === 401 || status === 403 || /api key|unauthorized|forbidden|permission/i.test(message)) {
    return `${label} key could not be used. Check the key in Settings.`;
  }
  if (status === 429 || /quota|rate limit/i.test(message)) {
    return `${label} quota or rate limit was reached. Try again later or switch AI keys.`;
  }
  if (status >= 500 || /timeout|network|fetch/i.test(message)) {
    return `${label} is temporarily unavailable. Try again in a moment.`;
  }
  return `The advisor could not get an AI response from ${label}.`;
}

/** Earlier turns + the new question as Gemini `contents`. */
export function geminiContents(history: AdvisorTurn[], q: string): { role: 'user' | 'model'; parts: { text: string }[] }[] {
  const out = history.map((t) => ({ role: t.role === 'ai' ? 'model' as const : 'user' as const, parts: [{ text: t.text }] }));
  // Gemini wants the conversation to open with a user turn.
  while (out.length && out[0].role === 'model') out.shift();
  out.push({ role: 'user', parts: [{ text: q }] });
  return out;
}

/** System prompt + earlier turns + the new question as OpenAI-style messages. */
export function chatMessages(systemPrompt: string, history: AdvisorTurn[], q: string): { role: 'system' | 'user' | 'assistant'; content: string }[] {
  return [
    { role: 'system', content: systemPrompt },
    ...history.map((t) => ({ role: t.role === 'ai' ? 'assistant' as const : 'user' as const, content: t.text })),
    { role: 'user', content: q },
  ];
}

/**
 * Stream one Gemini turn into the SSE writer. Returns whether any text was
 * emitted — the caller uses that to decide if it may still fall through to the
 * next provider (see the cascade in the route below).
 *
 * Server-key calls go through the Cloudflare AI Gateway; BYOK calls do not and
 * keep their own inline path, so a user's key never transits our gateway.
 */
async function streamGeminiAdvisor(
  env: Env,
  model: string,
  systemPrompt: string,
  contents: ReturnType<typeof geminiContents>,
  send: (obj: Record<string, unknown>) => Promise<void>,
): Promise<boolean> {
  const resp = await fetchTracked(
    env,
    'gemini',
    geminiUrl(model, { env, method: 'streamGenerateContent', query: '?alt=sse', routeThroughGateway: true }),
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': env.GEMINI_API_KEY ?? '' },
      body: JSON.stringify({
        system_instruction: { parts: [{ text: systemPrompt }] },
        contents,
        generationConfig: { maxOutputTokens: 512 },
      }),
    },
  );
  if (!resp.ok || !resp.body) throw new Error(`HTTP ${resp.status}`);
  const reader = resp.body.getReader();
  const tdec = new TextDecoder();
  let buf = '';
  let emitted = false;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += tdec.decode(value, { stream: true });
    const parts = buf.split('\n');
    buf = parts.pop() ?? '';
    for (const line of parts) {
      if (!line.startsWith('data: ')) continue;
      try {
        const parsed = JSON.parse(line.slice(6)) as Record<string, unknown>;
        const candidates = parsed['candidates'] as { content?: { parts?: { text?: string }[] } }[] | undefined;
        const text = candidates?.[0]?.content?.parts?.[0]?.text ?? '';
        if (text) { emitted = true; await send({ text }); }
      } catch {}
    }
  }
  return emitted;
}

app.use('*', requireMember);

app.post('/', async (c) => {
  const userId = c.get('userId');
  const body = await c.req.json<{ q?: string; history?: unknown }>().catch(() => ({ q: '' } as { q?: string; history?: unknown }));
  const q = (body.q || '').trim().slice(0, 500);
  // Earlier turns of this chat (kept on the device), so follow-ups work.
  const history = sanitizeHistory(body.history);
  if (!q) return c.json({ error: 'q is required' }, 400);

  const geminiKey = c.req.header('X-Gemini-Key');
  const openaiKey = c.req.header('X-OpenAI-Key');
  // BYOK-first: past the new-account trial the advisor runs on the free
  // models only (Workers AI, Groq); paid server keys are skipped.
  const access = await aiAccess(c.env, userId, 'advisor', !!(geminiKey || openaiKey));

  // Rate limit for server-key path only (BYOK bypasses it).
  if (!geminiKey && !openaiKey) {
    const windowStart = new Date();
    windowStart.setHours(0, 0, 0, 0);
    const ws = windowStart.toISOString();
    // Atomic increment+read: RETURNING the new count in one statement closes the
    // read-after-write race where two concurrent requests both pass the limit.
    const rl = await c.env.DB.prepare(`
      INSERT INTO rate_limits (user_id, endpoint, window_start, hit_count)
      VALUES (?, 'advisor', ?, 1)
      ON CONFLICT (user_id, endpoint, window_start) DO UPDATE SET hit_count = rate_limits.hit_count + 1
      RETURNING hit_count
    `).bind(userId, ws).first<{ hit_count: number }>();
    const used = rl?.hit_count ?? 0;
    if (used > ADVISOR_DAILY_LIMIT) {
      const pref = await c.env.DB.prepare('SELECT is_supporter FROM user_prefs WHERE user_id=?')
        .bind(userId).first<{ is_supporter: number }>().catch(() => null);
      const limit = hasProAccess(c.env, pref?.is_supporter) ? ADVISOR_PRO_DAILY_LIMIT : ADVISOR_DAILY_LIMIT;
      if (used > limit) {
        return c.json({ error: `Rate limit: ${limit} advisor queries per day. Add your Gemini key in Settings for unlimited access.`, ...byokSuggested('advisor', access) }, 429);
      }
    }
  }

  logEvent(c.env, 'advisor_used', userId);
  const [context, lookups] = await Promise.all([
    buildAdvisorContext(userId, c.env),
    buildAdvisorLookups(c.env, userId, q, history),
  ]);

  const systemPrompt = `You are the BricksVault assistant, a knowledgeable LEGO investment and collection advisor. You have the user's real collection data below${lookups ? ', plus live catalog lookups for this question' : ''}. Answer concisely and specifically: reference actual set names and numbers, and recommend actionable decisions. For prices, values, retirement and deals, use only the numbers given below; if a set has no value here, say BricksVault has no reliable price for it yet instead of guessing. Answer in the language the user writes in. Keep responses under 300 words unless the user asks for more detail.

${context}${lookups ? `\n\nLIVE LOOKUPS FOR THIS QUESTION\n${lookups}` : ''}`;
  const contents = geminiContents(history, q);
  const messages = chatMessages(systemPrompt, history, q);

  const { readable, writable } = new TransformStream();
  const writer = writable.getWriter();
  const enc = new TextEncoder();

  const send = async (obj: Record<string, unknown>) => {
    await writer.write(enc.encode(`data: ${JSON.stringify(obj)}\n\n`));
  };

  // Stream in a detached async task so we can return the Response immediately
  // Which engine answered: sent to the app with the last event so a rating
  // (thumbs up/down) can say which model it was about.
  let answeredBy: { provider: string; model: string } | null = null;

  c.executionCtx.waitUntil((async () => {
    try {
      if (geminiKey) {
        // Gemini path: use the scan helper but adapted for text-only chat
        const resp = await fetchTracked(
          c.env,
          'gemini',
          // BYOK advisor: call Google directly with the user's key.
          geminiUrl(MODELS.advisor, { method: 'streamGenerateContent', query: '?alt=sse' }),
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'x-goog-api-key': geminiKey },
            body: JSON.stringify({
              system_instruction: { parts: [{ text: systemPrompt }] },
              contents,
              generationConfig: { maxOutputTokens: 512 },
            }),
          },
          // The user's own key: not evidence about the server key.
          { record: false },
        );
        if (!resp.ok || !resp.body) {
          await send({ error: providerUserMessage('gemini', `HTTP ${resp.status}`) });
          await send({ done: true });
          await writer.close();
          return;
        }
        const reader = resp.body.getReader();
        const tdec = new TextDecoder();
        let buf = '';
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += tdec.decode(value, { stream: true });
          const parts = buf.split('\n');
          buf = parts.pop() ?? '';
          for (const line of parts) {
            if (!line.startsWith('data: ')) continue;
            try {
              const parsed = JSON.parse(line.slice(6)) as Record<string, unknown>;
              const candidates = parsed['candidates'] as { content?: { parts?: { text?: string }[] } }[] | undefined;
              const text = candidates?.[0]?.content?.parts?.[0]?.text ?? '';
              if (text) await send({ text });
            } catch {}
          }
        }
        answeredBy = { provider: 'gemini_byok', model: MODELS.advisor };
      } else if (openaiKey) {
        // BYOK OpenAI: the user's own key, direct, no cascade and no gateway.
        const openai = new OpenAI({ apiKey: openaiKey });
        const stream = await openai.chat.completions.create({
          model: MODELS.openaiFallback,
          max_tokens: 512,
          stream: true,
          messages,
        });
        for await (const chunk of stream) {
          const text = chunk.choices[0]?.delta?.content ?? '';
          if (text) await send({ text });
        }
        answeredBy = { provider: 'openai_byok', model: MODELS.openaiFallback };
      } else {
        // SERVER-key cascade, ordered by the admin-tunable advisor route.
        //
        // One constraint shapes this loop: once a step has emitted a token to
        // the client we are committed to it. The bytes are already on the wire,
        // so falling through to another provider would splice two different
        // answers into one reply. A step may therefore only be retried if it
        // failed BEFORE producing text — `emitted` is what enforces that.
        const meta = { ...gatewayHeaders(c.env), ...gatewayMetadataHeader({ workload: 'advisor' }) };
        const route = await resolveRoute(c.env, 'advisor');
        const steps = access.mode === 'free' ? freeOnlySteps(route) : route;
        let emitted = false;
        let lastError: unknown = null;
        let lastProvider: LlmProvider = 'openai';

        for (const step of steps) {
          lastProvider = step.provider;
          try {
            if (step.provider === 'gemini') {
              // Billed server key: shared daily cap across all users.
              if (!(await spendQuotaFailClosed(c.env, 'gemini_paid'))) continue;
              emitted = await streamGeminiAdvisor(c.env, step.model, systemPrompt, contents, send);
            } else {
              const { client, models } = await openAiCompatibleStep(c.env, step, meta, 'text');
              if (!client) continue;
              if (step.provider === 'workersai') {
                // The Workers AI binding answers in one piece (no stream).
                const done = await client.chat.completions.create({
                  model: models[0],
                  max_tokens: 512,
                  messages,
                });
                const text = done.choices[0]?.message?.content?.trim() ?? '';
                if (text) { emitted = true; await send({ text }); }
                await recordAiUsage(c.env, step.provider, models[0], (done.usage ?? null) as { prompt_tokens?: number; completion_tokens?: number } | null, null);
              }
              for (const model of step.provider === 'workersai' ? [] : models) {
                const stream = await client.chat.completions.create({
                  model,
                  max_tokens: 512,
                  stream: true,
                  stream_options: { include_usage: true },
                  messages,
                });
                let usage: unknown = null;
                for await (const chunk of stream) {
                  const text = chunk.choices[0]?.delta?.content ?? '';
                  if (text) { emitted = true; await send({ text }); }
                  if ((chunk as { usage?: unknown }).usage) usage = (chunk as { usage?: unknown }).usage;
                }
                await recordAiUsage(
                  c.env, step.provider, model,
                  usage as { prompt_tokens?: number; completion_tokens?: number } | null,
                  null,
                );
                if (emitted) break;
              }
            }
            if (emitted) {
              answeredBy = { provider: step.provider, model: step.model };
              await recordIntegrationAttempt(c.env, step.provider, true);
              break;
            }
          } catch (e) {
            lastError = e;
            await recordIntegrationAttempt(c.env, step.provider, false, e);
            if (emitted) break; // committed — cannot splice a second answer in
          }
        }

        if (!emitted) {
          await send({ error: providerUserMessage(providerLabelFor(lastProvider), lastError ?? 'no provider produced a reply') });
        }
      }
      if (answeredBy) await send({ meta: answeredBy });
      await send({ done: true });
    } catch (e) {
      // A failure on the user's own key is not recorded: it says nothing
      // about the server keys (server steps record their own results).
      const provider = geminiKey ? 'gemini' : 'openai';
      await send({ error: providerUserMessage(provider, e) });
      await send({ done: true });
    } finally {
      await writer.close().catch(() => {});
    }
  })());

  return new Response(readable, {
    headers: {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      'Connection': 'keep-alive',
    },
  });
});

// POST /api/advisor/feedback — thumbs up/down on one answer.
//
// The rating itself (and which engine answered) is always kept: it tells us
// which models answer well. The question and answer text are kept only when
// the user chose to share rated chats to help train BricksVault's own
// assistant (`share: true`); then the catalog lookups for that question are
// stored too, so a future training example has the facts the answer was
// based on. Rows are deleted with the account (USER_SCOPED_TABLES).
const FEEDBACK_DAILY_LIMIT = 100;

app.post('/feedback', async (c) => {
  const userId = c.get('userId');
  const body = await c.req.json<{
    rating?: unknown; question?: unknown; answer?: unknown; share?: unknown;
    provider?: unknown; model?: unknown; history?: unknown;
  }>().catch(() => null);
  const rating = Number(body?.rating);
  if (rating !== 1 && rating !== -1) return c.json({ error: 'rating must be 1 or -1' }, 400);
  const str = (v: unknown, max: number) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
  const share = body?.share === true;
  const question = str(body?.question, 500);
  const answer = str(body?.answer, 6000);
  if (share && (!question || !answer)) return c.json({ error: 'question and answer are required to share' }, 400);

  const today = await c.env.DB.prepare(
    `SELECT COUNT(*) AS n FROM advisor_feedback WHERE user_id = ? AND created_at >= datetime('now', '-1 day')`,
  ).bind(userId).first<{ n: number }>();
  if ((today?.n ?? 0) >= FEEDBACK_DAILY_LIMIT) return c.json({ error: 'Too many ratings today' }, 429);

  const lookups = share ? await buildAdvisorLookups(c.env, userId, question, sanitizeHistory(body?.history)) : '';
  await c.env.DB.prepare(`
    INSERT INTO advisor_feedback (user_id, rating, provider, model, share_for_training, question, answer, lookups)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).bind(
    userId, rating, str(body?.provider, 40) || null, str(body?.model, 120) || null,
    share ? 1 : 0, share ? question : null, share ? answer : null, share ? (lookups || null) : null,
  ).run();
  logEvent(c.env, rating > 0 ? 'advisor_rated_up' : 'advisor_rated_down', userId);
  return c.json({ ok: true });
});

// DELETE /api/advisor/feedback/shared — the user turned "Share rated chats"
// off: withdraw consent by erasing the text of every chat they shared. The
// ratings themselves stay (they hold no text).
app.delete('/feedback/shared', async (c) => {
  const userId = c.get('userId');
  await c.env.DB.prepare(`
    UPDATE advisor_feedback SET question = NULL, answer = NULL, lookups = NULL, share_for_training = 0
    WHERE user_id = ? AND share_for_training = 1
  `).bind(userId).run();
  return c.json({ ok: true });
});

export { app as advisorRoute };
