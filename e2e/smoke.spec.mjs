import { test, expect, SET } from './fixtures.mjs';

// Hermetic smoke tests: auth + all /api/* are stubbed by the `stub` fixture, so
// these exercise the real frontend bundle without any live service.

test('boots into the authed app (not the login screen) and loads the profile', async ({ page, stub }) => {
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  await expect(page.locator('#vaultPage h1')).toHaveText('Vault');
  // Guests never see the vault header; reaching it proves the injected session took.
  expect(stub.calls.some((c) => c.path === '/api/me')).toBeTruthy();
  expect(stub.calls.some((c) => c.path === '/api/collection')).toBeTruthy();
  // No unhandled requests leaked to the network (everything was intercepted).
});

test('portfolio renders the collection', async ({ page }) => {
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  await expect(page.locator('#vaultHero')).toBeVisible();
  await expect(page.getByText('Millennium Falcon').first()).toBeVisible();
});

test('catalog ("Find a set") renders search results', async ({ page }) => {
  await page.goto('/#/add', { waitUntil: 'domcontentloaded' });
  await expect(page.locator('#discoverPage h1')).toHaveText('Discover');
  await expect(page.locator('#catalogGrid')).toBeVisible();
  await expect(page.locator('#catalogCount')).toContainText('1 result');
});

test('scan route waits for a method choice and accepts a manual set number', async ({ page }) => {
  await page.goto('/#/pile', { waitUntil: 'domcontentloaded' });

  await expect(page.locator('.scan-choice')).toBeVisible();
  await expect(page.locator('#pileScanBarcode')).toBeVisible();
  await expect(page.locator('#pileScanPhoto')).toBeVisible();
  await expect(page.locator('#scanOverlay')).not.toHaveClass(/open/);

  await page.locator('#pileManualInput').fill('75192');
  await page.locator('#pileManualSubmit').click();
  await expect.poll(() => page.evaluate(() => location.hash)).toBe('#/set/75192-1');
  await expect(page.getByText('Millennium Falcon').first()).toBeVisible();
});

test('photo capture freezes the still and Try again starts a fresh camera', async ({ page }) => {
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  const outcome = await page.evaluate(async () => {
    const scanner = await import('/js/components/scanner.js');
    const { state } = await import('/js/state.js');
    const dataUrl = 'data:image/jpeg;base64,AA==';
    const streams = [];
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: {
        getUserMedia: async () => {
          const stream = { getTracks: () => [{ stop: () => { stream.stopped = true; } }] };
          streams.push(stream);
          return stream;
        },
      },
    });
    scanner.openScan('image', { deferStart: true });
    await scanner.startCamera();
    const capturedStream = streams[0];
    scanner.finishPhotoCapture(dataUrl);
    await new Promise(resolve => setTimeout(resolve, 0));
    const preview = document.querySelector('#scanPhotoPreview');
    const frozeStill = preview?.src === dataUrl
      && preview.hidden === false
      && document.querySelector('.bv-scan')?.classList.contains('has-captured-photo');
    scanner.showScanResult({ identified: false, reasoning: "Couldn't identify the set." });
    document.querySelector('#scanRetry')?.click();
    await new Promise(resolve => setTimeout(resolve, 0));
    return {
      stopped: capturedStream?.stopped === true && capturedStream !== state.camera.stream,
      frozeStill,
      requestedFreshStream: streams.length === 2,
      previewCleared: preview?.hidden === true && !preview?.hasAttribute('src'),
    };
  });
  expect(outcome).toEqual({
    stopped: true,
    frozeStill: true,
    requestedFreshStream: true,
    previewCleared: true,
  });
});

test('minifig-only scan response never reports zero sets', async ({ page }) => {
  await page.goto('/#/pile', { waitUntil: 'domcontentloaded' });
  await page.evaluate(async () => {
    const result = document.createElement('div');
    result.id = 'scanResult';
    document.body.appendChild(result);
    const { showScanResult } = await import('/js/components/scanner.js');
    showScanResult({
      identified: true,
      confidence: 'high',
      minifigs: [{ fig_num: 'sw0001', name: 'Test Minifig', image_url: null }],
    });
  });
  const result = page.locator('#scanResult');
  await expect(result).toContainText('1 minifig found');
  await expect(result).not.toContainText('set found');
  await expect(result).not.toContainText('0 sets found');
});

test('guest photo scan asks for setup before mounting the camera', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 700 });
  await page.addInitScript(() => {
    localStorage.removeItem('bv_session');
    localStorage.removeItem('bv_gemini_key');
    localStorage.removeItem('bv_openai_key');
  });
  await page.goto('/#/pile', { waitUntil: 'domcontentloaded' });

  await expect(page.locator('#pileScanPhoto')).toContainText('Sign in or add an AI key first');
  const scanLayout = await page.locator('#pileScanPhoto').evaluate((row) => {
    const copy = row.querySelector('.scan-method-copy').getBoundingClientRect();
    const box = row.getBoundingClientRect();
    return {
      fits: row.scrollWidth <= row.clientWidth + 1,
      copyInside: copy.left >= box.left && copy.right <= box.right + 1 && copy.bottom <= box.bottom + 1,
    };
  });
  expect(scanLayout.fits).toBe(true);
  expect(scanLayout.copyInside).toBe(true);
  await page.locator('#pileScanPhoto').click();
  await expect(page.locator('#sheet')).toHaveClass(/show/);
  await expect(page.getByRole('heading', { name: 'Set up photo scanning' })).toBeVisible();
  const setupButtons = await page.locator('.photo-scan-setup .btn-row').evaluate((row) => {
    const buttons = [...row.querySelectorAll('button')].map((button) => button.getBoundingClientRect());
    return {
      stacked: buttons[1].top >= buttons[0].bottom,
      fits: row.scrollWidth <= row.clientWidth + 1,
    };
  });
  expect(setupButtons.stacked).toBe(true);
  expect(setupButtons.fits).toBe(true);
  await expect(page.locator('#scanOverlay')).not.toHaveClass(/open/);
});

