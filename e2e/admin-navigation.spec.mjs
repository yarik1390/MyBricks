import { test, expect } from './fixtures.mjs';

const adminProfile = {
  display_name: 'Admin', handle: 'admin', currency: 'USD', is_guest: false,
  is_admin: true, notify_price_drops: true, portfolio_stats: {},
};

async function openAdmin(page, hash = '#/me/admin') {
  await page.route('**/api/me', (route) => route.fulfill({
    status: 200, contentType: 'application/json', body: JSON.stringify(adminProfile),
  }));
  await page.goto(`/${hash}`, { waitUntil: 'domcontentloaded' });
  await expect(page.locator('.admin-page')).toBeVisible();
}

test('returning to a hub resets its panel to match the default URL', async ({ page }) => {
  await openAdmin(page, '#/me/admin?hub=pricing&view=populate');
  await page.locator('[data-admin-section-link="adminUsers"]').click();
  await page.locator('[data-admin-section-link="adminPricing"]').click();
  await expect(page).toHaveURL(/hub=pricing$/);
  await expect(page.locator('#pricingCenterPanel')).toBeVisible();
  await expect(page.locator('#pricingPopulatePanel')).toBeHidden();
  await page.goBack();
  await expect(page.locator('#adminUsers')).toBeVisible();
  await page.goForward();
  await expect(page.locator('#pricingCenterPanel')).toBeVisible();
  await page.reload();
  await expect(page.locator('#pricingCenterPanel')).toBeVisible();
});

