import { test, expect, SET } from './fixtures.mjs';

// Removing a set asks "Did you sell it?" first, so a sale price reaches the
// anonymized community sold prices instead of being thrown away.
test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem('bv_onboarded_v1', '1');
    localStorage.setItem('bv_setup_v1', '1');
  });
  await page.route('**/api/sets/75192-1*', (route) => route.fulfill({
    contentType: 'application/json',
    body: JSON.stringify({ set: SET, entry: { id: 1, set_num: SET.set_num, quantity: 1, purchase_price: 700, condition: 'new' } }),
  }));
});

test('remove offers to record the sale first', async ({ page }) => {
  await page.goto('/#/set/75192-1/edit', { waitUntil: 'domcontentloaded' });
  await page.locator('#qeRemove').click();
  await expect(page.locator('#sheet')).toContainText('Did you sell it?');
  await page.locator('#rmSold').click();
  await expect(page.locator('#saleForm')).toBeVisible();
  await expect(page.locator('#exitSoldPrice')).toBeVisible();
});

test('"just remove" still removes, and cancel keeps the set', async ({ page }) => {
  const deletes = [];
  page.on('request', (req) => { if (req.method() === 'DELETE' && req.url().includes('/api/collection/')) deletes.push(req.url()); });
  await page.goto('/#/set/75192-1/edit', { waitUntil: 'domcontentloaded' });
  await page.locator('#qeRemove').click();
  await page.locator('#rmCancel').click();
  expect(deletes).toHaveLength(0);
  await page.goto('/#/set/75192-1/edit', { waitUntil: 'domcontentloaded' });
  await page.locator('#qeRemove').click();
  await page.locator('#rmJust').click();
  await expect.poll(() => deletes.length).toBe(1);
});

test('sale country is optional and never inferred from currency or account market', async ({ page }) => {
  await page.route('**/api/collection/sell', route => route.fulfill({ json: { ok: true } }));
  await page.goto('/#/set/75192-1/edit', { waitUntil: 'domcontentloaded' });
  await page.locator('#qeRemove').click();
  await page.locator('#rmSold').click();
  await expect(page.locator('#saleMarket')).toHaveValue('');
  await page.locator('#saleMarket').selectOption('DE');
  await page.locator('#exitSoldPrice').fill('795');
  const sent = page.waitForRequest(req => req.url().endsWith('/api/collection/sell'));
  await page.locator('#exitConfirmSold').click();
  expect((await sent).postDataJSON()).toMatchObject({ sale_market: 'DE', sold_price: 795, set_num: SET.set_num });
});

for (const ready of [true, false]) {
  test('regional evidence for opened sets ' + (ready ? 'shows a separate median' : 'withholds sparse results'), async ({ page }) => {
    await page.route('**/api/sales/regional/**', route => {
      const query = new URL(route.request().url()).searchParams;
      return route.fulfill({ json: { market: query.get('market'), condition: query.get('condition'),
        window_days: 365, comparison: ready ? { sales: 11, median_usd: 615 } : null } });
    });
    await page.goto('/#/set/75192-1', { waitUntil: 'domcontentloaded' });
    await page.locator('[data-set-sheet="why"]').first().click();
    const evidence = page.locator('#regionalSales');
    await expect(evidence).toContainText('France');
    await expect(evidence).toContainText(/opened/i);
    await expect(evidence).toContainText(ready ? /615.*11 reported sales/ : /Too few reported sales/);
    await expect(page.locator('.bv-why__value')).not.toContainText('615');
  });
}

test('guest sales retain the selected country locally and reject invalid dates before removing a set', async ({ page }) => {
  const sent = [];
  page.on('request', req => { if (req.url().includes('/api/collection/sell')) sent.push(req.url()); });
  await page.addInitScript(() => {
    localStorage.removeItem('bv_session');
    localStorage.setItem('bv_guest_collection', JSON.stringify([
      { id: 'guest:75192-1', set_num: '75192-1', quantity: 1, condition: 'sealed', purchase_price: 700 },
    ]));
  });
  await page.goto('/#/', { waitUntil: 'domcontentloaded' });
  await expect(page.locator('#setList .bv-setrow')).toHaveCount(1);
  const result = await page.evaluate(async () => {
    const { api } = await import('/js/api.js');
    const sell = fields => api('/api/collection/sell', { method: 'POST', body: { set_num: '75192-1', sold_price: 795, ...fields } });
    const errors = [];
    for (const fields of [{ sold_at: '2025-02-29' }, { sold_at: '2999-01-01' }, { sale_market: 'EUR' }]) {
      try { await sell(fields); } catch (e) { errors.push(e.message); }
    }
    await sell({ sale_market: 'NL', sold_at: '2024-02-29' });
    return { errors, sales: JSON.parse(localStorage.getItem('bv_guest_sales')), vault: JSON.parse(localStorage.getItem('bv_guest_collection')) };
  });
  expect(result.errors).toHaveLength(3);
  expect(result.vault).toEqual([]);
  expect(result.sales).toMatchObject([{ sale_market: 'NL', sold_at: '2024-02-29', sold_price: 795 }]);
  expect(sent).toEqual([]);
});