test('native barcode cancellation returns to the method picker without a scanner flash', async ({ page }) => {
  await page.addInitScript(() => {
    window.Capacitor = {
      isNativePlatform: () => true,
      getPlatform: () => 'android',
      Plugins: {
        BarcodeScanner: {
          isSupported: async () => ({ supported: true }),
          isGoogleBarcodeScannerModuleAvailable: async () => ({ available: true }),
          scan: async () => {
            await new Promise(resolve => setTimeout(resolve, 500));
            return { barcodes: [] };
          },
        },
      },
    };
  });
  await page.goto('/#/pile', { waitUntil: 'domcontentloaded' });

  await page.locator('#pileScanBarcode').click();
  await expect(page.locator('#scanOverlay')).toHaveClass(/native-handoff/);
  await expect(page.locator('#scanOverlay')).not.toBeVisible();
  await expect(page.locator('.scan-choice')).toBeVisible();

  await expect(page.locator('#scanOverlay')).not.toHaveClass(/open/);
  await expect(page.locator('#pileScanBarcode')).toBeFocused();
});

test('API requests honor a caller abort signal without retrying', async ({ page }) => {
  await page.route('**/api/cancel-test', async (route) => {
    await new Promise(resolve => setTimeout(resolve, 1500));
    await route.fulfill({ status: 200, contentType: 'application/json', body: '{"ok":true}' });
  });
  await page.goto('/', { waitUntil: 'domcontentloaded' });

  const outcome = await page.evaluate(async () => {
    const { api } = await import('/js/api.js');
    const controller = new AbortController();
    const started = performance.now();
    setTimeout(() => controller.abort(), 25);
    try {
      await api('/api/cancel-test', { signal: controller.signal });
      return { aborted: false, elapsed: performance.now() - started };
    } catch (error) {
      return { aborted: error?.name === 'AbortError', elapsed: performance.now() - started };
    }
  });

  expect(outcome.aborted).toBe(true);
  expect(outcome.elapsed).toBeLessThan(500);
});

test('compact catalog rows reflow long labels without horizontal clipping', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.addInitScript(() => localStorage.setItem('bv_compact_view', 'true'));
  await page.goto('/#/add', { waitUntil: 'domcontentloaded' });

  const row = page.locator('.set-list-card.compact').first();
  await expect(row).toBeVisible();
  // Long names ellipsize inside the body; the value column never overlaps them.
  const geometry = await row.evaluate((el) => {
    const name = el.querySelector('.bv-setrow__name').getBoundingClientRect();
    const end = el.querySelector('.bv-setrow__end').getBoundingClientRect();
    return { nameRight: name.right, endLeft: end.left, fits: el.scrollWidth <= el.clientWidth + 1 };
  });
  expect(geometry.nameRight).toBeLessThanOrEqual(geometry.endLeft + 0.5);
  expect(geometry.fits).toBe(true);
  const pageOverflows = await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth + 1);
  expect(pageOverflows).toBe(false);
});

test('set detail renders with the action bar', async ({ page }) => {
  const requested = [];
  await page.route('**/api/sets/75192-1/history?days=*', (route) => {
    requested.push(new URL(route.request().url()).searchParams.get('days'));
    return route.fulfill({
      status: 200, contentType: 'application/json',
      body: JSON.stringify({ history: [
        { snapshot_date: '2026-05-01', current_value: 700, ebay_value: 680, bl_value: 710 },
        { snapshot_date: '2026-07-30', current_value: 850, ebay_value: 825, bl_value: 715 },
      ], days: 90 }),
    });
  });
  await page.goto('/#/set/75192-1', { waitUntil: 'domcontentloaded' });
  await expect(page.getByText('Millennium Falcon').first()).toBeVisible();
  await expect(page.locator('#wishToggle')).toBeVisible();
  await expect(page.locator('#addBtn')).toBeVisible();
  // Price history tab: 1Y by default, 3M / All re-query the range.
  await page.locator('#tab-forecast').click();
  await expect(page).toHaveURL(/#\/set\/75192-1\/forecast$/);
  await expect(page.locator('#setMovementSummary')).toBeVisible();
  await expect(page.locator('#setMovementSummary')).toHaveText('Up 21% over 90 days · resale comps also rose');
  await expect(page.locator('#histDelta .bv-delta')).toHaveText('+21.4%');
  await page.locator('#historyRange [data-value="1825"]').click();
  await expect(page.locator('#historyRange [data-value="1825"]')).toHaveAttribute('aria-pressed', 'true');
  await expect.poll(() => requested.join(',')).toBe('365,1825');
});

test('optimized collector pages keep mobile hierarchy and accessible controls', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });

  // Discover · minifigs keeps its searchable, filterable catalog.
  await page.goto('/#/minifigs?owned=0', { waitUntil: 'domcontentloaded' });
  await expect(page.locator('#figSearch')).toHaveAttribute('aria-describedby', 'figResultsMeta');
  await expect(page.locator('#figSortBtn')).toHaveAttribute('aria-haspopup', 'dialog');
  await page.locator('#figSortBtn').click();
  await expect(page.locator('#sheet')).toHaveClass(/show/);
  await page.keyboard.press('Escape');
  // Vault · minifigs leads with a labelled summary card.
  await page.goto('/#/minifigs?owned=1', { waitUntil: 'domcontentloaded' });
  await expect(page.locator('.vault-fig-hero')).toHaveAttribute('aria-label', /.+/);

  await page.goto('/#/set/75192-1', { waitUntil: 'domcontentloaded' });
  await expect(page.locator('.detail-identity-block')).toBeVisible();
  await expect(page.locator('.detail-market-summary')).toHaveAttribute('aria-label', 'Market value summary');
  await expect(page.locator('#detailTabs')).toHaveAttribute('aria-label', 'Set detail sections');
  await expect(page.locator('#tab-info')).toHaveAttribute('aria-selected', 'true');
  await expect(page.locator('#panel-info')).toHaveAttribute('aria-labelledby', 'tab-info');

  await page.goto('/#/me', { waitUntil: 'domcontentloaded' });
  await expect(page.locator('.profile-identity-card')).toBeVisible();
  await expect(page.locator('.profile-summary')).toHaveAttribute('aria-label', 'Portfolio summary');
  await expect(page.locator('.profile-settings-nav')).toHaveAttribute('aria-label', 'Profile and app settings');
  await expect(page.locator('.profile-settings-nav .bv-h2').first()).toBeVisible();

  const noHorizontalOverflow = await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1);
  expect(noHorizontalOverflow).toBe(true);
});

