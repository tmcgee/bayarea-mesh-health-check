import { expect, test } from '@playwright/test';

// Mirrors the shape /api/bootstrap sends for a keyed CARTO deployment. The
// share page renders the same coverage map component as the dashboard, so it
// needs the same map/site/observer fields even though nothing here is
// exercised by these tests beyond keeping the page from erroring out.
function shareBootstrap(cartoBasemapKey = 'test-carto-key', { explainerVideoUrl = '' } = {}) {
  const tileUrl = cartoBasemapKey
    ? `https://{s}.basemaps.cartocdn.com/rastertiles/dark_all/{z}/{x}/{y}{r}.png?key=${encodeURIComponent(cartoBasemapKey)}`
    : 'https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png';
  const map = {
    darkTileUrl: tileUrl,
    lightTileUrl: 'https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png',
    darkAttribution: '&copy; OpenStreetMap contributors &copy; CARTO',
    lightAttribution: '&copy; OpenStreetMap contributors',
    cartoBasemapKey,
    darkBasemapAvailable: Boolean(cartoBasemapKey),
    cartoKeyConfigured: Boolean(cartoBasemapKey),
  };
  return {
    map,
    site: {
      title: 'MeshCore Observer Coverage',
      eyebrow: 'MeshCore Observer Coverage',
      headline: 'Check your mesh reach.',
      description: 'Generate a test code, send it to the configured channel, and watch observer coverage build in real time.',
      version: '1.8.1+upstream.1.3.8',
      repoUrl: 'https://github.com/tmcgee/bayarea-mesh-health-check',
      changesUrl: 'https://github.com/tmcgee/bayarea-mesh-health-check/blob/main/CHANGES.md',
      explainerVideoUrl,
      map,
    },
    mqtt: { connected: false, broker: 'mqtt.example.test', topics: ['meshcore/BOS/#'] },
    testChannel: { name: 'health-check', hash: '99' },
    turnstile: { enabled: false, verified: true },
    defaultObserverSource: 'configured',
    defaultObserverKeys: [],
    defaultObservers: [],
    observerDirectory: [],
    activeObservers: [],
    observerStats: {
      activeCount: 0,
      windowSeconds: 900,
      configuredCount: 0,
      retentionSeconds: 0,
      topWindowDays: 7,
      topCount: 10,
      hashDisplayBytes: 1,
      distanceUnit: 'mi',
    },
    availableRegions: [],
    regionTree: [],
    results: { retentionSeconds: 604800 },
  };
}

// A session with nothing heard yet - the state a freshly shared code is in
// before any #health-check message has matched it.
function waitingSession(id = 'share-session', code = 'MHC-7F98BB') {
  const now = Date.now();
  return {
    id,
    code,
    instructions: `Send ${code} to #health-check`,
    status: 'active',
    createdAt: now,
    expiresAt: now + 600000,
    resultExpiresAt: now + 604800000,
    maxUses: 3,
    useCount: 0,
    usesRemaining: 3,
    expectedCount: 0,
    observedCount: 0,
    healthPercent: 0,
    healthLabel: 'WAITING',
    healthMeasured: false,
    expectedObserverSource: 'selected observers',
    expectedObservers: [],
    receipts: [],
  };
}

// A session that has already been heard, so the health card and receipts list
// inside the collapsed panel have real values to render, not just '--'.
function heardSession(id = 'share-session', code = 'MHC-7F98BB') {
  const now = Date.now();
  const observerA = {
    key: 'AF07FC2005E04D08DDA921E64985E62201BF974AE0B0E35084B804229ED11A2B',
    hash: 'AF',
    label: 'Smoke Observer 01',
    seen: true,
  };
  const observerB = {
    key: '01F0E86393494B0BE83E3D93BD528456DE39F389B9DCF802BC90B21F66EA88A6',
    hash: '01',
    label: 'Smoke Observer 02',
    seen: false,
  };
  return {
    id,
    code,
    instructions: `Send ${code} to #health-check`,
    status: 'complete',
    createdAt: now - 120000,
    matchedAt: now - 60000,
    expiresAt: now + 600000,
    resultExpiresAt: now + 604800000,
    maxUses: 3,
    useCount: 1,
    usesRemaining: 2,
    expectedCount: 2,
    observedCount: 1,
    healthPercent: 50,
    healthLabel: 'FAIR',
    healthMeasured: true,
    healthRated: true,
    repeaterCount: 1,
    longestPacketDistanceText: '2.1 mi',
    longestPacketDistanceSource: 'observer-span',
    messageHash: 'a1b2c3',
    sender: 'N6ABC',
    channelName: 'health-check',
    messageBody: 'MHC-7F98BB test transmission',
    expectedObserverSource: 'selected observers',
    expectedObservers: [observerA, observerB],
    receipts: [
      {
        observerKey: observerA.key,
        observerLabel: observerA.label,
        heard: true,
        distanceText: '2.1 mi',
      },
    ],
  };
}