test('private receipt stays local until consent and sends only the redacted preview', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 800 });
  const sale = { sale_id: 7, set_num: '10300-1', quantity: 1, condition: 'sealed', sold_at: '2026-11-20', sale_market: 'FR' };
  const writes = [];
  let active = false;
  await page.route('**/api/sales*', route => route.fulfill({ json: { year: 2026, pro: false, summary: { sales: 1 } } }));
  await page.route('**/api/sale-receipts**', route => {
    const req = route.request();
    if (req.method() === 'GET') return route.fulfill({ json: { sales: [active ?
      { ...sale, id: 'proof1', status: 'pending', expires_at: '2027-01-11' } : sale] } });
    active = req.method() === 'POST';
    writes.push(active ? req.postDataJSON() : req.url());
    return route.fulfill({ json: { ok: true } });
  });
  await page.goto('/#/me/sales', { waitUntil: 'domcontentloaded' });
  const panel = page.locator('#saleReceipts');
  await panel.locator('summary').click();
  await panel.locator('[data-picker]').selectOption('7');
  await expect(panel.locator('[name=market]')).toBeDisabled();
  await panel.locator('[name=venue]').selectOption('direct');
  await panel.locator('[name=currency]').selectOption('EUR');
  await panel.locator('[name=subtotal]').fill('63,45');
  const bytes = await page.evaluate(() => {
    const c = document.createElement('canvas');
    const ctx = c.getContext('2d');
    ctx.fillStyle = 'white';
    ctx.fillRect(0,0,c.width,c.height);
    return c.toDataURL().split(',')[1];
  });
  await panel.locator('[name=photo]').setInputFiles({ name: 'private.png', mimeType: 'image/png', buffer: Buffer.from(bytes, 'base64') });
  const canvas = panel.locator('canvas');
  await expect(canvas).toBeVisible();
  await canvas.scrollIntoViewIfNeeded();
  const rect = await canvas.boundingBox();
  await page.mouse.move(rect.x + 5, rect.y + 5);
  await page.mouse.down();
  await page.mouse.move(rect.x + 90, rect.y + 60);
  await page.mouse.up();
  const submit = panel.locator('[type=submit]');
  await submit.click();
  expect(writes).toHaveLength(0);
  for (const name of ['settled','redacted','consent']) await panel.locator('[name=' + name + ']').check();
  await page.context().setOffline(true);
  await submit.click();
  await expect(panel.locator('form [role=alert]')).toContainText('Reconnect');
  expect(writes).toHaveLength(0);
  expect(await page.evaluate(() => localStorage.getItem('bv_outbox') || '')).not.toContain('sale-receipts');
  await page.context().setOffline(false);
  await submit.click();
  await expect(panel.locator('[data-withdraw]')).toBeVisible();
  expect(writes[0]).toMatchObject({ market: 'FR', currency: 'EUR', subtotal_cents: 6345, consent: 'receipt-v1', grade: 'sealed' });
  expect(JSON.stringify(writes[0])).not.toContain('private.png');
  const samples = await page.evaluate(async data => {
    const img = new Image();
    img.src = 'data:image/jpeg;base64,' + data;
    await img.decode();
    const ctx = document.createElement('canvas').getContext('2d');
    ctx.drawImage(img, 0, 0);
    return [20, 200].map(x => ctx.getImageData(x,20,1,1).data[0]);
  }, writes[0].image);
  expect(samples).toEqual([0,255]);
  await panel.locator('[data-withdraw]').click();
  await expect(panel.locator('[data-picker]')).toBeVisible();
  expect(writes[1]).toMatch(/sale-receipts\/proof1$/);
  await panel.locator('summary').click();
  await expect(panel.locator('[data-picker]')).toHaveCount(0);
});
