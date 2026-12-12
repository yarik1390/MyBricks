import { test, expect } from './fixtures.mjs';

// Add area of the 2026 redesign: Discover tiles add in place (snackbar with
// Undo, never a new screen), the filter sheet previews its result count, and
// the scanner keeps a running session — "Done · N" — whose summary sheet can
// undo each add. The collection stub owns 75192-1 (id 1), so scanning it again
// must bump the quantity instead of creating a duplicate row.

const OTHER = {
  set_num: '10497-1', name: 'Galaxy Explorer', year: 2022, pieces: 1254, theme: 'Icons',
  image_url: null, retail_price: 99.99, current_value: 120, retired: 0,
};

async function trackCalls(page) {
  const calls = [];
  page.on('request', (req) => {
    const url = new URL(req.url());
    if (url.pathname.startsWith('/api/collection')) {
      calls.push({ method: req.method(), path: url.pathname, body: req.postData() ? JSON.parse(req.postData()) : null });
    }
  });
  return calls;
}

test('Discover tile adds in place and Undo removes it', async ({ page }) => {
  await page.route('**/api/sets/search*', (route) => route.fulfill({
    status: 200, contentType: 'application/json',
    body: JSON.stringify({ sets: [OTHER], total: 1, hasMore: false }),
  }));
  await page.route('**/api/collection/77', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: '{"ok":true}' }));
  await page.route('**/api/collection', (route) => (route.request().method() === 'POST'
    ? route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ item: { id: 77, set_num: OTHER.set_num } }) })
    : route.fallback()));
  const calls = await trackCalls(page);
  await page.goto('/#/add?q=galaxy', { waitUntil: 'domcontentloaded' });

  const add = page.locator('[data-add-set="10497-1"]');
  await expect(add).toBeVisible();
  await add.click();
  await expect(page.locator('#toast')).toContainText('Galaxy Explorer');
  // Stays on Discover; the tile now reads as owned.
  expect(await page.evaluate(() => location.hash)).toContain('#/add');
  await expect(page.locator('.bv-tile[data-set="10497-1"]')).toHaveClass(/is-owned/);
  const post = calls.find((c) => c.method === 'POST' && c.path === '/api/collection');
  expect(post?.body).toEqual({ set_num: '10497-1', quantity: 1 });

  await page.locator('#toast').getByRole('button', { name: 'Undo' }).click();
  await expect.poll(() => calls.some((c) => c.method === 'DELETE' && c.path === '/api/collection/77')).toBe(true);
  await expect(page.locator('[data-add-set="10497-1"]')).toBeVisible();
});