async function mockShareRoutes(page, { session, cartoBasemapKey = 'test-carto-key', explainerVideoUrl = '' } = {}) {
  await page.addInitScript(() => {
    window.WebSocket = class {
      addEventListener() {}
      close() {}
    };
  });
  await page.route('**/api/bootstrap', (route) => route.fulfill({
    contentType: 'application/json',
    body: JSON.stringify(shareBootstrap(cartoBasemapKey, { explainerVideoUrl })),
  }));
  await page.route('**/api/sessions/share-session', (route) => route.fulfill({
    contentType: 'application/json',
    body: JSON.stringify(session),
  }));
  await page.route(/\/api\/region-boundaries(\?.*)?$/, (route) => route.fulfill({
    contentType: 'application/json',
    body: JSON.stringify({ type: 'FeatureCollection', features: [] }),
  }));
}

test('share page loads with the additional-info toggle collapsed and the copy button hidden', async ({ page }) => {
  await mockShareRoutes(page, { session: waitingSession() });
  await page.goto('/share/share-session');

  await expect(page).toHaveTitle(/Shared Result/i);
  await expect(page.locator('#session-code')).toHaveText('MHC-7F98BB');

  // The panels that carry the toggle live inside #additional-info and start
  // collapsed - same convention as the dashboard, just seeded via /share/:id
  // instead of a freshly created session.
  await expect(page.locator('#additional-info-label')).toHaveText('Show Additional Information');
  await expect(page.locator('#observer-reports')).not.toBeVisible();
  await expect(page.locator('#system-metrics')).not.toBeVisible();

  await page.locator('#additional-info-toggle').click();
  await expect(page.locator('#additional-info-label')).toHaveText('Hide Additional Information');
  await expect(page.locator('#observer-reports')).toBeVisible();
  await expect(page.locator('#system-metrics')).toBeVisible();

  // The copy-code button has no value on a read-only shared result - it stays
  // in the DOM (app.js binds a click listener to it unconditionally) but is
  // visually and functionally hidden via the page's own share-hidden rule.
  const copyButton = page.locator('#copy-session-code');
  await expect(copyButton).toBeAttached();
  await expect(copyButton).toBeHidden();
  await expect(page.getByRole('button', { name: 'Share this result' })).toBeVisible();
});

test('share page renders a heard session inside the collapsed section', async ({ page }) => {
  await mockShareRoutes(page, { session: heardSession() });
  await page.goto('/share/share-session');

  await expect(page.locator('#session-code')).toHaveText('MHC-7F98BB');
  await expect(page.locator('#health-label')).toHaveText('FAIR', { timeout: 10000 });
  await expect(page.locator('#observed-count')).toHaveText('1 / 2');
  await expect(page.locator('#sender-name')).toHaveText('N6ABC');
  await expect(page.locator('#message-preview')).toHaveText('MHC-7F98BB test transmission');

  // Observer Reports and System Telemetry are gated behind the toggle even
  // when the session already has data to show.
  await expect(page.locator('#observer-reports')).not.toBeVisible();
  await page.locator('#additional-info-toggle').click();
  await expect(page.locator('#observer-reports')).toBeVisible();
  await expect(page.getByText('Smoke Observer 01')).toBeVisible();
});

test('a receipt with no signal reading or airtime has empty bars', async ({ page }) => {
  const session = heardSession();
  const [receipt] = session.receipts;
  const [observerA, observerB] = session.expectedObservers;
  session.receipts = [
    { ...receipt, rssi: null, snr: null, duration: null },
    { ...receipt, observerKey: observerB.key, observerLabel: observerB.label, rssi: -90, snr: 0, duration: 1500 },
  ];
  session.observedCount = 2;
  await mockShareRoutes(page, { session });
  await page.goto('/share/share-session');
  await page.locator('#additional-info-toggle').click();

  const meters = (label) => page.locator('.receipt-card', { hasText: label }).locator('.receipt-meter')
    .evaluateAll((rows) => rows.map((row) => [
      row.querySelector('strong').textContent,
      row.querySelector('.meter-track span').getBoundingClientRect().width > 0,
    ]));
  await expect.poll(() => meters(observerA.label)).toEqual([['--', false], ['n/a', false]]);
  expect(await meters(observerB.label)).toEqual([['45%', true], ['1500 ms', true]]);
});

