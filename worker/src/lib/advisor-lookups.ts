import type { Env } from '../types';
import { enrichSetRecord } from './market-sources';
import { CATALOG_COLS, MARKET_EXT_JOIN, attachCatalogValuationState } from '../routes/sets-sql';
import { similarSets } from './set-embeddings';

// ---------------------------------------------------------------------------
// Advisor lookups: before the assistant answers, look up the catalog facts the
// question is about, so it answers from our own live data instead of guessing
// from what the model memorised in training.
//
// This is deliberately deterministic retrieval, not model-driven tool calls:
// the advisor runs on a cascade of providers (paid Gemini, Groq, Workers AI,
// users' own keys) and several of the free models call tools unreliably. A
// lookup block in the prompt works the same on every one of them.
//
// What it looks up:
//   - sets named by number in the question (or in the last turns, for
//     follow-ups like "and is it retiring?"): price, range, confidence, retail,
//     retirement status, deal flag, 90-day and 1-year value change, and whether
//     the user owns or wishes for it;
//   - otherwise, sets matching the question by meaning (smart catalog search);
//   - the Retiring soon list, current deals and Coming soon sets when the
//     question is about those.
//
// Values come through enrichSetRecord, the same gate the catalog uses, so a
// number the app would not show (e.g. one that only BrickEconomy stood behind,
// or an unreliable estimate) never reaches the assistant either. No provider
// names are written into the block.
// ---------------------------------------------------------------------------

const MAX_SETS = 5;
const MAX_LIST = 8;

export interface AdvisorTurn { role: 'user' | 'ai'; text: string }

export interface LookupIntents {
  retiring: boolean;
  deals: boolean;
  upcoming: boolean;
  /** The question is about the user's own vault, not the wider catalog. */
  personal: boolean;
}

/**
 * Set numbers named in free text: 4-7 digits with an optional "-N" variant
 * (three digits only with a variant, e.g. "375-2").
 * Bare four-digit numbers that read as years (1990-2039) and amounts ("$120",
 * "120%", "120 dollars") are skipped. Bare numbers get the catalog's "-1".
 */
export function extractSetNumbers(text: string): string[] {
  const out: string[] = [];
  const re = /(^|[^\w$€£.,])(\d{3,7})(?:-(\d{1,2}))?(?![\w%.,]?\d)(?!\s*(?:%|\$|€|£|usd|eur|gbp|dollars?|euros?|pieces?|pcs|parts?|years?|days?|months?))/gi;
  for (const m of text.matchAll(re)) {
    const base = m[2];
    const variant = m[3];
    // Three bare digits are more often an amount ("under 200") than a set.
    if (!variant && base.length === 3) continue;
    if (!variant && base.length === 4 && Number(base) >= 1990 && Number(base) <= 2039) continue;
    const id = `${base}-${variant || '1'}`;
    if (!out.includes(id)) out.push(id);
    if (out.length >= MAX_SETS) break;
  }
  return out;
}

export function detectIntents(text: string): LookupIntents {
  const s = text.toLowerCase();
  return {
    retiring: /retir|discontinu|end of life|eol\b|leaving|going away|last chance|вихід|знімают|не випуска|ausl[aä]uf|retrait|retirad|descatalog/.test(s),
    deals: /\bdeals?\b|discount|cheap|bargain|on sale|below (?:market|value)|good price|best price|знижк|акці|angebot|rabatt|promo|soldes|oferta|rebaj|aanbieding|korting/.test(s),
    upcoming: /upcoming|coming soon|new release|pre-?order|next year|releas(?:e|ing) (?:in|this|next)|2027|незабаром|нові набори|neuheit|demnächst|à venir|nouveaut|próximo|novedad|binnenkort/.test(s),
    personal: /\b(portfolio|collection|vault|wishlist|sammlung|collectie)\b|колекці|портфел/.test(s),
  };
}

const usd = (n: unknown): string | null => {
  const v = Number(n);
  return Number.isFinite(v) && v > 0 ? `$${v >= 1000 ? Math.round(v) : v.toFixed(2).replace(/\.00$/, '')}` : null;
};
const pctStr = (v: number): string => `${v >= 0 ? '+' : ''}${v.toFixed(1)}%`;

type Row = Record<string, unknown>;