for (const width of [320, 390, 1024]) {
  test(`Discover cards stay unobscured and inline scanning works at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    const sets = Array.from({ length: 12 }, (_, i) => ({ ...OTHER, set_num: `${10497 + i}-1`, name: `Test set ${i}` }));
    await page.route('**/api/sets/search*', route => route.fulfill({
      contentType: 'application/json', body: JSON.stringify({ sets, total: sets.length, hasMore: false }),
    }));
    await page.goto('/#/add');
    await expect(page.locator('#catalogGrid .bv-tile')).toHaveCount(12);
    await expect(page.locator('#bvFab')).toBeHidden();
    await expect(page.locator('#advisorFab')).toBeHidden();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    const scan = page.locator('#catalogScanBtn');
    await expect(scan).toBeVisible();
    await scan.click();
    await expect(page.locator('#scanOverlay')).toHaveClass(/open/);
    await page.locator('#scanCloseBtn').click();
    // Align a right-hand tile's footer where the old FAB used to cover it.
    const add = page.locator('#catalogGrid .bv-tile__act').nth(1);
    await add.evaluate(el => window.scrollBy(0, el.getBoundingClientRect().top - (innerHeight - 140)));
    await expect(add).toBeInViewport();
    expect(await add.evaluate(el => {
      const r = el.getBoundingClientRect();
      return el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
    })).toBe(true);
    await add.click();
    await expect(page.locator('#toast')).toContainText('Test set 1');
  });
}

test('BrickLink import explains which prices are excluded before upload', async ({ page }) => {
  await page.goto('/#/me/data');
  await expect(page.locator('#root')).toContainText('Imported prices stay out of anonymous community medians');
  await expect(page.locator('#root')).toContainText('at least five collectors');
});

test('filter sheet previews the result count before applying', async ({ page }) => {
  await page.route('**/api/sets/search*', (route) => {
    const url = new URL(route.request().url());
    const retired = url.searchParams.get('retired') === '1';
    return route.fulfill({
      status: 200, contentType: 'application/json',
      body: JSON.stringify({ sets: [OTHER], total: retired ? 12 : 340, hasMore: false }),
    });
  });
  // Phone width: wide desktop shows the filters as a side panel, not a sheet.
  await page.setViewportSize({ width: 393, height: 852 });
  await page.goto('/#/add', { waitUntil: 'domcontentloaded' });
  await page.getByRole('button', { name: /^Filters/ }).click();
  const apply = page.locator('#filterApply');
  await expect(apply).toBeVisible();
  await expect(apply).toContainText(/Show [\d,]+ sets/);
});

test('scanner session: add, add again, then Done lists both with working Undo', async ({ page }) => {
  await page.route('**/api/collection/*', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: '{"ok":true}' }));
  await page.route('**/api/collection', (route) => (route.request().method() === 'POST'
    ? route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ item: { id: 91, set_num: OTHER.set_num } }) })
    : route.fallback()));
  // The set page API reports the holding the scanner bumps instead of duplicating.
  await page.route('**/api/sets/75192-1', (route) => route.fulfill({
    status: 200, contentType: 'application/json',
    body: JSON.stringify({ set: { set_num: '75192-1', name: 'Millennium Falcon' }, entry: { id: 1, set_num: '75192-1', quantity: 1, purchase_price: 700 } }),
  }));
  const calls = await trackCalls(page);
  await page.goto('/#/add', { waitUntil: 'domcontentloaded' });
  await page.evaluate(async () => {
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: { getUserMedia: async () => ({ getTracks: () => [{ stop() {} }], getVideoTracks: () => [] }) },
    });
    const scanner = await import('/js/components/scanner.js');
    scanner.openScan('barcode', { deferStart: true });
  });
  await expect(page.locator('#scanCloseBtn')).toHaveText(/Close/);

  const showSet = (set) => page.evaluate(async (s) => {
    const scanner = await import('/js/components/scanner.js');
    scanner.showScanResult({ identified: true, set: s });
  }, set);

  // 1) A set you don't own: no price chosen → no purchase_price is sent.
  await showSet(OTHER);
  await expect(page.locator('#scanResult')).toContainText('Galaxy Explorer');
  await page.locator('#scanAdd').click();
  await expect(page.locator('#scanCloseBtn')).toHaveText(/Done · 1/);
  const post = calls.find((c) => c.method === 'POST' && c.path === '/api/collection');
  expect(post?.body).toEqual({ set_num: '10497-1', quantity: 1, condition: 'sealed' }); // "New" in the scanner is a sealed box

  // 2) A set you already own → one more copy on the same row.
  await expect(page.locator('#scanAdd')).toHaveCount(0);
  await showSet({ set_num: '75192-1', name: 'Millennium Falcon', theme: 'Star Wars', year: 2017, current_value: 850 });
  await expect(page.locator('#scanOwned')).toContainText('You own 1');
  await page.locator('#scanAdd').click();
  await expect(page.locator('#scanCloseBtn')).toHaveText(/Done · 2/);
  const patch = calls.find((c) => c.method === 'PATCH' && c.path === '/api/collection/1');
  expect(patch?.body).toEqual({ quantity: 2 });

  // 3) Done → summary sheet with an Undo per add.
  await page.locator('#scanCloseBtn').click();
  const sheet = page.locator('#sheet');
  await expect(sheet).toContainText('Galaxy Explorer');
  await expect(sheet).toContainText('Millennium Falcon');
  const undos = sheet.locator('[data-undo]');
  await expect(undos).toHaveCount(2);
  await undos.nth(1).click();
  await expect.poll(() => calls.filter((c) => c.method === 'PATCH' && c.path === '/api/collection/1').at(-1)?.body).toEqual({ quantity: 1 });
  await sheet.locator('[data-undo="0"]').click();
  await expect.poll(() => calls.some((c) => c.method === 'DELETE' && c.path === '/api/collection/91')).toBe(true);
  await expect(sheet.locator('[data-undo]')).toHaveCount(0);
});

test('filter sheet keeps unapplied choices when a theme comes from More themes', async ({ page }) => {
  const queries = [];
  await page.route('**/api/themes', (route) => route.fulfill({
    status: 200, contentType: 'application/json',
    body: JSON.stringify({ themes: ['Star Wars', 'Icons', 'Technic', 'Ideas', 'City', 'Harry Potter'], theme_groups: [], categories: [] }),
  }));
  await page.route('**/api/sets/search*', (route) => {
    queries.push(new URL(route.request().url()).searchParams);
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ sets: [OTHER], total: 3, hasMore: false }) });
  });
  // Phone width: wide desktop shows the filters as a side panel, not a sheet.
  await page.setViewportSize({ width: 393, height: 852 });
  await page.goto('/#/add', { waitUntil: 'domcontentloaded' });
  await page.getByRole('button', { name: /^Filters/ }).click();
  const sheet = page.locator('#filterSheet');
  await sheet.locator('[data-facet="retired"] [data-fval="retired"]').click();
  await sheet.locator('#f_min_value').fill('100');
  await page.locator('#filterMoreThemes').click();
  await page.locator('[data-pick-theme="Harry Potter"]').click();
  // Back on the filter sheet: the earlier choices survive and the theme is picked.
  await expect(sheet.locator('[data-facet="retired"] [data-fval="retired"]')).toHaveAttribute('aria-pressed', 'true');
  await expect(sheet.locator('#f_min_value')).toHaveValue('100');
  await expect(sheet.locator('[data-facet="theme"] [data-fval="Harry Potter"]')).toHaveAttribute('aria-pressed', 'true');
  await page.locator('#filterApply').click();
  await expect.poll(() => {
    const q = queries.at(-1);
    return q && q.get('limit') !== '1' ? `${q.get('theme')}|${q.get('retired')}|${q.get('min_value')}` : null;
  }).toBe('Harry Potter|1|100');
});

test('scanner session: undoing one of two scans of the same set takes back only that copy', async ({ page }) => {
  let quantity = 1;
  await page.route('**/api/collection/*', (route) => {
    const body = route.request().postData() ? JSON.parse(route.request().postData()) : {};
    if (route.request().method() === 'PATCH' && body.quantity != null) quantity = body.quantity;
    return route.fulfill({ status: 200, contentType: 'application/json', body: '{"ok":true}' });
  });
  await page.route('**/api/sets/75192-1', (route) => route.fulfill({
    status: 200, contentType: 'application/json',
    body: JSON.stringify({ set: { set_num: '75192-1', name: 'Millennium Falcon' }, entry: { id: 1, set_num: '75192-1', quantity, purchase_price: 700 } }),
  }));
  const calls = await trackCalls(page);
  await page.goto('/#/add', { waitUntil: 'domcontentloaded' });
  await page.evaluate(async () => {
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: { getUserMedia: async () => ({ getTracks: () => [{ stop() {} }], getVideoTracks: () => [] }) },
    });
    const scanner = await import('/js/components/scanner.js');
    scanner.openScan('barcode', { deferStart: true });
  });
  const falcon = { set_num: '75192-1', name: 'Millennium Falcon', theme: 'Star Wars', year: 2017, current_value: 850 };
  for (const n of [1, 2]) {
    await page.evaluate(async (s) => {
      const scanner = await import('/js/components/scanner.js');
      scanner.showScanResult({ identified: true, set: s });
    }, falcon);
    await page.locator('#scanAdd').click();
    await expect(page.locator('#scanCloseBtn')).toHaveText(new RegExp(`Done · ${n}`));
    await expect(page.locator('#scanAdd')).toHaveCount(0);
  }
  const quantities = () => calls.filter((c) => c.method === 'PATCH' && c.path === '/api/collection/1').map((c) => c.body.quantity);
  expect(quantities()).toEqual([2, 3]);

  // Undo the FIRST scan: one copy comes off (3 → 2), not both.
  await page.locator('#scanCloseBtn').click();
  const sheet = page.locator('#sheet');
  await sheet.locator('[data-undo="0"]').click();
  await expect.poll(() => quantities().at(-1)).toBe(2);
  await sheet.locator('[data-undo="1"]').click();
  await expect.poll(() => quantities().at(-1)).toBe(1);
  expect(calls.some((c) => c.method === 'DELETE')).toBe(false);
});

test('unknown barcode offers photo, typing the number and teaching the code', async ({ page }) => {
  await page.route('**/api/scan/identify', (route) => route.fulfill({
    status: 200, contentType: 'application/json',
    body: JSON.stringify({ identified: false, reasoning: 'Barcode not in catalog. Try a photo scan instead.' }),
  }));
  await page.goto('/#/add', { waitUntil: 'domcontentloaded' });
  await page.evaluate(async () => {
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: { getUserMedia: async () => ({ getTracks: () => [{ stop() {} }], getVideoTracks: () => [] }) },
    });
    const scanner = await import('/js/components/scanner.js');
    await scanner.lookupScanInput('5702017421384');
  });
  const card = page.locator('#scanResult');
  await expect(card).toContainText('5 702017 42138 4');
  await expect(card.locator('#scanTryPhoto')).toBeVisible();
  await expect(card.locator('#scanTypeSet')).toBeVisible();
  await expect(card.locator('#scanTeach')).toBeVisible();
  // Frame and hint step aside while a result is up.
  await expect(page.locator('.bv-scan')).toHaveClass(/has-result/);
});

test('Retiring soon switches between yours, wishlist and all', async ({ page }) => {
  await page.route('**/api/sets/search*', (route) => route.fulfill({
    status: 200, contentType: 'application/json',
    body: JSON.stringify({ sets: [{ ...OTHER, lego_retiring_soon: 1 }], total: 1, hasMore: false }),
  }));
  await page.goto('/#/retiring', { waitUntil: 'domcontentloaded' });
  const tabs = page.locator('#retiringTabs');
  await expect(tabs.getByRole('tab')).toHaveCount(3);
  await tabs.getByRole('tab', { name: 'All' }).click();
  await expect(tabs.getByRole('tab', { name: 'All' })).toHaveAttribute('aria-selected', 'true');
  await expect(page.locator('#retiringPanel')).toContainText('Galaxy Explorer');
});

test('Discover keeps Retiring soon and Coming soon as two shortcuts, not sections', async ({ page }) => {
  await page.route('**/api/upcoming', (route) => route.fulfill({ json: { upcoming: [
    { set_num: '10355-1', name: 'Barad-dûr Tower', price_usd: 459.99 },
    { set_num: '75419-1', name: 'Death Star', price_usd: 999.99 },
    { set_num: '21065-1', name: 'Sagrada Família', price_usd: 799.99 },
  ] } }));
  await page.route('**/api/sets/search*', (route) => {
    const retiring = new URL(route.request().url()).searchParams.get('retiring');
    return route.fulfill({ json: retiring ? { sets: [{ ...OTHER, lego_retiring_soon: 1 }], total: 12, hasMore: true } : { sets: [OTHER], total: 1, hasMore: false } });
  });
  await page.goto('/#/add', { waitUntil: 'domcontentloaded' });
  const shortcuts = page.locator('.bv-discover__shortcuts');
  await expect(shortcuts.locator('#retiringShortcut')).toContainText('Retiring soon');
  await expect(shortcuts.locator('#retiringShortcut')).toContainText('12 sets');
  await expect(shortcuts.locator('#upcomingShortcut')).toContainText('3 sets');
  // No rows from either list on Discover itself.
  await expect(page.locator('#discoverPage [data-cs-open], #discoverPage #retiringTitle')).toHaveCount(0);
  await shortcuts.locator('#upcomingShortcut').click();
  await expect(page).toHaveURL(/#\/upcoming$/);
  await expect(page.locator('#comingSoonList [data-cs-open]')).toHaveCount(3);
  await page.goBack();
  await page.locator('#retiringShortcut').click();
  await expect(page).toHaveURL(/#\/retiring$/);
});

test('Retiring soon counts every retiring set and hands the rest to the catalog', async ({ page }) => {
  const queries = [];
  await page.route('**/api/sets/search*', (route) => {
    const url = new URL(route.request().url());
    queries.push(url.searchParams.toString());
    return url.searchParams.get('retiring')
      ? route.fulfill({ json: { sets: [{ ...OTHER, lego_retiring_soon: 1 }], total: 1234, hasMore: true } })
      : route.fulfill({ json: { sets: [OTHER], total: 28497, hasMore: false } });
  });
  // Warm the unfiltered catalog first: the handoff must not reuse its results.
  await page.goto('/#/add', { waitUntil: 'domcontentloaded' });
  await expect(page.locator('#catalogCount')).toContainText('28,497');
  await page.goto('/#/retiring', { waitUntil: 'domcontentloaded' });
  await page.locator('#retiringTab-all').click();
  await expect(page.locator('#retiringPanel h2')).toHaveText('1,234 sets retiring'); // was the 60-row page size
  await page.locator('#retiringCatalog').click();
  await expect(page).toHaveURL(/#\/add\?retired=retiring&sort=value_desc$/);
  await expect(page.locator('#catalogCount')).toContainText('1,234');
  expect(queries.at(-1)).toContain('retiring=1');
});

test('the bell on Coming soon wishlists the set and turns off again', async ({ page }) => {
  const calls = [];
  await page.route('**/api/upcoming', (route) => route.fulfill({ json: { upcoming: [{ set_num: '10355-1', name: 'Barad-dûr Tower', price_usd: 459.99 }] } }));
  await page.route('**/api/wishlist**', (route) => {
    const m = route.request().method();
    if (m === 'GET') return route.fulfill({ json: { wishlist: [], unread_alerts: [] } });
    calls.push(`${m} ${new URL(route.request().url()).pathname}`);
    return route.fulfill({ json: { ok: true } });
  });
  await page.goto('/#/upcoming', { waitUntil: 'domcontentloaded' });
  const bell = page.locator('[data-cs-wish="10355-1"]');
  await expect(bell).toHaveAttribute('aria-pressed', 'false');
  await expect(bell).toHaveAccessibleName('Notify me');
  await bell.click();
  await expect(bell).toHaveAttribute('aria-pressed', 'true');
  await expect(bell).toHaveAccessibleName('Notifying');
  await bell.click();
  await expect(bell).toHaveAttribute('aria-pressed', 'false');
  expect(calls).toEqual(['POST /api/wishlist', 'DELETE /api/wishlist/by-set/10355-1']);
  await expect(page).toHaveURL(/#\/upcoming$/); // the bell never opens the set
});

test('Coming soon offers Retry when the feed fails, instead of "nothing announced"', async ({ page }) => {
  let fail = true;
  await page.route('**/api/upcoming', (route) => (fail
    ? route.fulfill({ status: 503, json: { error: 'unavailable' } })
    : route.fulfill({ json: { upcoming: [{ set_num: '10355-1', name: 'Barad-dûr Tower', price_usd: 459.99 }] } })));
  await page.goto('/#/upcoming', { waitUntil: 'domcontentloaded' });
  await expect(page.locator('#upcomingRetry')).toBeVisible();
  await expect(page.locator('#upcomingPage')).not.toContainText('No upcoming sets');
  fail = false;
  await page.locator('#upcomingRetry').click();
  await expect(page.locator('#comingSoonList [data-cs-open]')).toHaveCount(1);
});

test('the last Coming soon and Retiring soon rows stay clear of the tab bar', async ({ page }) => {
  await page.setViewportSize({ width: 412, height: 600 });
  const many = Array.from({ length: 12 }, (_, i) => ({ ...OTHER, set_num: `${10000 + i}-1`, name: `Set ${i}`, lego_retiring_soon: 1, price_usd: 99 }));
  await page.route('**/api/upcoming', (route) => route.fulfill({ json: { upcoming: many } }));
  await page.route('**/api/sets/search*', (route) => route.fulfill({ json: { sets: many, total: many.length, hasMore: false } }));
  for (const [hash, rows] of [['/upcoming', '#comingSoonList .bv-setrow'], ['/retiring', '#retiringPanel .bv-setrow']]) {
    await page.goto(`/#${hash}`, { waitUntil: 'domcontentloaded' });
    if (hash === '/retiring') await page.locator('#retiringTab-all').click();
    await expect(page.locator(rows)).toHaveCount(12);
    await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
    const last = await page.locator(rows).last().boundingBox();
    const nav = await page.locator('#nav').boundingBox();
    expect(last.y + last.height).toBeLessThanOrEqual(nav.y);
  }
});