test('share page never shows the read/write session controls dashboard visitors get', async ({ page }) => {
  await mockShareRoutes(page, { session: waitingSession() });
  await page.goto('/share/share-session');

  await expect(page.locator('#session-code')).toContainText('MHC-', { timeout: 10000 });
  // A shared result is read-only: the "New Code" control ships in the markup
  // (app.js still queries it unconditionally) but stays CSS-hidden on this
  // page, unlike the dashboard where it is the primary action.
  await expect(page.locator('#new-session-button')).toHaveClass(/hidden/);
  await expect(page.locator('#new-session-button')).toBeHidden();
});

// A shared result is a historical record. Its code expired long before anyone
// followed the link, and counting that down - or striking it through as though
// something had gone wrong - would report a fault where there is none. The
// dashboard's code-lifetime treatment is suppressed here entirely.
test('share page shows no code countdown and never marks the shared code dead', async ({ page }) => {
  const expired = waitingSession();
  expired.expiresAt = Date.now() - 86400000;
  expired.usesRemaining = 0;
  expired.useCount = 3;
  await mockShareRoutes(page, { session: expired });
  await page.goto('/share/share-session');

  await expect(page.locator('#session-code')).toHaveText('MHC-7F98BB');
  const expiry = page.locator('#session-code-expiry');
  await expect(expiry).toBeAttached();
  await expect(expiry).toBeHidden();
  await expect(page.locator('#session-code')).not.toHaveClass(/is-dead/);
  await expect(page.locator('#session-code')).not.toHaveClass(/is-expiring/);
  await expect(page.locator('#session-instructions')).not.toContainText('no longer accepted');
  // The share page has its own label and the dashboard's states never touch it.
  await expect(page.locator('#session-code-label')).toHaveText('Result for');
  // Nor does the dead-code headline correction reach a saved result.
  await expect(page.locator('#health-label')).not.toHaveText('No result');
});

// A shared result is a permanent record and its copy controls are about the
// link, not about sending anything. The dashboard's dead-code rule must not
// reach across and switch them off.
// The share page follows the app page's order: the main action leads, the
// result is introduced in one line, and Share comes after the map.
test('share page leads with Run Your Own Check and puts Share after the map at 390px', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const session = waitingSession();
  session.shareUrl = 'https://healthcheck.example.test/share/share-session';
  await mockShareRoutes(page, { session });
  await page.goto('/share/share-session');
  await expect(page.locator('#session-code')).toHaveText('MHC-7F98BB', { timeout: 10000 });

  const ownCheck = page.locator('#start-own-check-link');
  await expect(page.locator('.dock-brand #share-primary-actions #start-own-check-link')).toBeVisible();
  // It carries an icon like the app's main buttons (a CSS mask on ::before).
  const ownCheckIcon = await ownCheck.evaluate((el) => {
    const before = getComputedStyle(el, '::before');
    return { width: before.width, mask: before.maskImage || before.webkitMaskImage };
  });
  expect(ownCheckIcon.width).toBe('16px');
  expect(ownCheckIcon.mask).toContain('data:image/svg+xml');
  await expect(page.locator('.dock-lede')).toBeHidden();
  // Light and Bay Area Mesh go to the footer, as on the app page (the mock
  // bootstrap configures no external link, so that one is only attached).
  await expect(page.locator('.site-footer #ui-theme-toggle')).toBeVisible();
  await expect(page.locator('.site-footer #external-link')).toBeAttached();

  // Exact match: the loading splash has a "Retained session" badge of its own.
  await expect(page.getByText('Shared Control', { exact: true })).toHaveCount(0);
  await expect(page.getByText('Retained Session', { exact: true })).toHaveCount(0);
  await expect(page.locator('#share-result-line')).toContainText('Result for');
  await expect(page.locator('#session-share-note')).toContainText('Link until');
  await expect(page.locator('#session-instructions')).toBeHidden();

  const share = page.getByRole('button', { name: 'Share this result' });
  await expect(share).toBeVisible();
  const mapTop = await page.locator('#coverage-map').evaluate((el) => el.getBoundingClientRect().top);
  const shareTop = await share.evaluate((el) => el.getBoundingClientRect().top);
  expect(shareTop).toBeGreaterThan(mapTop);

  // Widening puts the header back as it was.
  await page.setViewportSize({ width: 1280, height: 900 });
  await expect(page.locator('.dock-brand .control-utility-actions #start-own-check-link')).toBeVisible();
  await expect(page.locator('#share-primary-actions')).toBeHidden();
  await expect(page.locator('.dock-brand #ui-theme-toggle')).toBeVisible();
  await expect(ownCheck).toBeVisible();
  // The icon widens it past the app header's 172px column; nothing is cut off.
  const fits = await ownCheck.evaluate((el) => el.scrollWidth <= el.clientWidth + 1);
  expect(fits).toBe(true);
});

