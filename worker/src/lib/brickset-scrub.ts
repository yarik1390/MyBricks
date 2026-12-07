import type { Env } from '../types';

// Brickset details an LLM extraction invented (Firecrawl "json" lane, removed
// 2026-12-07). On pages with nothing real to read (unreleased sets, gear,
// books) it made up ratings, review counts, launch/exit dates, descriptions and
// a "Brickset set ID" equal to the set number: 67012 The Joker Wall Art (2027)
// showed "4.5 stars, 105 reviews, launched Oct 2022". Later real reads only
// fill the fields they find, so the invented ones stayed. Idempotent; runs in
// db-hygiene so a stray value can't come back.

const SET_ID_FROM_NUM = `CAST(substr(set_num, 1, instr(set_num, '-') - 1) AS INTEGER)`;

// Fabrication signature 1: the "set ID" only an LLM produces (the set number
// itself, or 123456). Every Brickset field on such a row came from that read.
const LLM_ROW = `(brickset_set_id = ${SET_ID_FROM_NUM} OR brickset_set_id = 123456)`;

// Fabrication signature 2: a set whose catalog year is still ahead with
// reviews, a rating, a launch over a year before that year, or an exit date
// already past. None of those can be true of an unreleased set.
const UNRELEASED_IMPOSSIBLE = `(year > CAST(strftime('%Y', 'now') AS INTEGER) AND (
  COALESCE(brickset_review_count, 0) > 0 OR COALESCE(brickset_rating, 0) > 0
  OR CAST(substr(launch_date, 1, 4) AS INTEGER) < year - 1
  OR substr(exit_date, 1, 10) <= date('now')))`;

export async function scrubInventedBrickset(env: Env): Promise<{ llmRows: number; unreleased: number }> {
  const out = { llmRows: 0, unreleased: 0 };
  try {
    const r = await env.DB.prepare(`
      UPDATE lego_sets SET brickset_set_id = NULL, brickset_rating = NULL, brickset_review_count = NULL,
        launch_date = NULL, exit_date = NULL, brickset_description = NULL, brickset_dimensions = NULL,
        brickset_enriched_at = NULL
      WHERE ${LLM_ROW}`).run();
    out.llmRows = (r.meta?.changes as number | undefined) ?? 0;
  } catch (e) {
    console.warn('[brickset-scrub] LLM rows failed:', (e as Error).message);
  }
  try {
    // The description from that same read is just as made up; the set is read
    // again (brickset_enriched_at NULL) so a real page or the API refills it.
    const r = await env.DB.prepare(`
      UPDATE lego_sets SET brickset_rating = NULL, brickset_review_count = NULL,
        launch_date = CASE WHEN CAST(substr(launch_date, 1, 4) AS INTEGER) < year - 1 THEN NULL ELSE launch_date END,
        exit_date = CASE WHEN substr(exit_date, 1, 10) <= date('now') THEN NULL ELSE exit_date END,
        brickset_description = NULL, brickset_enriched_at = NULL
      WHERE ${UNRELEASED_IMPOSSIBLE}`).run();
    out.unreleased = (r.meta?.changes as number | undefined) ?? 0;
  } catch (e) {
    console.warn('[brickset-scrub] unreleased rows failed:', (e as Error).message);
  }
  return out;
}