test('scanner uses the selected quote once and clears stale deals when used evidence is missing', async ({ page }) => {
  await page.goto('/#/add', { waitUntil: 'domcontentloaded' });
  await page.evaluate(async () => {
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: { getUserMedia: async () => ({ getTracks: () => [], getVideoTracks: () => [] }) },
    });
    const scanner = await import('/js/components/scanner.js');
    scanner.openScan('barcode', { deferStart: true });
  });
  const show = used => page.evaluate(async ({ base, used }) => {
    const scanner = await import('/js/components/scanner.js');
    scanner.showScanResult({ identified: true, set: { ...base, market_value: 150, ebay_new_value: 40,
      valuation: { read_enabled: true, new: { fair_value: 150 }, used: { fair_value: used } } } });
  }, { base: OTHER, used });
  for (const used of [75, null]) {
    await show(used);
    await page.locator('#scanMarketChip').click();
    await page.locator('.bv-scanres__more summary').click();
    await page.locator('#dealPriceInput').fill('100');
    await expect(page.locator('#dealBadge')).toHaveClass(/great/);
    await page.locator('#scanCond [data-value="used_good"]').click();
    await expect(page.locator('#scanMarketChip')).toHaveAttribute('aria-pressed', 'false');
    if (used) {
      await expect(page.locator('#dealBadge')).toHaveClass(/over/);
      await expect(page.locator('#scanDetails [data-countup]')).toHaveText('$75');
      await expect(page.locator('#scanFlipCalcContainer')).toContainText('$75.00');
      await expect(page.locator('#scanMarketChip')).toHaveAttribute('data-price', '75');
    } else {
      await expect(page.locator('#scanMarketChip')).toBeHidden();
      await expect(page.locator('#dealBadge')).toBeEmpty();
      await expect(page.locator('#scanFlipCalcContainer')).toBeEmpty();
      await expect(page.locator('#storeVerdictSlot')).toBeEmpty();
    }
    await page.locator('#scanCond [data-value="sealed"]').click();
    await expect(page.locator('#dealBadge')).toHaveClass(/great/);
    await expect(page.locator('#scanMarketChip')).toHaveAttribute('data-price', '150');
  }
});