test('"Why $X?" opens the pricing evidence as a bottom sheet and keeps the set page mounted', async ({ page }) => {
  await page.goto('/#/set/75192-1', { waitUntil: 'domcontentloaded' });
  await page.locator('.bv-valuecard .bv-conf').click();
  await expect(page.locator('#sheet')).toHaveClass(/show/);
  await expect(page.locator('#whySheet h2')).toHaveText(/^Why \$\d/);
  await expect(page.locator('#whySheet a[href="/methodology.html"]')).toBeVisible();
  await expect(page).toHaveURL(/#\/set\/75192-1$/);
  await page.locator('#whySheet [data-bv-sheet-close]').click();
  await expect(page.locator('#sheet')).not.toHaveClass(/show/);
  await expect(page.locator('.bv-valuecard')).toBeVisible();

  // The deep link opens the same sheet and drops back to the set URL.
  await page.goto('/#/set/75192-1/why', { waitUntil: 'domcontentloaded' });
  await expect(page.locator('#whySheet')).toBeVisible();
  await expect(page).toHaveURL(/#\/set\/75192-1$/);
});

test('how-we-price opens in-app and preserves the current route', async ({ page }) => {
  await page.goto('/#/me', { waitUntil: 'domcontentloaded' });
  await page.getByRole('link', { name: 'How We Price' }).click();
  await expect(page.locator('#methodologySheetTitle')).toHaveText('How we price LEGO sets');
  await expect(page.locator('.methodology-sheet')).toContainText('Five numbers, five different jobs');
  await expect(page).toHaveURL(/#\/me$/);
});

test('Pixel-sized set detail clears the sticky action bar and keeps the hero within its photo size', async ({ page, stub }) => {
  await page.setViewportSize({ width: 412, height: 915 });
  await page.route('**/api/sets/75192-1', (route) => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ set: { ...stub.SET, image_url: '/icon.svg' }, entry: null }),
  }));
  await page.goto('/#/set/75192-1/community', { waitUntil: 'domcontentloaded' });
  await expect(page.locator('.detail-action-bar')).toBeVisible();
  await expect(page.locator('.detail-tab-panel')).toBeVisible();
  await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
  const layout = await page.evaluate(() => {
    const panel = document.querySelector('.detail-tab-panel').getBoundingClientRect();
    const action = document.querySelector('.detail-action-bar').getBoundingClientRect();
    const hero = document.querySelector('.bv-sethero').getBoundingClientRect();
    return { panelBottom: panel.bottom, actionTop: action.top, heroHeight: hero.height };
  });
  // DOMRect float rounding can differ by ~0.00003px; retain the 16px gap.
  expect(layout.panelBottom).toBeLessThanOrEqual(layout.actionTop - 16 + 0.001);
  // The hero grew so the set photo reads at phone size (it was ~130px tall on
  // Android); it must not grow past that — 300px plus the status-bar inset.
  expect(layout.heroHeight).toBeLessThanOrEqual(300);
});

test('Pixel-sized set detail ends close to the action bar and stages the photo in the hero', async ({ page, stub }) => {
  await page.setViewportSize({ width: 412, height: 915 });
  await page.route('**/api/sets/75192-1', (route) => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ set: { ...stub.SET, image_url: '/icon.svg' }, entry: null }),
  }));
  await page.goto('/#/set/75192-1', { waitUntil: 'domcontentloaded' });
  await expect(page.locator('.detail-action-bar')).toBeVisible();
  await expect(page.locator('.bl-buy-link').last()).toBeVisible();
  await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));

  const layout = await page.evaluate(() => {
    const lastLink = [...document.querySelectorAll('.bl-buy-link')].at(-1).getBoundingClientRect();
    const action = document.querySelector('.detail-action-bar').getBoundingClientRect();
    const hero = document.querySelector('.bv-sethero.has-photo');
    const photoEl = hero.querySelector('img.set-photo');
    const photo = getComputedStyle(photoEl);
    window.scrollTo(0, 0);
    return {
      gap: action.top - lastLink.bottom,
      photoWide: photoEl.getBoundingClientRect().width,
      heroWide: hero.getBoundingClientRect().width,
      heroTop: hero.getBoundingClientRect().top + window.scrollY,
      photoFilter: photo.filter,
      photoBlend: photo.mixBlendMode,
      setNum: document.querySelector('.bv-settitle__num')?.textContent.trim(),
    };
  });
  expect(layout.gap).toBeGreaterThanOrEqual(8);
  expect(layout.gap).toBeLessThanOrEqual(72);
  // The photo fills most of the hero width (the back/share/heart buttons keep
  // a 56px lane on each side).
  expect(layout.photoWide).toBeGreaterThan(layout.heroWide * 0.6);
  expect(layout.heroTop).toBeGreaterThanOrEqual(0);
  // filter MUST stay none: a filter on the <img> creates a stacking context
  // which silently disables mix-blend-mode — the light theme multiplies the
  // white studio background into the hero tint.
  expect(layout.photoFilter).toBe('none');
  expect(layout.photoBlend).toBe('multiply');
  expect(layout.setNum).toBe('75192-1');
});

