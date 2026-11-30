/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { env } from 'cloudflare:test';
import { beforeEach, describe, expect, it } from 'vitest';
import { trainingPhotosRoute } from './routes/training-photos';
import { applyTestTables } from './test-schema';

const db = (env as any).DB as D1Database;
const ctx = { waitUntil: () => {}, passThroughOnException: () => {}, props: {} } as unknown as ExecutionContext;

describe('GET /api/training/photos', () => {
  beforeEach(async () => {
    await applyTestTables(db, ['lego_sets', 'training_images']);
    await db.prepare("INSERT INTO lego_sets (set_num, name, brickset_image_urls) VALUES ('75192-1', 'Falcon', ?), ('10316-1', 'Rivendell', NULL)")
      .bind(JSON.stringify(['https://images.brickset.com/a.jpg', 'http://insecure/b.jpg'])).run();
    await db.prepare(`INSERT INTO training_images (set_num, url, source, license, creator) VALUES
      ('10316-1', 'https://live.staticflickr.com/1.jpg', 'openverse:flickr', 'by 2.0', 'Ann'),
      ('10316-1', 'https://www.lego.com/cdn/x.png', 'lego.com', NULL, NULL)`).run();
  });

  it('lists public photos with attribution, never insecure URLs', async () => {
    const res = await trainingPhotosRoute.request('/photos', {}, env, ctx);
    expect(res.status).toBe(200);
    const body = await res.json() as { total: number; pages: number; photos: { set_num: string; url: string; source: string; creator: string | null }[] };
    expect(body.total).toBe(3);
    expect(body.pages).toBe(1);
    expect(body.photos.map((p) => p.url)).toEqual([
      'https://live.staticflickr.com/1.jpg', 'https://www.lego.com/cdn/x.png', 'https://images.brickset.com/a.jpg',
    ]);
    expect(body.photos[0]).toMatchObject({ set_num: '10316-1', source: 'openverse:flickr', creator: 'Ann' });
  });
});