// The reader of a shared link is not the sender, and on a phone the Sender card
// sits in Message Details, so the heading says whose result it is.
test('share page heading names the sender once heard, and the generic line before', async ({ page }) => {
  await mockShareRoutes(page, { session: waitingSession() });
  await page.goto('/share/share-session');
  await expect(page.locator('#session-code')).toHaveText('MHC-7F98BB');
  await expect(page.locator('#hero-title')).toHaveText('Observer coverage someone shared with you.');

  await page.unroute('**/api/sessions/share-session');
  await mockShareRoutes(page, { session: heardSession() });
  await page.goto('/share/share-session');
  await expect(page.locator('#hero-title')).toHaveText('Observer coverage from N6ABC.', { timeout: 10000 });
});

// With no path distance the figure is the gap between the two farthest observers,
// not how far a packet went; the label says so. On a phone it is a top card and
// Sender moves to Message Details.
test('share page labels the observer-span fallback and leads with it on a phone', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await mockShareRoutes(page, { session: heardSession() });
  await page.goto('/share/share-session');
  await expect(page.locator('#health-label')).toHaveText('FAIR', { timeout: 10000 });
  await expect(page.locator('.health-pocket .health-pocket__stats > .metric-card .metric-label'))
    .toHaveText(['Sent', 'Observers Reached', 'Regions Reached', 'Farthest Observers']);
  await expect(page.locator('#longest-packet-distance')).toHaveText('2.1 mi apart');
  await expect(page.locator('#more-results-stats .metric-label'))
    .toHaveText(['Sender', 'Repeaters Found', 'Message Packet', 'Matched Message']);
});

test('share page shows Longest Packet without a suffix for a path distance', async ({ page }) => {
  const session = { ...heardSession(), longestPacketDistanceSource: 'path', longestPacketDistanceText: '14.2 mi' };
  await mockShareRoutes(page, { session });
  await page.goto('/share/share-session');
  await expect(page.locator('#health-label')).toHaveText('FAIR', { timeout: 10000 });
  await expect(page.locator('#longest-packet-label')).toHaveText('Longest Packet');
  await expect(page.locator('#longest-packet-distance')).toHaveText('14.2 mi');
});

test('share page drops the result line and says so when the shared result is gone', async ({ page }) => {
  await mockShareRoutes(page, { session: waitingSession() });
  await page.route('**/api/sessions/share-session', (route) => route.fulfill({
    status: 404,
    contentType: 'application/json',
    body: JSON.stringify({ error: 'Session not found' }),
  }));
  await page.goto('/share/share-session');

  await expect(page.locator('#session-instructions')).toHaveText('That shared result is no longer available.', { timeout: 10000 });
  await expect(page.locator('#share-result-line')).toBeHidden();
});

// The app's Status describes the code, which lives minutes; a shared link
// lasts a week, so it would nearly always read EXPIRED. The share page shows
// when the result was sent instead.
test('share page keeps trying when an older result cannot be read just now', async ({ page }) => {
  let down = true;
  await mockShareRoutes(page, { session: waitingSession() });
  await page.unroute('**/api/sessions/share-session');
  await page.route('**/api/sessions/share-session', (route) => route.fulfill({
    status: down ? 503 : 200,
    contentType: 'application/json',
    body: JSON.stringify(down ? { error: 'result_unavailable' } : waitingSession()),
  }));
  await page.goto('/share/share-session');
  await expect(page.locator('#session-instructions')).toHaveText("This result can't be loaded right now. Trying again.", { timeout: 10000 });
  await expect(page.locator('#mqtt-pill')).not.toHaveText('Shared link expired');
  down = false;
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await expect(page.locator('#share-result-line')).toBeVisible({ timeout: 10000 });
  await expect(page.locator('#session-instructions')).toBeHidden();
});