test('Pixel-sized vault shows an uncluttered gallery and readable compact prices', async ({ page, stub }) => {
  await page.setViewportSize({ width: 412, height: 915 });
  const item = {
    id: 7, quantity: 1, purchase_price: 4121.46, ...stub.SET,
    name: "Jango Fett's Slave I with Bonus Collector Packaging",
    market_value: 2796.67, blended_value: 2796.67, current_value: 2796.67,
  };
  await page.route('**/api/collection', (route) => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ items: [item], total_value: 2796.67, total_paid: 4121.46, count: 1 }),
  }));
  await page.goto('/', { waitUntil: 'domcontentloaded' });

  // List layout (default): the name ellipsizes and never collides with the price.
  const layout = await page.locator('#setList .bv-setrow').first().evaluate((card) => {
    const name = card.querySelector('.bv-setrow__name').getBoundingClientRect();
    const value = card.querySelector('.bv-setrow__value');
    const valueRect = value.getBoundingClientRect();
    return {
      nameRight: name.right,
      valueLeft: valueRect.left,
      valueFits: value.scrollWidth <= value.clientWidth + 1,
      cardFits: card.scrollWidth <= card.clientWidth + 1,
    };
  });
  expect(layout.nameRight).toBeLessThanOrEqual(layout.valueLeft - 4);
  expect(layout.valueFits).toBe(true);
  expect(layout.cardFits).toBe(true);
});

test('Pixel-sized long set title and pricing sheet remain readable', async ({ page, stub }) => {
  await page.setViewportSize({ width: 412, height: 915 });
  const longSet = {
    ...stub.SET,
    name: `H.C. Andersen's "Clumsy Hans" by D.H. Design (LEGO Inside Tour Version)`,
    image_url: '/icon.svg',
    valuation: {
      read_enabled: true,
      model_version: 'v3',
      new: { fair_value: 3052.8, low: 2800, high: 3300, confidence: 'medium', sample_count: 8, independent_family_count: 2, basis: [], as_of: '2026-07-19' },
      used: { fair_value: 341.13, low: 277, high: 444, confidence: 'low', sample_count: 12, independent_family_count: 1, basis: [], as_of: '2026-06-22' },
    },
  };
  await page.route('**/api/sets/75192-1', (route) => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ set: longSet, entry: null }),
  }));
  await page.goto('/#/set/75192-1', { waitUntil: 'domcontentloaded' });

  const title = page.locator('.bv-settitle__name');
  await expect(title).toHaveClass(/is-very-long/);
  expect(await title.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
  await page.locator('.bv-valuecard [data-set-sheet="why"]').first().click();
  const cards = page.locator('#sheet .pricing-condition-card');
  // Investment pricing + sold evidence + market confidence. The stub's empty
  // basis makes the sold-evidence card render its honest no-evidence note.
  await expect(cards).toHaveCount(3);
  const summary = page.locator('.pricing-glance[aria-label="Pricing summary"]');
  await expect(summary).toBeVisible();
  await expect(summary).toContainText('New market');
  await expect(summary).toContainText('$3,052.80');
  await expect(summary).toContainText('Used');
  await expect(summary).toContainText('$341.13');
  await expect(summary).not.toContainText('Buy now');
  await expect(page.locator('.sold-evidence-note')).toHaveText(/No recent verified sales/);
  const stacked = await cards.evaluateAll((els) => {
    const first = els[0].getBoundingClientRect();
    const second = els[1].getBoundingClientRect();
    return second.top >= first.bottom;
  });
  expect(stacked).toBe(true);
  expect(await page.locator('#sheet').evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
});

test('upcoming sets show announced retail instead of stale market estimates', async ({ page, stub }) => {
  await page.setViewportSize({ width: 412, height: 915 });
  const upcoming = {
    ...stub.SET,
    coming_soon: true,
    upcoming_price: 299.99,
    current_value: 11,
    market_value: 11,
    launch_date: '2026-09-01',
    valuation: {
      read_enabled: true,
      model_version: 'v3',
      new: { fair_value: 11, low: 7.15, high: 14.85, confidence: 'estimated', sample_count: 0, independent_family_count: 1, basis: [] },
    },
  };
  await page.route('**/api/sets/75192-1', (route) => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ set: upcoming, entry: null }),
  }));
  await page.goto('/#/set/75192-1', { waitUntil: 'domcontentloaded' });
  const summary = page.locator('.detail-market-summary');
  await expect(summary.locator('.detail-summary-lbl')).toHaveText('Announced retail');
  await expect(summary.locator('.detail-summary-val')).toHaveText('$300');
  await expect(summary).not.toContainText('$849.99');
  await expect(summary).not.toContainText('$11');
  await expect(page.locator('.dp-stats')).toContainText('Coming soon');
  // No confidence chip or range for an unreleased set — just the retail note
  // and "Why $300?", which explains it is retail, not resale.
  await expect(summary.locator('.bv-conf')).toHaveCount(0);
  await expect(summary.locator('.bv-range')).toHaveCount(0);
  await expect(summary.locator('.detail-summary-src')).toHaveText('Retail price, not resale value');
  await summary.locator('[data-set-sheet="why"]').click();

  const sheet = page.locator('.pricing-details-sheet');
  await expect(sheet).toContainText('Retail price, not resale value');
  await expect(sheet).toContainText('Announced retail price');
  await expect(sheet).toContainText('$299.99');
  await expect(sheet).toContainText('Resale pricing');
  await expect(sheet).not.toContainText('$11.00');
  await expect(sheet.locator('.pricing-condition-card')).toHaveCount(1);
});

