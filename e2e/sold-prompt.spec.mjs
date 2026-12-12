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