test('share page lists and maps an older result by its saved observers, not today\'s', async ({ page }) => {
  const [moved, gone, newcomer] = ['A', 'B', 'C'].map((letter) => letter.repeat(64));
  const observer = (key, label, lat) => ({
    key, label, name: label, hash: key.slice(0, 2), hashBytes: 1, lat, lon: -122, hasLocation: true, placePath: [],
  });
  const bootstrap = shareBootstrap();
  bootstrap.observerDirectory = [observer(moved, 'Moved Now', 40), observer(newcomer, 'Newcomer', 38)];
  const saved = [observer(moved, 'Moved Then', 38), observer(gone, 'Gone Since', 38.2)];
  await mockShareRoutes(page, {
    session: {
      ...waitingSession(),
      status: 'expired',
      savedObservers: saved,
      expectedObservers: saved.map(({ key, label, hash }) => ({ key, label, hash, seen: false })),
    },
  });
  await page.unroute('**/api/bootstrap');
  await page.route('**/api/bootstrap', (route) => route.fulfill({ contentType: 'application/json', body: JSON.stringify(bootstrap) }));
  await page.routeWebSocket(/.*/, () => {});
  await page.goto('/share/share-session');
  await expect(page.locator('#share-result-line')).toBeVisible();
  await expect(page.locator('.receipt-card')).toHaveCount(2);
  const text = await page.locator('body').evaluate((el) => el.textContent);
  expect(text).toContain('Moved Then');
  expect(text).toContain('Gone Since');
  expect(text).not.toContain('Moved Now');
  expect(text).not.toContain('Newcomer');
  await expect(page.locator('#coverage-map .leaflet-marker-icon')).toHaveCount(2);
});

test('share page says which saved observers were left out while their feed was down', async ({ page }) => {
  const [scored, left] = ['A', 'B'].map((letter) => letter.repeat(64));
  const observer = (key, label, lat) => ({
    key, label, name: label, hash: key.slice(0, 2), hashBytes: 1, lat, lon: -122, hasLocation: true, placePath: [],
  });
  const now = Date.now();
  await mockShareRoutes(page, {
    session: {
      ...waitingSession(),
      status: 'expired', matchedAt: now - 60000, observedCount: 1, expectedCount: 1,
      healthPercent: 100, healthMeasured: true, healthRated: true, healthLabel: 'VERY HEALTHY',
      savedObservers: [observer(scored, 'Scored Then', 38), observer(left, 'Left Out Then', 38.2)],
      expectedObservers: [{ key: scored, label: 'Scored Then', hash: 'AA', seen: true }],
      receipts: [{ observerKey: scored, observerLabel: 'Scored Then', observerHash: 'AA', firstSeenAt: now - 60000, lastSeenAt: now - 60000, count: 1, path: [] }],
      feedOutage: { down: ['SacMesh'], all: false, absent: false, observers: [{ key: left, label: 'Left Out Then', heard: false }] },
    },
  });
  await page.goto('/share/share-session');
  await expect(page.locator('#feed-outage-note')).toHaveText("The SacMesh feed was down when this was sent, so 1 observer isn't scored.");
  const card = page.locator('.receipt-card', { hasText: 'Left Out Then' });
  await expect(card.locator('.receipt-state')).toHaveText('Not scored: its feed was down');
});

test('share page shows when the result was sent, not the code status', async ({ page }) => {
  const sent = heardSession();
  sent.status = 'expired';
  sent.expiresAt = Date.now() - 86400000;
  sent.matchedAt = new Date(2026, 11, 7, 4, 53).getTime();
  await mockShareRoutes(page, { session: sent });
  await page.goto('/share/share-session');

  await expect(page.locator('#health-label')).toHaveText('FAIR', { timeout: 10000 });
  const card = page.locator('.metric-card', { has: page.locator('#session-status') });
  await expect(card.locator('.metric-label')).toHaveText('Sent');
  const expected = await page.evaluate((t) => new Date(t).toLocaleString([], {
    month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit',
  }), sent.matchedAt);
  await expect(page.locator('#session-status')).toHaveText(expected);
  await expect(page.locator('#session-status')).not.toHaveText(/expired/i);
});