test('vivid light mode gives set photos a neutral non-blended stage', async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem('bv_skin', 'vivid');
    localStorage.setItem('bv_theme', 'light');
  });
  await page.route('**/api/sets/search*', (route) => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ sets: [{
      set_num: '75192-1', name: 'Millennium Falcon', year: 2017, pieces: 7541,
      theme: 'Star Wars', image_url: '/icon.svg', current_value: 850,
    }], total: 1, hasMore: false }),
  }));
  await page.goto('/#/add', { waitUntil: 'domcontentloaded' });
  const image = page.locator('.bv-tile__media img.set-photo').first();
  await expect(image).toBeVisible();
  await expect(image).toHaveCSS('mix-blend-mode', 'normal');
  await expect(page.locator('.bv-tile__media').first()).toHaveCSS('background-color', 'rgb(244, 244, 242)');
});

test('wishlist toggle removes the set and flips the button', async ({ page, stub }) => {
  // Load the portfolio first so state.wishlist is populated (the set is wished).
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  await expect(page.locator('#vaultHero')).toBeVisible();
  // In-app (no-reload) navigation preserves the in-memory wishlist state.
  await page.evaluate(() => { location.hash = '#/set/75192-1'; });

  const wish = page.locator('#wishToggle');
  await expect(wish).toHaveAttribute('aria-label', 'Remove from wishlist');
  await wish.click();
  // Optimistic repaint flips the control back to "Add".
  await expect(wish).toHaveAttribute('aria-label', 'Add to wishlist');
  expect(stub.calls.some((c) => c.method === 'DELETE' && c.path.startsWith('/api/wishlist/'))).toBeTruthy();
});

test('set detail: adding to the vault posts to the collection', async ({ page, stub }) => {
  await page.goto('/#/set/75192-1', { waitUntil: 'domcontentloaded' });
  const add = page.locator('#addBtn');
  await expect(add).toBeVisible();
  await add.click();
  await expect
    .poll(() => stub.calls.some((c) => c.method === 'POST' && c.path === '/api/collection'))
    .toBe(true);
});

test('set detail: switching to the forecast tab keeps the page mounted', async ({ page }) => {
  await page.goto('/#/set/75192-1/forecast', { waitUntil: 'domcontentloaded' });
  // The set-detail view still renders (tabbed) rather than falling back to an error.
  await expect(page.getByText('Millennium Falcon').first()).toBeVisible();
  await expect(page.locator('#addBtn')).toBeVisible();
});

test('admin console renders its sections for an admin user', async ({ page }) => {
  // Elevate this run to admin (more-specific route registered after the fixture's
  // catch-all, so it wins for /api/me); the admin section loads fall back to {}.
  await page.route('**/api/me', (route) => route.fulfill({
    status: 200, contentType: 'application/json',
    body: JSON.stringify({ display_name: 'Admin', handle: 'admin', currency: 'USD', is_guest: false, is_admin: true, notify_price_drops: true, portfolio_stats: {} }),
  }));
  await page.goto('/#/me/admin', { waitUntil: 'domcontentloaded' });

  await expect(page.locator('.admin-dashboard-page')).toBeVisible();
  await expect(page.locator('.admin-segments')).toBeVisible();
  // The segment nav (always visible) exposes the section tabs.
  await expect(page.locator('[data-admin-section-link="adminPricing"]')).toBeVisible();
  await expect(page.locator('[data-admin-section-link="adminUsers"]')).toBeVisible();

  // Segment tabs are wired synchronously (wireAdminShell) — clicking one
  // activates it without any network.
  const usersTab = page.locator('[data-admin-section-link="adminUsers"]');
  await usersTab.click();
  await expect(usersTab).toHaveAttribute('aria-selected', 'true');
});

test('non-admin is redirected away from the admin console', async ({ page }) => {
  // The default fixture profile has no is_admin flag → renderMeAdmin bounces to /me.
  await page.goto('/#/me/admin', { waitUntil: 'domcontentloaded' });
  await expect.poll(() => page.evaluate(() => location.hash)).toBe('#/me');
});

test('me: account deletion is gated behind typing DELETE (store requirement)', async ({ page, stub }) => {
  await page.goto('/#/me', { waitUntil: 'domcontentloaded' });

  const row = page.locator('#deleteAccountRow');
  await expect(row).toBeVisible();
  await row.click();

  // The confirm button is present but inert until the user types DELETE.
  const btn = page.locator('#deleteAccountBtn');
  await expect(btn).toBeVisible();
  await expect(btn).toBeDisabled();

  await page.locator('#deleteConfirmInput').fill('nope');
  await expect(btn).toBeDisabled();

  await page.locator('#deleteConfirmInput').fill('DELETE');
  await expect(btn).toBeEnabled();

  // Only after confirmation does the destructive DELETE /api/me fire.
  await btn.click();
  await expect
    .poll(() => stub.calls.filter((c) => c.method === 'DELETE' && c.path === '/api/me').length)
    .toBeGreaterThan(0);
});