export async function loadSetRows(env: Env, setNums: string[]): Promise<Row[]> {
  if (!setNums.length) return [];
  const ph = setNums.map(() => '?').join(',');
  const [cards, extra] = await Promise.all([
    env.DB.prepare(`SELECT ${CATALOG_COLS} FROM lego_sets s ${MARKET_EXT_JOIN} WHERE s.set_num IN (${ph})`)
      .bind(...setNums).all<Row>(),
    // Retirement facts the catalog card projection leaves out.
    env.DB.prepare(`SELECT set_num, exit_date, lego_availability, retired_year FROM lego_sets WHERE set_num IN (${ph})`)
      .bind(...setNums).all<Row>(),
  ]);
  const extraBy = new Map((extra.results || []).map((r) => [String(r.set_num), r]));
  const order = new Map(setNums.map((s, i) => [s, i]));
  return (cards.results || [])
    .map((r) => {
      const enriched = enrichSetRecord(attachCatalogValuationState({ ...r, retired: !!r.retired })) as Row;
      return { ...enriched, ...(extraBy.get(String(r.set_num)) || {}) };
    })
    .sort((a, b) => (order.get(String(a.set_num)) ?? 99) - (order.get(String(b.set_num)) ?? 99));
}

const EBAY_METHODS = new Set(['ebay_rss', 'ebay_sold']);

/**
 * True when the set's value rests on eBay data alone: the headline came from
 * eBay sold comps, or every evidence family behind the shown value is eBay.
 * eBay's API licence does not allow feeding its content into generative AI
 * without written consent, so such a number is kept out of the assistant's
 * prompt (the app itself still shows it). A blend where eBay is one of several
 * sources is our own derived figure and stays in.
 */
export function ebayOnlyValue(row: Row): boolean {
  if (EBAY_METHODS.has(String(row.valuation_method || ''))) return true;
  const valuation = row.valuation as { new?: { basis?: unknown } } | undefined;
  const basis = Array.isArray(valuation?.new?.basis) ? valuation!.new!.basis as Row[]
    : Array.isArray(row.market_value_basis) ? row.market_value_basis as Row[] : [];
  return basis.length > 0 && basis.every((b) => String(b?.provider_family || '') === 'ebay_market');
}

/** The value the app shows for a set, or null when it shows none. */
export function shownValue(row: Row): number | null {
  if (row.value_withheld) return null;
  if (ebayOnlyValue(row)) return null;
  for (const k of ['market_value', 'blended_value', 'current_value']) {
    const v = Number(row[k]);
    if (Number.isFinite(v) && v > 0) return v;
  }
  return null;
}

async function valueChanges(env: Env, setNums: string[]): Promise<Map<string, { d90: number | null; d365: number | null }>> {
  const out = new Map<string, { d90: number | null; d365: number | null }>();
  if (!setNums.length) return out;
  const ph = setNums.map(() => '?').join(',');
  // Same history the set page's price chart reads (GET /api/sets/:set/history).
  const { results } = await env.DB.prepare(`
    SELECT set_num,
      (SELECT current_value FROM set_value_history x WHERE x.set_num = h.set_num AND x.current_value > 0
         ORDER BY snapshot_date DESC LIMIT 1) AS now_v,
      (SELECT current_value FROM set_value_history x WHERE x.set_num = h.set_num AND x.current_value > 0
         AND x.snapshot_date <= DATE('now', '-80 days') AND x.snapshot_date >= DATE('now', '-100 days')
         ORDER BY snapshot_date DESC LIMIT 1) AS v90,
      (SELECT current_value FROM set_value_history x WHERE x.set_num = h.set_num AND x.current_value > 0
         AND x.snapshot_date <= DATE('now', '-350 days') AND x.snapshot_date >= DATE('now', '-380 days')
         ORDER BY snapshot_date DESC LIMIT 1) AS v365
    FROM (SELECT DISTINCT set_num FROM set_value_history WHERE set_num IN (${ph})) h
  `).bind(...setNums).all<{ set_num: string; now_v: number | null; v90: number | null; v365: number | null }>();
  for (const r of results || []) {
    const ch = (old: number | null) => (r.now_v && old ? ((r.now_v - old) / old) * 100 : null);
    out.set(r.set_num, { d90: ch(r.v90), d365: ch(r.v365) });
  }
  return out;
}

async function ownership(env: Env, userId: string, setNums: string[]): Promise<{ owned: Set<string>; wished: Set<string> }> {
  const owned = new Set<string>();
  const wished = new Set<string>();
  if (!setNums.length || !userId) return { owned, wished };
  const ph = setNums.map(() => '?').join(',');
  const [o, w] = await Promise.all([
    env.DB.prepare(`SELECT DISTINCT set_num FROM user_collection WHERE user_id = ? AND deleted_at IS NULL AND set_num IN (${ph})`)
      .bind(userId, ...setNums).all<{ set_num: string }>(),
    env.DB.prepare(`SELECT DISTINCT set_num FROM user_wishlist WHERE user_id = ? AND set_num IN (${ph})`)
      .bind(userId, ...setNums).all<{ set_num: string }>(),
  ]);
  for (const r of o.results || []) owned.add(r.set_num);
  for (const r of w.results || []) wished.add(r.set_num);
  return { owned, wished };
}