test('share page shows -- for Sent when nothing was ever sent', async ({ page }) => {
  await mockShareRoutes(page, { session: waitingSession() });
  await page.goto('/share/share-session');
  await expect(page.locator('#session-code')).toHaveText('MHC-7F98BB', { timeout: 10000 });
  await expect(page.locator('#session-status')).toHaveText('--');
});

// A shared result whose code has expired is final; the page loads it once and
// stops refreshing (no 5 s poll, no socket). One still live keeps updating.
async function countShareRequests(page) {
  const counts = { bootstrap: 0, session: 0 };
  page.on('request', (request) => {
    const url = request.url();
    if (url.endsWith('/api/bootstrap')) counts.bootstrap += 1;
    if (url.includes('/api/sessions/share-session')) counts.session += 1;
  });
  await page.addInitScript(() => {
    window.__sockets = [];
    window.WebSocket = class {
      constructor() { this.closed = false; window.__sockets.push(this); }
      addEventListener() {}
      close() { this.closed = true; }
    };
  });
  return counts;
}

test('share page loads a finished result once and stops refreshing', async ({ page }) => {
  const done = heardSession();
  done.status = 'expired';
  done.expiresAt = Date.now() - 86400000;
  await mockShareRoutes(page, { session: done });
  const counts = await countShareRequests(page);
  await page.goto('/share/share-session');
  await expect(page.locator('#health-label')).toHaveText('FAIR', { timeout: 10000 });
  const before = { ...counts };
  await page.waitForTimeout(6500);
  expect(counts).toEqual(before);
  const open = await page.evaluate(() => window.__sockets.filter((s) => !s.closed).length);
  expect(open).toBe(0);
});

test('share page keeps refreshing a result whose code is still live', async ({ page }) => {
  const live = heardSession();
  live.status = 'active';
  await mockShareRoutes(page, { session: live });
  const counts = await countShareRequests(page);
  await page.goto('/share/share-session');
  await expect(page.locator('#health-label')).toHaveText('FAIR', { timeout: 10000 });
  const before = counts.session;
  await expect.poll(() => counts.session, { timeout: 8000 }).toBeGreaterThan(before);
  const open = await page.evaluate(() => window.__sockets.filter((s) => !s.closed).length);
  expect(open).toBe(1);
});

test('share page stops refreshing once the shared result is gone', async ({ page }) => {
  await mockShareRoutes(page, { session: waitingSession() });
  await page.route('**/api/sessions/share-session', (route) => route.fulfill({
    status: 404,
    contentType: 'application/json',
    body: JSON.stringify({ error: 'Session not found' }),
  }));
  const counts = await countShareRequests(page);
  await page.goto('/share/share-session');
  await expect(page.locator('#session-instructions')).toHaveText('That shared result is no longer available.', { timeout: 10000 });
  const before = { ...counts };
  await page.waitForTimeout(6500);
  expect(counts).toEqual(before);
});

test('share page keeps its copy controls usable for a long-dead shared code', async ({ page }) => {
  const expired = waitingSession();
  expired.expiresAt = Date.now() - 86400000;
  expired.usesRemaining = 0;
  expired.useCount = 3;
  // The share button is governed by whether there is a link to copy, never by
  // the code's liveness, so the session needs one for this to mean anything.
  expired.shareUrl = 'https://healthcheck.example.test/share/share-session';
  await mockShareRoutes(page, { session: expired });
  await page.goto('/share/share-session');

  await expect(page.locator('#session-code')).toHaveText('MHC-7F98BB');
  // The share link button is the one that matters here and it stays live.
  await expect(page.locator('#share-session')).toBeEnabled();
  // The dashboard's own copy button is hidden on this page rather than
  // repurposed, and the dead-code rule must not have touched it either.
  await expect(page.locator('#copy-session-code')).toBeHidden();
});

const EXPLAINER_URL = 'https://www.youtube.com/watch?v=abc123XYZ_-';

test('share page has no explainer link when none is configured', async ({ page }) => {
  await mockShareRoutes(page, { session: waitingSession() });
  await page.goto('/share/share-session');
  await expect(page.locator('#session-code')).toHaveText('MHC-7F98BB', { timeout: 10000 });
  await expect(page.locator('#explainer-video')).toBeHidden();
});