test('me: public profile switches update without repainting the page', async ({ page, stub }) => {
  await page.goto('/#/me', { waitUntil: 'domcontentloaded' });
  // The switches live in the Public profile sheet (2026 Profile hub).
  await page.locator('#publicProfileRow').click();

  for (const id of ['publicToggle', 'publicValToggle']) {
    const toggle = page.locator(`#${id}`);
    await expect(toggle).toBeVisible();
    await toggle.evaluate(el => { el.dataset.keptAcrossToggle = 'yes'; });
    const before = await toggle.getAttribute('aria-checked');
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-checked', before === 'true' ? 'false' : 'true');
    await expect(toggle).toHaveAttribute('data-kept-across-toggle', 'yes');
  }

  await expect.poll(() => stub.calls.filter(c => c.method === 'PATCH' && c.path === '/api/me').length).toBe(2);
  await expect(page).toHaveURL(/#\/me$/);
});

// ---------------------------------------------------------------------------
// Valuation trust pass: estimates read humbler than market values.
// ---------------------------------------------------------------------------

test('formula-valued set renders as a humble estimate (~, label, provenance)', async ({ page }) => {
  await page.goto('/#/set/4000-1', { waitUntil: 'domcontentloaded' });
  await expect(page.getByText('Formula Test Set').first()).toBeVisible();
  const summary = page.locator('.detail-market-summary');
  await expect(summary.locator('.detail-summary-lbl')).toHaveText('Estimated value');
  await expect(summary.locator('.detail-summary-val')).toContainText('~');
  await expect(summary.locator('.detail-summary-src')).toContainText('no recent market sales');
  // And it says honestly how often such estimates are right.
  await expect(summary.locator('.detail-summary-acc')).toContainText('similar sets, not this one');
  // The sticky add button carries the same humility marker.
  await expect(page.locator('#addBtn')).toContainText('~');
});

test('market-valued set cites its provenance (source count + typical range)', async ({ page }) => {
  await page.goto('/#/set/75192-1', { waitUntil: 'domcontentloaded' });
  const summary = page.locator('.detail-market-summary');
  await expect(summary.locator('.detail-summary-lbl')).toHaveText('Market value · sealed');
  await expect(summary.locator('.detail-summary-val')).not.toContainText('~');
  // The range bar carries the typical range; "Why $X?" cites the sources.
  await expect(summary.locator('.bv-range')).toHaveAttribute('aria-label', /^Likely range \$\d/);
  await summary.locator('.bv-linkbtn[data-set-sheet="why"]').click();
  await expect(page.locator('#whySheet .detail-summary-src')).toContainText('From 3 market sources');
  await expect(page.locator('#whySheet .detail-summary-src')).toContainText('typically');
});

test('a built copy shows its used market value and range, not the sealed ones', async ({ page }) => {
  const valuation = {
    read_enabled: true,
    new: { fair_value: 850, low: 800, high: 900 },
    used: { fair_value: 510, low: 480, high: 540 },
  };
  await page.route('**/api/sets/75192-1', (route) => route.fulfill({
    status: 200, contentType: 'application/json',
    body: JSON.stringify({ set: { ...SET, valuation }, entry: { id: 1, set_num: '75192-1', quantity: 1, condition: 'used_good', purchase_price: 400 } }),
  }));
  await page.goto('/#/set/75192-1', { waitUntil: 'domcontentloaded' });
  const summary = page.locator('.detail-market-summary');
  await expect(summary.locator('.detail-summary-lbl')).toContainText('built');
  await expect(summary.locator('.detail-summary-val')).toHaveText('$510');
  await expect(summary.locator('.bv-range')).toHaveAttribute('aria-label', /\$480.*\$540/);
  await expect(page.locator('#sellTargetBtn')).toBeVisible();
});

test('a guest copy has no sell target: its alerts could never reach a local vault', async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.removeItem('bv_session');
    localStorage.setItem('bv_guest_collection', JSON.stringify([{ id: 'g-1', set_num: '75192-1', quantity: 1, condition: 'sealed', purchase_price: 700 }]));
  });
  await page.goto('/#/set/75192-1', { waitUntil: 'domcontentloaded' });
  await expect(page.locator('[data-set-sheet="edit"]').first()).toBeVisible();
  await expect(page.locator('#sellTargetBtn')).toHaveCount(0);
});

test('forecast tab shows only the caveated 2-year projection (no 5-year)', async ({ page }) => {
  await page.goto('/#/set/75192-1/forecast', { waitUntil: 'domcontentloaded' });
  await expect(page.getByText('2-year projection')).toBeVisible();
  await expect(page.getByText('5-year')).toHaveCount(0);
  await expect(page.getByText('Not financial advice')).toBeVisible();
});

// ---------------------------------------------------------------------------
// Pro gating: Insights teaser, locked history ranges, tiered export copy.
// ---------------------------------------------------------------------------

test('free user sees the Insights teaser instead of the toolkit', async ({ page }) => {
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  // The value hero opens Insights.
  await page.locator('#vaultHero').click();
  await expect(page).toHaveURL(/#\/insights$/);
  await expect(page.getByTestId('insights-teaser')).toBeVisible();
  await expect(page.locator('#insightsUpgradeBtn')).toBeVisible();
  // The real toolkit sections must NOT render — "Top Movers (90-day Slope)" is
  // a section heading unique to the full view (the teaser only *names* radar
  // etc., and getByText matches case-insensitive substrings).
  await expect(page.getByText('Top Movers (90-day Slope)')).toHaveCount(0);
});

test('free user: 1Y range pill is locked and explains itself instead of lying', async ({ page }) => {
  await page.goto('/#/insights', { waitUntil: 'domcontentloaded' });
  const pill = page.locator('#rangePills [data-r="1Y"]');
  // Locked ranges carry a lock icon and say why in their accessible name.
  await expect(pill.locator('svg')).toHaveCount(1);
  await pill.click();
  await expect(page.getByText('History beyond 90 days is a Pro perk')).toBeVisible();
  // The pill did not activate — the range selection stayed put.
  await expect(pill).not.toHaveAttribute('aria-pressed', 'true');
});

test('Pro user gets the full Insights toolkit, no teaser', async ({ page }) => {
  await page.route('**/api/collection/history*', (route) => route.fulfill({
    status: 200, contentType: 'application/json',
    body: JSON.stringify({
      pro: true, days: 365,
      snapshots: [
        { snapshot_date: '2026-06-01', total_value: 800, total_paid: 700, set_count: 1 },
        { snapshot_date: '2026-07-01', total_value: 850, total_paid: 700, set_count: 1 },
      ],
    }),
  }));
  await page.goto('/#/insights', { waitUntil: 'domcontentloaded' });
  await expect(page.getByText('Retirement radar')).toBeVisible();
  await expect(page.getByTestId('insights-teaser')).toHaveCount(0);
});

test('export page states the free/Pro column split honestly', async ({ page }) => {
  await page.goto('/#/me/data', { waitUntil: 'domcontentloaded' });
  await expect(page.getByText("CSV of everything you've entered")).toBeVisible();
  await expect(page.getByText('adds current value, retail & ROI')).toBeVisible();
});

test('Pro pitch leads with the investor toolkit and is one tap from the Profile hub', async ({ page }) => {
  await page.goto('/#/me', { waitUntil: 'domcontentloaded' });
  await page.locator('#proRow').click();
  await expect(page).toHaveURL(/#\/pro$/);
  const benefits = page.locator('.bv-probenefits li');
  await expect(benefits.first()).toContainText('Investor insights');
  await expect(benefits.first()).toContainText('Buy and sell signals, top movers, retirement radar');
  await expect(page.getByText('1 year and all-time charts (free: 90 days)')).toBeVisible();
});

// ---------------------------------------------------------------------------
// Audit-remediation regressions: Kids escape, undo, alerts, wishlist target,
// value consistency, share target.
// ---------------------------------------------------------------------------

test('kids mode without a PIN exits freely (no PIN trap)', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('bv_mode', 'kids'));
  // Prime the exact signed-in/no-PIN state under test directly. A later
  // page.route override loses to the shared fixture's earlier catch-all route,
  // which caused this test to exercise an unknown PIN state instead.
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  await page.evaluate(async () => {
    const { state } = await import('/js/state.js');
    state.me = {
      display_name: 'Parent', handle: 'parent', currency: 'USD', is_guest: false,
      has_kids_pin: false, notify_price_drops: true, portfolio_stats: {},
    };
    location.hash = '#/kids';
  });
  const exit = page.locator('#exitKidsBtn');
  await exit.waitFor();
  await exit.click();
  // No PIN configured → mode persistence changes before routing, so the Kids
  // route guard cannot bounce the parent back into Kids Mode.
  await expect.poll(() => page.evaluate(() => localStorage.getItem('bv_mode'))).toBe('pro');
  await expect.poll(() => page.evaluate(() => location.hash)).toBe('#/');
  await expect(page.locator('#exitPinInput')).toHaveCount(0);
});