export function describeSet(
  r: Row,
  change?: { d90: number | null; d365: number | null },
  mine?: { owned: boolean; wished: boolean },
): string {
  const parts: string[] = [`${r.name} (${r.set_num})`];
  const meta = [r.theme, r.year, r.pieces ? `${r.pieces} pieces` : null, Number(r.minifigs) > 0 ? `${r.minifigs} minifigs` : null]
    .filter(Boolean).join(', ');
  if (meta) parts.push(meta);
  const retail = usd(r.retail_price);
  if (retail) parts.push(`LEGO retail ${retail}`);
  const value = shownValue(r);
  if (value != null) {
    const lo = usd(r.market_value_low ?? r.blended_low);
    const hi = usd(r.market_value_high ?? r.blended_high);
    const conf = r.market_value_confidence || r.confidence;
    parts.push(`value now ${usd(value)}${lo && hi ? ` (range ${lo}-${hi})` : ''}${conf ? `, ${conf} confidence` : ''}`);
  } else {
    parts.push('no reliable market value yet (do not invent one)');
  }
  if (value != null && change?.d90 != null) parts.push(`${pctStr(change.d90)} over 90 days`);
  if (value != null && change?.d365 != null) parts.push(`${pctStr(change.d365)} over 1 year`);
  const avail = String(r.lego_availability || '');
  if (avail === 'coming_soon') parts.push('COMING SOON at LEGO');
  else if (avail === 'pre_order') parts.push('PRE-ORDER at LEGO');
  if (r.retired) parts.push(`RETIRED${r.retired_year ? ` (${r.retired_year})` : ''}`);
  else if (r.lego_retiring_soon) parts.push('RETIRING SOON at LEGO');
  else if (Number(r.retirement_risk_score) >= 70) parts.push('high retirement risk');
  if (!r.retired && r.exit_date) parts.push(`expected exit ${String(r.exit_date).slice(0, 10)}`);
  if (r.deal_signal === 'buy') {
    const off = Number(r.deal_discount_pct);
    parts.push(`${r.deal_strong ? 'STRONG DEAL' : 'DEAL'}: available ${Number.isFinite(off) && off ? `${Math.abs(Math.round(off))}% ` : ''}below market`);
  } else if (r.deal_signal === 'premium') parts.push('shops currently ask above market');
  if (mine?.owned) parts.push('user OWNS it');
  else if (mine?.wished) parts.push('on user WISHLIST');
  return `- ${parts.join(' | ')}`;
}

async function retiringList(env: Env): Promise<Row[]> {
  // Same filter as the Retiring soon screen (routes/sets.ts), most urgent first.
  const { results } = await env.DB.prepare(`
    SELECT s.set_num FROM lego_sets s
    WHERE s.retired = 0 AND (s.lego_retiring_soon = 1 OR s.retirement_risk_score >= 70)
      AND NOT (s.exit_date IS NOT NULL AND date(s.exit_date) <= date('now', '-90 days')
        AND COALESCE(s.lego_retiring_soon, 0) = 0 AND COALESCE(s.lego_in_stock, 0) = 0)
      AND COALESCE(s.lego_availability, '') NOT IN ('coming_soon', 'pre_order')
      AND NOT EXISTS (SELECT 1 FROM upcoming_sets up WHERE up.set_num = s.set_num)
      AND COALESCE(s.pieces, 0) >= 50
    ORDER BY s.lego_retiring_soon DESC, (s.exit_date IS NULL), s.exit_date ASC,
      s.retirement_risk_score DESC, COALESCE(NULLIF(s.blended_value, 0), s.current_value) DESC
    LIMIT ?
  `).bind(MAX_LIST).all<{ set_num: string }>();
  return loadSetRows(env, (results || []).map((r) => r.set_num));
}

async function dealList(env: Env): Promise<Row[]> {
  const { results } = await env.DB.prepare(`
    SELECT set_num FROM lego_sets
    WHERE deal_signal = 'buy' AND COALESCE(pieces, 0) >= 50
    ORDER BY deal_strong DESC, ABS(COALESCE(deal_discount_pct, 0)) DESC
    LIMIT ?
  `).bind(MAX_LIST * 2).all<{ set_num: string }>();
  // The gate may withhold a value (and so the deal): keep only shown deals.
  const rows = await loadSetRows(env, (results || []).map((r) => r.set_num));
  return rows.filter((r) => r.deal_signal === 'buy' && shownValue(r) != null).slice(0, MAX_LIST);
}

