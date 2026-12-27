import { Hono } from 'hono';
import { optionalMember } from '../auth';
import type { Env, Variables } from '../types';

// "Price It!" — the daily price game. Five real sets a day, everyone gets the
// same five (deterministic from the UTC date), guess the market value, learn
// how the market actually prices LEGO. Signed-in guesses are recorded to
// price_guesses as an ANALYTICS-ONLY crowd prior (never in the pricing blend;
// same k>=5 ethos as community comps if it ever graduates).

const app = new Hono<{ Bindings: Env; Variables: Variables }>();
app.use('*', optionalMember);

const ROUNDS = 5;
const CORRECT_BAND = 0.2; // within ±20% of market counts as a hit
const GUESS_DAILY_LIMIT = 25;

// Deterministic PRNG (mulberry32) seeded from the day string, so every client
// and every isolate agrees on today's five sets without storing anything.
function mulberry32(seed: number): () => number {
  let a = seed | 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function daySeed(day: string): number {
  let h = 0;
  for (let i = 0; i < day.length; i++) h = (h * 31 + day.charCodeAt(i)) | 0;
  return h;
}

type GameSet = {
  set_num: string; name: string; theme: string | null; year: number | null;
  pieces: number | null; image_url: string | null; retail_price: number | null;
  value: number;
};

// Themes that aren't retail sets a collector would recognise (classroom kits,
// fan-designed BrickLink runs, gear, packs of parts). They made the game feel
// random: an EV3 Core Set worth $500 is trivia, not market sense.
const EXCLUDED_THEMES = [
  'Educational and Dacta', 'Education', 'Dacta', 'Mindstorms', 'BrickLink Designer Program',
  'Other', 'Games', 'Gear', 'Service Packs', 'Bulk Bricks', 'Collectible Minifigures',
  'Promotional', 'Books', 'Key Chains', 'Supplemental', 'Miscellaneous', 'Samsonite',
];

// Value bands (USD), one round from each plus one more from the middle, so a
// day mixes a small set, everyday sets and one big one instead of five $300+
// sets (the old pool was the 400 most valuable sets, so every answer was big).
export const VALUE_BANDS: Array<[number, number]> = [[20, 50], [50, 150], [150, 400], [400, 1500]];
const EXTRA_BAND: [number, number] = [50, 400];

// Pick today's five from the pool. Pure and deterministic: same day + same
// pool = same sets. The pool is ordered by set_num, so a re-valuation during
// the day only changes the pick if a set crosses a band edge. Bands with no
// sets fall back to any unused set, so a small catalog still gets five rounds.
export function pickDailyRounds<T extends { set_num: string; value: number }>(pool: T[], day: string): T[] {
  if (pool.length <= ROUNDS) return [...pool];
  const rand = mulberry32(daySeed(day));
  const used = new Set<string>();
  const picked: T[] = [];
  const pickFrom = (cands: T[]) => {
    const open = cands.filter(s => !used.has(s.set_num));
    if (!open.length) return;
    const s = open[Math.floor(rand() * open.length)];
    used.add(s.set_num);
    picked.push(s);
  };
  const inBand = ([lo, hi]: [number, number]) => pool.filter(s => s.value >= lo && s.value < hi);
  for (const band of VALUE_BANDS) pickFrom(inBand(band));
  pickFrom(inBand(EXTRA_BAND));
  while (picked.length < ROUNDS) pickFrom(pool);
  // Shuffle so the cheap set isn't always first.
  for (let i = picked.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [picked[i], picked[j]] = [picked[j], picked[i]];
  }
  return picked;
}

// Today's pool: market-valued, recognizable retail sets (real image, enough
// pieces that the value isn't trivia, made since 1995, not a classroom or
// fan-designed kit). Stable ordering makes the seeded pick stable.
async function dailyRounds(env: Env, day: string): Promise<GameSet[]> {
  const [minV] = VALUE_BANDS[0];
  const maxV = VALUE_BANDS[VALUE_BANDS.length - 1][1];
  const { results } = await env.DB.prepare(`
    SELECT set_num, name, theme, year, pieces, image_url, retail_price,
           COALESCE(NULLIF(blended_value, 0), current_value) AS value
    FROM lego_sets
    WHERE COALESCE(NULLIF(blended_value, 0), current_value) >= ?
      AND COALESCE(NULLIF(blended_value, 0), current_value) < ?
      AND pieces >= 100 AND image_url IS NOT NULL
      AND COALESCE(year, 0) >= 1995
      AND COALESCE(valuation_method, '') NOT IN ('formula_bulk', 'local', 'ai')
      AND COALESCE(theme, '') NOT IN (${EXCLUDED_THEMES.map(() => '?').join(',')})
    ORDER BY set_num
  `).bind(minV, maxV, ...EXCLUDED_THEMES).all<GameSet>();
  return pickDailyRounds((results || []).map(r => ({ ...r, value: Number(r.value) })), day);
}

const utcDay = () => new Date().toISOString().slice(0, 10);

// Round a slider bound to a friendly 1-2-5 step (…, 100, 200, 500, 1000, …).
function niceUp(v: number): number {
  const mag = 10 ** Math.floor(Math.log10(v));
  for (const m of [1, 2, 5, 10]) if (mag * m >= v) return mag * m;
  return mag * 10;
}
function niceDown(v: number): number {
  const mag = 10 ** Math.floor(Math.log10(v));
  for (const m of [5, 2, 1]) if (mag * m <= v) return mag * m;
  return mag;
}

// Slider bounds (USD) for one round. They must always contain the real value
// with room to spare (a vintage set can be worth 15x retail), but must not
// give it away: the value lands at a random point inside, seeded per day and
// set so the bounds stay stable across reloads.
export function guessBounds(day: string, set: Pick<GameSet, 'set_num' | 'retail_price' | 'value'>): { guess_min: number; guess_max: number } {
  const actual = Number(set.value) || 0;
  const retail = Number(set.retail_price) || 0;
  const rand = mulberry32(daySeed(`${day}:${set.set_num}`));
  let hi = Math.max(retail > 0 ? retail * 6 : 0, 100, actual * (2 + rand() * 2));
  let lo = Math.min(retail > 0 ? retail * 0.25 : 10, actual / (2 + rand() * 2));
  hi = niceUp(hi);
  lo = Math.max(1, niceDown(Math.max(lo, 1)));
  return { guess_min: lo, guess_max: hi };
}

// GET /api/game/daily — today's five sets, values withheld (that's the game).
app.get('/daily', async (c) => {
  const day = utcDay();
  const rounds = await dailyRounds(c.env, day);
  return c.json({
    day,
    rounds: rounds.map(({ value: _value, ...pub }) => ({ ...pub, ...guessBounds(day, { ...pub, value: _value }) })),
  });
});

// POST /api/game/guess — check one guess against today's game. Returns the
// actual value + verdict; signed-in guesses are recorded (rate-limited).
app.post('/guess', async (c) => {
  const userId = c.get('userId') || '';
  const body = await c.req.json<{ set_num?: string; guess?: number }>().catch(() => ({} as Record<string, never>));
  const setNum = String(body.set_num || '');
  const guess = Number(body.guess);
  if (!setNum) return c.json({ error: 'set_num required' }, 400);
  if (!Number.isFinite(guess) || guess <= 0 || guess > 1_000_000) {
    return c.json({ error: 'guess must be a positive number' }, 400);
  }

  const day = utcDay();
  const rounds = await dailyRounds(c.env, day);
  const round = rounds.find(r => r.set_num === setNum);
  if (!round) return c.json({ error: "That set isn't in today's game" }, 404);

  {
    const throttleId = userId || `game-guest:${c.req.header('CF-Connecting-IP') || 'unknown'}`;
    const windowStart = new Date();
    windowStart.setUTCHours(0, 0, 0, 0);
    const rl = await c.env.DB.prepare(`
      INSERT INTO rate_limits (user_id, endpoint, window_start, hit_count)
      VALUES (?, 'game_guess', ?, 1)
      ON CONFLICT (user_id, endpoint, window_start) DO UPDATE SET hit_count = rate_limits.hit_count + 1
      RETURNING hit_count
    `).bind(throttleId, windowStart.toISOString()).first<{ hit_count: number }>();
    if (!rl || rl.hit_count > GUESS_DAILY_LIMIT) {
      return c.json({ error: `Daily guess limit (${GUESS_DAILY_LIMIT}) reached. Come back tomorrow!` }, 429);
    }
  }

  const actual = Number(round.value);
  const pctOff = Math.abs(guess - actual) / actual;
  const correct = pctOff <= CORRECT_BAND;

  {
    if (userId) {
      await c.env.DB.prepare(`
        INSERT INTO price_guesses (user_id, day, set_num, guessed_value, actual_value)
        VALUES (?,?,?,?,?)
      `).bind(userId, day, setNum, Math.round(guess * 100) / 100, actual).run().catch(() => {});
    }
  }

  return c.json({
    set_num: setNum,
    actual,
    guess,
    pct_off: Math.round(pctOff * 100),
    correct,
  });
});

export { app as gameRoute };