test('deleting an owned set offers a working Undo', async ({ page, stub }) => {
  await page.route('**/api/sets/75192-1', (route) => route.fulfill({
    status: 200, contentType: 'application/json',
    body: JSON.stringify({ set: stub.SET, entry: { id: 1, quantity: 1, purchase_price: 700, condition: 'new' } }),
  }));
  await page.goto('/#/set/75192-1', { waitUntil: 'domcontentloaded' });
  // "Your copy" sheet: the copies stepper at one removes the set.
  await page.locator('#manageBtn').click();
  await page.locator('#qtyDown').click();
  // "Did you sell it?" → No, just remove it
  await page.locator('#rmJust').click();
  await expect.poll(() => stub.calls.some((c) => c.method === 'DELETE' && c.path.startsWith('/api/collection/'))).toBe(true);
  // Undo toast appears; tapping it re-POSTs the kept payload.
  const undo = page.locator('#toast .toast-undo-btn');
  await expect(undo).toBeVisible();
  await undo.click();
  await expect.poll(() => stub.calls.some((c) => c.method === 'POST' && c.path === '/api/collection')).toBe(true);
});

test('viewing the alerts sheet marks alerts read and clears the badge', async ({ page, stub }) => {
  await page.route('**/api/wishlist', (route) => route.fulfill({
    status: 200, contentType: 'application/json',
    body: JSON.stringify({
      wishlist: [{ id: 'w1', set_num: '75192-1', name: 'Millennium Falcon' }],
      unread_alerts: [{ id: 'a1', alert_type: 'drop', set_name: 'Millennium Falcon', current_value: 800, target_price: 850, triggered_at: new Date().toISOString() }],
    }),
  }));
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  // The alerts inbox is now "What changed", reached from the Since card.
  await page.locator('#vaultSince').click();
  await expect(page).toHaveURL(/#\/changes$/);
  await expect(page.getByText('Millennium Falcon is $800')).toBeVisible();
  // Viewing IS reading: the per-alert mark-read POST fires without any tap.
  await expect.poll(() => stub.calls.some((c) => c.method === 'POST' && c.path === '/api/wishlist/a1')).toBe(true);
});

test('wishlist sheet pre-fills a suggested target and explains the no-target case', async ({ page }) => {
  await page.route('**/api/wishlist', (route, req) => {
    if (req.method() === 'GET') return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ wishlist: [], unread_alerts: [] }) });
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ item: { id: 'w9' } }) });
  });
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  await page.evaluate(() => { location.hash = '#/set/75192-1'; });
  const wish = page.locator('#wishToggle');
  await expect(wish).toHaveAttribute('aria-label', 'Add to wishlist');
  await wish.click();
  const target = page.locator('#wlTargetPrice');
  await expect(target).toBeVisible();
  // 85% of the $850 market value, pre-filled so "no target" is an explicit act.
  await expect(target).toHaveValue('722.50');
  await expect(page.getByText('Leave empty to watch without price-drop alerts.')).toBeVisible();
});

test('catalog and detail show the SAME value for a blended-only set', async ({ page }) => {
  const BLENDED_ONLY = {
    set_num: '77777-1', name: 'Blend Test Set', year: 2020, pieces: 500, minifigs: 0,
    theme: 'Creator', image_url: null, retail_price: 49.99,
    blended_value: 500, valuation_method: 'market', retired: 0,
  };
  await page.route('**/api/sets/search**', (route) => route.fulfill({
    status: 200, contentType: 'application/json',
    body: JSON.stringify({ sets: [BLENDED_ONLY], total: 1, hasMore: false }),
  }));
  await page.route('**/api/sets/77777-1', (route) => route.fulfill({
    status: 200, contentType: 'application/json',
    body: JSON.stringify({ set: BLENDED_ONLY, entry: null }),
  }));
  await page.goto('/#/add', { waitUntil: 'domcontentloaded' });
  // Catalog card must use the blended value (the old code fell through to a
  // missing current_value and disagreed with the vault/detail).
  await expect(page.locator('.bv-tile__value').first()).toContainText('$500');
  await page.evaluate(() => { location.hash = '#/set/77777-1'; });
  await expect(page.locator('.detail-summary-val')).toContainText('$500');
  await expect(page.locator('#addBtn')).toContainText('$500');
});