async function upcomingList(env: Env): Promise<Row[]> {
  const { results } = await env.DB.prepare(`
    SELECT set_num, name, price_usd, availability FROM upcoming_sets
    ORDER BY first_seen_at DESC LIMIT ?
  `).bind(MAX_LIST).all<Row>();
  return results || [];
}

/**
 * The lookup block for one advisor question, or '' when nothing relevant was
 * found. Never throws: a failed lookup just means a shorter prompt.
 */
export async function buildAdvisorLookups(
  env: Env,
  userId: string,
  question: string,
  history: AdvisorTurn[] = [],
): Promise<string> {
  try {
    const intents = detectIntents(question);
    let setNums = extractSetNumbers(question);
    let byMeaning = false;
    if (!setNums.length) {
      // Follow-up ("is it retiring?"): reuse sets named in the last turns.
      const recent = history.slice(-2).map((t) => t.text).join('\n');
      setNums = extractSetNumbers(recent);
    }
    const listAsked = intents.retiring || intents.deals || intents.upcoming;
    if (!setNums.length && !listAsked && !intents.personal && question.trim().split(/\s+/).length >= 2) {
      const hits = await similarSets(env, question, 3);
      setNums = hits.filter((h) => h.score >= 0.6).map((h) => h.setNum);
      byMeaning = setNums.length > 0;
    }

    const [sets, changes, mine, retiring, deals, upcoming] = await Promise.all([
      loadSetRows(env, setNums),
      valueChanges(env, setNums),
      ownership(env, userId, setNums),
      intents.retiring ? retiringList(env) : Promise.resolve([] as Row[]),
      intents.deals ? dealList(env) : Promise.resolve([] as Row[]),
      intents.upcoming ? upcomingList(env) : Promise.resolve([] as Row[]),
    ]);

    const lines: string[] = [];
    if (sets.length) {
      lines.push(byMeaning
        ? 'CATALOG SETS THAT MAY MATCH THE QUESTION (use only if relevant):'
        : 'SETS IN THE QUESTION (live BricksVault catalog data):');
      for (const r of sets) {
        const sn = String(r.set_num);
        lines.push(describeSet(r, changes.get(sn), { owned: mine.owned.has(sn), wished: mine.wished.has(sn) }));
      }
      const missing = byMeaning ? [] : setNums.filter((s) => !sets.some((r) => r.set_num === s));
      if (missing.length) lines.push(`- Not in the BricksVault catalog: ${missing.join(', ')} (say you have no data rather than guessing).`);
      lines.push('');
    } else if (setNums.length && !byMeaning) {
      lines.push(`SETS IN THE QUESTION: ${setNums.join(', ')} not found in the BricksVault catalog. Say you have no data on them rather than guessing.`, '');
    }
    if (retiring.length) {
      lines.push('RETIRING SOON (BricksVault Retiring soon list, most urgent first):');
      for (const r of retiring) lines.push(describeSet(r));
      lines.push('');
    }
    if (deals.length) {
      lines.push('CURRENT DEALS (shop price below market value):');
      for (const r of deals) lines.push(describeSet(r));
      lines.push('');
    }
    if (upcoming.length) {
      lines.push('COMING SOON (newest announced first):');
      for (const r of upcoming) {
        const price = usd(r.price_usd);
        const avail = r.availability ? ` | ${String(r.availability).replace(/_/g, ' ')}` : '';
        lines.push(`- ${r.name} (${r.set_num})${price ? ` | ${price}` : ''}${avail}`);
      }
      lines.push('');
    }
    return lines.join('\n').trim();
  } catch (e) {
    console.warn('[advisor-lookups] failed:', (e as Error)?.message);
    return '';
  }
}

/**
 * Cleans the chat history the app sends: last 6 turns, each capped, only the
 * two known roles. Anything malformed is dropped rather than repaired.
 */
export function sanitizeHistory(raw: unknown): AdvisorTurn[] {
  if (!Array.isArray(raw)) return [];
  const out: AdvisorTurn[] = [];
  for (const t of raw.slice(-6)) {
    if (!t || typeof t !== 'object') continue;
    const role = (t as Record<string, unknown>).role;
    const text = (t as Record<string, unknown>).text ?? (t as Record<string, unknown>).content;
    if ((role !== 'user' && role !== 'ai') || typeof text !== 'string' || !text.trim()) continue;
    out.push({ role, text: text.trim().slice(0, 1500) });
  }
  return out;
}