test('admin hub and subview URL state survives reload', async ({ page }) => {
  await openAdmin(page, '#/me/admin?hub=users');

  await expect(page).toHaveURL(/#\/me\/admin\?hub=users$/);
  await expect(page.locator('#adminUsers')).toBeVisible();
  await expect(page.locator('#govUsersPanel')).toBeVisible();
  await expect(page.locator('[data-admin-section-link="adminUsers"]')).toHaveAttribute('aria-selected', 'true');

  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(page.locator('#adminUsers')).toBeVisible();
  await expect(page.locator('#govUsersPanel')).toBeVisible();

  await page.goto('/#/me/admin?hub=pricing&view=populate', { waitUntil: 'domcontentloaded' });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(page.locator('#pricingPopulatePanel')).toBeVisible();
  await expect(page.locator('[data-target="pricingPopulatePanel"]')).toHaveAttribute('aria-selected', 'true');
});

test('admin navigation pushes history for back and forward', async ({ page }) => {
  await openAdmin(page);

  await page.locator('[data-admin-section-link="adminPricing"]').click();
  await expect(page).toHaveURL(/#\/me\/admin\?hub=pricing$/);
  await page.locator('[data-target="pricingPopulatePanel"]').click();
  await expect(page).toHaveURL(/#\/me\/admin\?hub=pricing&view=populate$/);
  await expect(page.locator('#pricingPopulatePanel')).toBeVisible();

  await page.goBack();
  await expect(page).toHaveURL(/#\/me\/admin\?hub=pricing$/);
  await expect(page.locator('#pricingCenterPanel')).toBeVisible();
  await page.goBack();
  await expect(page).toHaveURL(/#\/me\/admin$/);
  await expect(page.locator('#adminToday')).toBeVisible();

  await page.goForward();
  await expect(page.locator('#adminPricing')).toBeVisible();
  await expect(page.locator('#pricingCenterPanel')).toBeVisible();
  await page.goForward();
  await expect(page.locator('#pricingPopulatePanel')).toBeVisible();
});

test('invalid admin hub and subview fall back to safe canonical state', async ({ page }) => {
  await openAdmin(page, '#/me/admin?hub=unknown&view=anything');
  await expect(page).toHaveURL(/#\/me\/admin$/);
  await expect(page.locator('#adminToday')).toBeVisible();

  await page.goto('/#/me/admin?hub=pricing&view=unknown', { waitUntil: 'domcontentloaded' });
  await expect(page).toHaveURL(/#\/me\/admin\?hub=pricing$/);
  await expect(page.locator('#adminPricing')).toBeVisible();
  await expect(page.locator('#pricingCenterPanel')).toBeVisible();
});

test('admin reliability scans on demand, combines pages and inspects alerts on mobile', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 800 });
  const calls = [];
  const quote = {
    set_num: '42-1', name: 'Cafe <shop>', condition: 'new_sealed', price: 300, age: 2,
    previous: 30, previous_date: '2026-12-10', volume: 8, proxy: true, score: 48, flags: ['jump'],
    factors: { volume: 3, freshness: 20, agreement: 0, identity: 15, condition: 10, region: 0 },
    sources: [{ family: 'ebay_market', value: 300, verified: true, exact: true, fresh: true }],
  };
  await page.route('**/api/sales/value-check', route => route.fulfill({ json: {
    ready: true, median_abs_error_pct: 12.5, median_bias_pct: 2, sales: 30, within_10_pct: 41,
  } }));
  await page.route('**/api/admin/pricing/reliability?*', route => {
    const params = new URL(route.request().url()).searchParams;
    calls.push([params.get('market'), params.get('after')]);
    return route.fulfill({ json: params.get('after') ? { sets: 2, next: null, quotes: [] } :
      { sets: 2, next: '42-1', quotes: [quote] } });
  });
  await openAdmin(page, '#/me/admin?hub=pricing');
  await page.locator('[data-target="pricingReliabilityPanel"]').click();
  await expect(page).toHaveURL(/hub=pricing&view=reliability$/);
  const panel = page.locator('#pricingReliabilityPanel');
  expect(calls).toEqual([]);
  await panel.locator('[data-market]').selectOption('FR');
  await panel.locator('[data-scan]').click();
  await expect(panel).toContainText('Complete · Sets 4 · Quotes 1 · FR');
  expect(calls).toEqual([['FR', ''], ['FR', '42-1']]);
  await expect(panel).toContainText('25%');
  await expect(panel).toContainText('12.5% median absolute error');
  await expect(panel).toContainText('100% usable');
  await panel.getByText('42-1 · Cafe <shop>').click();
  await expect(panel.getByText(/Previous \$30/)).toBeVisible();
  expect(await panel.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
  await panel.locator('[data-filter]').selectOption('thin');
  await expect(panel).toContainText('No matching quotes.');
  await panel.locator('[data-filter]').selectOption('all');
  await expect(panel).toContainText('Price doubled');
  await panel.locator('[data-market]').selectOption('US');
  await expect(panel.locator('[data-queue]')).toBeHidden();
});

test('admin reliability discards partial results and allows a clean retry', async ({ page }) => {
  let first = true;
  await page.route('**/api/admin/pricing/reliability?*', route => {
    const next = new URL(route.request().url()).searchParams.get('after');
    if (next) {
      first = false;
      return route.fulfill({ json: { error: 'bad page' } });
    }
    return route.fulfill({ json: { sets: 1, quotes: [], next: first ? '42-1' : null } });
  });
  await page.route('**/api/sales/value-check', route => route.fulfill({ json: { ready: false } }));
  await openAdmin(page, '#/me/admin?hub=pricing&view=reliability');
  const panel = page.locator('#pricingReliabilityPanel');
  await panel.locator('[data-scan]').click();
  await expect(panel).toContainText('Scan incomplete');
  await expect(panel.locator('[data-summary]')).toBeEmpty();
  await panel.locator('[data-scan]').click();
  await expect(panel).toContainText('Waiting for 20 dated sealed sales');
  await expect(panel.locator('[data-queue]')).toBeHidden();
});

test('private proof opens on demand and approval needs explicit review', async ({ page }) => {
  const item = { id: 'proof1', set_num: '10300-1', sold_at: '2026-11-20', quantity: 1, condition: 'sealed',
    venue: 'shop', market: 'FR', currency: 'EUR', subtotal_cents: 6500 };
  const image = await page.evaluate(() => document.createElement('canvas').toDataURL('image/jpeg').split(',')[1]);
  const writes = [];
  let reads = 0;
  await page.route('**/api/admin/sale-receipts**', route => {
    const req = route.request();
    if (req.method() === 'POST') {
      writes.push(req.postDataJSON());
      return route.fulfill({ json: { status: 'verified' } });
    }
    if (req.url().endsWith('/proof1')) {
      reads++;
      return route.fulfill({ json: { ...item, image } });
    }
    return route.fulfill({ json: { counts: { pending: 1 - writes.length, verified: writes.length }, rows: writes.length ? [] : [item] } });
  });
  await openAdmin(page, '#/me/admin?hub=pricing&view=reliability');
  const panel = page.locator('[data-receipt-review]');
  await panel.locator('summary').click();
  await expect(panel.locator('[data-inspect]')).toBeVisible();
  expect(reads).toBe(0);
  await panel.locator('[data-inspect]').click();
  const approve = panel.locator('[data-decision="verified"]');
  await expect(approve).toBeDisabled();
  await panel.locator('[data-confirm]').check();
  await approve.click();
  await expect(panel.locator('[data-status="verified"]')).toContainText('1');
  expect(writes).toEqual([{ decision: 'verified', confirmed: true }]);
  await expect(panel.locator('img')).toHaveCount(0);
});

test('private calibration shows paired results, hides small groups and clears stale scores', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 800 });
  const pair = { sales: 220,
    baseline: { median: 19, p90: 40, within10: 22, bias: 14, flag: 'high' },
    shadow: { median: 16, p90: 43, within10: 29, bias: 9, flag: null },
  };
  const group = label => ({ visible: [{ ...pair, label }], suppressed: 0 });
  const data = { decision: 'hold', promotion_allowed: false, start: '2027-01-01', end: '2027-03-11',
    split: '2027-02-05', verified: 230, matched: 220, anchored: 200, excluded: { fx: 8, invalid: 0, quote: 2 },
    overall: pair, blockers: ['gain', 'regression','fx'],
    groups: { condition: group('Sealed'), market: group('FR'), theme: group('City <img>'), band: group('Under $50'),
      period: { visible: [], suppressed: 2 } } };
  const methods = [];
  await page.route('**/api/admin/pricing/receipt-calibration', route => {
    methods.push(route.request().method());
    if (methods.length === 2) return route.fulfill({ status: 503, json: { error: 'unavailable' } });
    return route.fulfill({ json: methods.length === 1 ? data : { ...data,
      verified: 0, matched: 0, anchored: 0, overall: null, excluded: { fx: 0, invalid: 0, quote: 0 }, blockers: ['sample'] } });
  });
  await openAdmin(page, '#/me/admin?hub=pricing&view=reliability');
  const panel = page.locator('[data-calibration]');
  const toggle = panel.locator('summary').first();
  expect(methods).toEqual([]);
  await toggle.click();
  await expect(panel).toContainText('Hold current prices');
  await expect(panel).toContainText('Usually high');
  await expect(panel).toContainText('Currency history is incomplete');
  await expect(panel).toContainText('Groups with limited evidence are hidden.');
  const overall = panel.locator('.cal-pair').first();
  await expect(overall).toContainText('19.0%');
  await expect(overall).toContainText('43.0%');
  for (const [slice, label] of [['theme','City <img>'],['market','FR'],['condition','Sealed'],['band','Under $50']]) {
    await panel.locator('[data-slice]').selectOption(slice);
    await expect(panel.locator('[data-breakdown]')).toContainText(label);
    await expect(panel.locator('img')).toHaveCount(0);
    expect(await panel.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
  }
  await panel.locator('[data-refresh]').click();
  await expect(panel.locator('[role=alert]')).toBeVisible();
  await expect(panel.locator('.cal-pair')).toHaveCount(0);
  await toggle.click();
  await expect(panel.locator('[role=alert]')).toHaveCount(0);
  await toggle.click();
  await expect(panel).toContainText('No eligible verified receipts');
  await expect(panel.locator('.cal-pair')).toHaveCount(0);
  expect(methods).toEqual(['GET','GET','GET']);
  await page.evaluate(() => window.dispatchEvent(new Event('bv:owner-changed')));
  await expect(panel.locator('[data-refresh]')).toHaveCount(0);
});