test('share page words the explainer link for a newcomer, under Run Your Own Check on a phone', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await mockShareRoutes(page, { session: waitingSession(), explainerVideoUrl: EXPLAINER_URL });
  await page.goto('/share/share-session');
  await expect(page.locator('#session-code')).toHaveText('MHC-7F98BB', { timeout: 10000 });

  const link = page.locator('#explainer-video-link');
  await expect(link).toBeVisible();
  await expect(link).toHaveText('New to MeshCore? Watch the explainer video');
  await expect(link).toHaveAttribute('href', EXPLAINER_URL);
  await expect(link).toHaveAttribute('target', '_blank');
  await expect(link).toHaveAttribute('rel', 'noopener noreferrer');
  const box = await link.boundingBox();
  expect(box.height).toBeGreaterThanOrEqual(44);
  const ownCheckBottom = await page.locator('#start-own-check-link')
    .evaluate((el) => el.getBoundingClientRect().bottom);
  expect(box.y).toBeGreaterThanOrEqual(ownCheckBottom);

  // Desktop: under the header sentence, beside nothing, still the same link.
  await page.setViewportSize({ width: 1280, height: 900 });
  await expect(link).toBeVisible();
  const ledeBottom = await page.locator('.dock-lede').evaluate((el) => el.getBoundingClientRect().bottom);
  const desktopBox = await link.boundingBox();
  expect(desktopBox.y).toBeGreaterThanOrEqual(ledeBottom - 1);
  const fits = await link.evaluate((el) => el.scrollWidth <= el.clientWidth + 1);
  expect(fits).toBe(true);
});

const PATH_ID_NOTE = "Sent with 1-byte path IDs, the MeshCore default. Many repeaters share the same ID, so most can't be named or mapped. The score is not affected.";

for (const { name, paths, shown } of [
  { name: '1-byte repeater hops', paths: [['24', '95', 'AF'], ['24', 'AF']], shown: true },
  { name: '2-byte repeater hops', paths: [['2401', '9502', 'AF07']], shown: false },
  { name: 'mixed widths', paths: [['24', 'AF'], ['2401', 'AF07']], shown: false },
  { name: 'no repeater hop', paths: [['AF']], shown: false },
  { name: 'no recorded path', paths: [[]], shown: false },
]) {
  test(`share page path ID note, ${name}: ${shown ? 'shown' : 'hidden'}`, async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const base = heardSession();
    const session = { ...base, receipts: paths.map((path) => ({ ...base.receipts[0], path })) };
    await mockShareRoutes(page, { session });
    await page.goto('/share/share-session');
    await expect(page.locator('#health-label')).toHaveText('FAIR', { timeout: 10000 });
    const note = page.locator('#path-id-note');
    if (!shown) {
      await expect(note).toBeHidden();
      return;
    }
    await expect(note).toBeVisible();
    await expect(note).toHaveText(PATH_ID_NOTE);
    const box = await note.boundingBox();
    expect(box.x + box.width).toBeLessThanOrEqual(390);
  });
}

test('share page notes sit under the ring and stats on desktop', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const base = heardSession();
  await mockShareRoutes(page, {
    session: {
      ...base,
      receipts: [{ ...base.receipts[0], path: ['24', 'AF'] }],
      extraReach: { observers: [{ key: 'EXTRA1', area: 'Reno' }] },
    },
  });
  await page.goto('/share/share-session');
  await expect(page.locator('#path-id-note')).toBeVisible({ timeout: 10000 });
  await expect(page.locator('#extra-reach-note')).toBeVisible();
  // The third note never shows with a graded result; reveal it for its layout.
  await page.locator('#health-note').evaluate((el) => {
    el.textContent = 'Not rated: this code cannot be scored.';
    el.classList.remove('hidden');
  });
  const ring = await page.locator('.score-ring').boundingBox();
  const stats = await page.locator('.health-pocket .health-pocket__stats').first().boundingBox();
  expect(stats.x).toBeGreaterThan(ring.x + ring.width - 1);
  for (const id of ['#health-note', '#extra-reach-note', '#path-id-note']) {
    const note = await page.locator(id).boundingBox();
    expect(note.y, id).toBeGreaterThanOrEqual(stats.y + stats.height);
  }
});
