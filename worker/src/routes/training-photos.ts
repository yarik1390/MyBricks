import { Hono } from 'hono';
import type { Env, Variables } from '../types';
import { edgeCached } from '../lib/edge-cache';

// Public list of the real set photos collected for the scan model, read by the
// SigLIP fine-tune notebook (scripts/siglip-finetune). Only photos that are
// already public on the web: Creative Commons photos from Openverse (with
// licence and creator for attribution), LEGO.com gallery photos and Brickset
// extra photos. Users' opt-in scan photos stay private in R2 and are never
// listed here. No user data, no auth, cached at the edge for a day.
export const TRAINING_PAGE_SIZE = 5_000;
const DAY = 86_400;

export const trainingPhotosRoute = new Hono<{ Bindings: Env; Variables: Variables }>();

const PHOTOS = `
  SELECT set_num, url, source, license, creator FROM training_images WHERE url LIKE 'https://%'
  UNION ALL
  SELECT s.set_num, j.value AS url, 'brickset' AS source, NULL AS license, NULL AS creator
    FROM lego_sets s, json_each(s.brickset_image_urls) j
   WHERE s.brickset_image_urls LIKE '[%' AND j.type = 'text' AND j.value LIKE 'https://%'`;

trainingPhotosRoute.get('/photos', (c) => edgeCached(c, DAY, async () => {
  const page = Math.max(1, Math.min(200, parseInt(c.req.query('page') || '1', 10) || 1));
  const [countRow, rows] = await Promise.all([
    c.env.DB.prepare(`SELECT COUNT(*) AS n FROM (${PHOTOS})`).first<{ n: number }>(),
    c.env.DB.prepare(`SELECT * FROM (${PHOTOS}) ORDER BY set_num, url LIMIT ?1 OFFSET ?2`)
      .bind(TRAINING_PAGE_SIZE, (page - 1) * TRAINING_PAGE_SIZE)
      .all<{ set_num: string; url: string; source: string; license: string | null; creator: string | null }>(),
  ]);
  const total = Number(countRow?.n) || 0;
  const res = c.json({ page, pages: Math.max(1, Math.ceil(total / TRAINING_PAGE_SIZE)), total, photos: rows.results ?? [] });
  res.headers.set('Cache-Control', `public, max-age=3600, s-maxage=${DAY}`);
  return res;
}));