test('web share target lands as a catalog search', async ({ page }) => {
  await page.goto('/?text=75192', { waitUntil: 'domcontentloaded' });
  await expect.poll(() => page.evaluate(() => location.hash)).toContain('#/add?q=75192');
  await expect(page.locator('#discoverPage h1')).toHaveText('Discover');
  await expect(page.locator('#catalogSearch')).toHaveValue('75192');
});

for (const [condition, used, basis, price] of [
  ['used_good', null, '59% × sealed', '~$502'],
  ['new', null, 'sealed', '~$850'],
  ['new', 510, '(built + sealed) ÷ 2', '~$680'],
]) {
  test(`detail names the ${basis} estimate for ${condition} without a direct quote`, async ({ page }) => {
    const valuation = { read_enabled: true, new: { fair_value: 850, confidence: 'medium' },
      used: { fair_value: used, confidence: 'estimated' } };
    await page.route('**/api/sets/75192-1', route => route.fulfill({ json: {
      set: { ...SET, valuation }, entry: { id: 1, set_num: SET.set_num, quantity: 1, condition },
    } }));
    await page.goto('/#/set/75192-1', { waitUntil: 'domcontentloaded' });
    const summary = page.locator('.detail-market-summary');
    await expect(summary.locator('.detail-summary-lbl')).toHaveText(`Estimated value (${basis})`);
    await expect(summary.locator('.detail-summary-val')).toHaveText(price);
    await expect(summary.locator('.bv-range')).toHaveCount(0);
    await summary.locator('.bv-linkbtn[data-set-sheet="why"]').click();
    await expect(page.locator('#whySheet .bv-why__detail')).toContainText('No market price yet');
  });
}

test('the bundled catalog can search, identify a barcode and open detail without API access', async ({ page }) => {
  await page.goto('/theme-init.js');
  const result = await page.evaluate(async () => {
    const { searchSeedCatalog, getSeedSetDetail, lookupSeedByBarcode } = await import('/js/lib/seed-catalog.js');
    const page = await searchSeedCatalog({ limit: 500 });
    const hit = page.sets.find(row => row.barcodes?.length);
    if (!hit) return null;
    const match = await lookupSeedByBarcode(hit.barcodes[0]);
    const detail = await getSeedSetDetail(match.set_num);
    return { count: page.total, name: detail.set.name, offline: detail.set._seed, code: detail.set.barcodes.includes(hit.barcodes[0]) };
  });
  expect(result.count).toBeGreaterThan(25000);
  expect(result.name).toBeTruthy();
  expect(result.code).toBe(true);
  expect(result.offline).toBe(true);
});

test('resale scenarios respect copy costs, themes and price sources without writing a sale', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 800 });
  let releaseDigest;
  const delayed = new Promise(resolve => { releaseDigest = resolve; });
  await page.route('**/api/changes?*', async route => {
    await delayed;
    await route.fulfill({ json: { realized: { gain: 33, sales: 1, items: [] } } });
  });
  const items = [
    { ...SET, id: 1, quantity: 3, purchase_price: 350, condition: 'sealed', copy_groups: [
      { condition: 'sealed', quantity: 2, known: 1, paid: 700, value: 850, basis: 'sealed' },
      { condition: 'used_good', quantity: 1, known: 1, paid: 0, value: 400, basis: 'used_estimate' },
    ] },
    { id: 2, set_num: '1234-1', name: 'Museum', theme: 'Icons', market_value: 100, quantity: 1 },
  ];
  await page.route('**/api/collection', route => route.fulfill({ json: { items, total_value: 2650, count: 2 } }));
  await page.goto('/#/insights', { waitUntil: 'domcontentloaded' });
  const panel = page.locator('#resalePanel');
  await expect(panel.locator('[data-gap]').first()).toHaveAttribute('href', '#/set/75192-1/passport');
  await expect(panel.locator('[data-gap]').last()).toHaveAttribute('href', '#/set/1234-1/edit');
  await expect(page.locator('.insights-stats')).toContainText('+$550');
  const writes = [];
  page.on('request', req => {
    if (req.method() !== 'GET' && /\/api\/(collection|sales|copies)/.test(req.url())) writes.push(req.url());
  });
  await panel.locator('summary').click();
  const net = panel.locator('.resale-net b');
  const fee = panel.locator('[data-fee]');
  await expect(net).toHaveText('$2,200.00');
  await panel.locator('[data-theme-filter]').selectOption({ label: 'Star Wars' });
  await panel.locator('[data-include]').uncheck();
  await fee.fill('10');
  await panel.locator('[data-shipping]').fill('5,50');
  await expect(net).toHaveText('$1,519.00');
  await expect(panel.locator('.resale-gain b')).toHaveText('$59.50');
  await expect(panel.locator('.resale-break b')).toHaveText('$783.89');
  await page.locator('#rangePills [data-r="1M"]').click();
  releaseDigest();
  await expect(page.locator('.insights-stats')).toContainText('+$33');
  await expect(net).toBeVisible();
  await expect(fee).toHaveValue('10');
  await panel.locator('input[data-change]').press('Home');
  await expect(net).toHaveText('$754.00');
  await fee.fill('100');
  await expect(fee).toHaveAttribute('aria-invalid', 'true');
  await expect(net).toHaveCount(0);
  await panel.locator('[data-reset]').click();
  await expect(net).toHaveText('$2,200.00');
  expect(await panel.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  expect(writes).toEqual([]);
  await page.evaluate(() => window.dispatchEvent(new Event('bv:owner-changed')));
  await expect(panel).toHaveCount(0);
});
