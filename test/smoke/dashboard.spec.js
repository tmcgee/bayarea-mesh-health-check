import { expect, test } from '@playwright/test';

const MAP_TEST_KEYS = {
  target: '1111111111111111111111111111111111111111111111111111111111111111',
  outside: '2222222222222222222222222222222222222222222222222222222222222222',
  zero: '3333333333333333333333333333333333333333333333333333333333333333',
  neighbour: '4444444444444444444444444444444444444444444444444444444444444444',
};

function mapObserver(key, label, lat, lon, region, regionGroup = null) {
  return {
    key,
    hash: key.slice(0, 2),
    label,
    name: label,
    shortKey: `${key.slice(0, 6)}...${key.slice(-6)}`,
    lat,
    lon,
    hasLocation: true,
    region,
    regionGroup,
    isActive: true,
    isRetained: true,
    packetCount: 1,
  };
}

const CARTO_DARK_TEMPLATE = 'https://{s}.basemaps.cartocdn.com/rastertiles/dark_all/{z}/{x}/{y}{r}.png';
const OSM_TEMPLATE = 'https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png';

// The server decides the tile URLs and publishes them in site.map, so the mock
// mirrors what a keyed and a keyless deployment would each send.
function mapTiles(cartoBasemapKey = 'test-carto-key') {
  const keyed = cartoBasemapKey
    ? `${CARTO_DARK_TEMPLATE}?key=${encodeURIComponent(cartoBasemapKey)}`
    : OSM_TEMPLATE;
  return {
    darkTileUrl: keyed,
    lightTileUrl: OSM_TEMPLATE,
    darkAttribution: cartoBasemapKey
      ? '&copy; OpenStreetMap contributors &copy; CARTO'
      : '&copy; OpenStreetMap contributors',
    lightAttribution: '&copy; OpenStreetMap contributors',
    cartoBasemapKey,
    darkBasemapAvailable: Boolean(cartoBasemapKey),
    cartoKeyConfigured: Boolean(cartoBasemapKey),
  };
}

// Place codes in these mocks are the display names squashed to lowercase
// letters and digits, as MeshCore scope names are ("North Bay" -> northbay).
function placeCode(name) {
  return String(name).toLowerCase().replace(/[^a-z0-9]/g, '');
}

// The server's 1.2.0 placement, rebuilt from the test-friendly fields: an
// observer sits at the deepest of regionParent > regionGroup > region it has,
// and placePath runs from the top level down to it. An observer placed by its
// uplink code alone (regionInferred, no county) stops at its group. Without a
// regionGroup an observer is unplaced, which the older map tests rely on.
function observerPlaceNames(observer) {
  if (!observer.regionGroup) return [];
  return [observer.regionParent, observer.regionGroup, observer.region].filter(Boolean);
}

function withPlace(observer) {
  const placePath = observerPlaceNames(observer).map(placeCode);
  return { ...observer, place: placePath.at(-1) || null, placePath };
}

// Mirrors snapshot.regionTree: every place holding an observer and each of its
// ancestors, { code, name, parent, depth, count, inferredCount, children },
// sorted by depth then name. Located observers count at their place and above;
// inferred ones count as inferredCount at the same places.
function regionTree(observerDirectory, expand = []) {
  const nodes = new Map();
  observerDirectory.forEach((observer) => {
    const names = observerPlaceNames(observer);
    names.forEach((name, index) => {
      const code = placeCode(name);
      const parent = index > 0 ? placeCode(names[index - 1]) : null;
      if (!nodes.has(code)) {
        nodes.set(code, {
          code, name, parent, depth: index + 1, count: 0, inferredCount: 0, children: [],
          ...(expand.includes(code) ? { expand: true } : {}),
        });
        if (parent) nodes.get(parent).children.push(code);
      }
      const node = nodes.get(code);
      if (observer.regionInferred) node.inferredCount += 1;
      else node.count += 1;
    });
  });
  const byName = (left, right) => nodes.get(left).name.localeCompare(nodes.get(right).name);
  nodes.forEach((node) => node.children.sort(byName));
  return [...nodes.values()].sort((left, right) => left.depth - right.depth || left.name.localeCompare(right.name));
}

function mapBootstrap(observerDirectory, cartoBasemapKey = 'test-carto-key', { expand = [] } = {}) {
  return {
    map: mapTiles(cartoBasemapKey),
    site: {
      title: 'MeshCore Observer Coverage',
      eyebrow: 'MeshCore Observer Coverage',
      headline: 'Check your mesh reach.',
      description: 'Generate a test code, send it to the configured channel, and watch observer coverage build in real time.',
      version: '1.6.1+upstream.1.3.8',
      repoUrl: 'https://github.com/tmcgee/bayarea-mesh-health-check',
      changesUrl: 'https://github.com/tmcgee/bayarea-mesh-health-check/blob/main/CHANGES.md',
      map: mapTiles(cartoBasemapKey),
    },
    mqtt: { connected: false, broker: 'mqtt.example.test', topics: ['meshcore/BOS/#'] },
    testChannel: { name: 'health-check', hash: '99' },
    turnstile: { enabled: false, verified: true },
    defaultObserverSource: 'configured',
    defaultObserverKeys: observerDirectory.map((observer) => observer.key),
    defaultObservers: observerDirectory.map(withPlace),
    observerDirectory: observerDirectory.map(withPlace),
    activeObservers: observerDirectory.map(withPlace),
    observerStats: {
      activeCount: observerDirectory.length,
      windowSeconds: 900,
      configuredCount: observerDirectory.length,
      retentionSeconds: 0,
      topWindowDays: 7,
      topCount: 10,
      hashDisplayBytes: 1,
      distanceUnit: 'mi',
    },
    availableRegions: [...new Set(observerDirectory.map((observer) => observer.region).filter(Boolean))],
    regionTree: regionTree(observerDirectory, expand),
    results: { retentionSeconds: 604800 },
    // The real payload carries the server's clock, and the code-expiry
    // countdown measures against it rather than the browser's.
    serverTime: Date.now(),
  };
}

// A square outline shaped like a /api/region-boundaries feature: the place's
// code and name, its parent's code below the top level, and empty: true for an
// observer-less child the map draws in gray.
function boundaryFeature(name, west, south, east, north, parent = null, extra = {}) {
  return {
    type: 'Feature',
    properties: { code: placeCode(name), name, ...(parent ? { parent: placeCode(parent) } : {}), ...extra },
    geometry: {
      type: 'MultiPolygon',
      coordinates: [[[
        [west, south],
        [east, south],
        [east, north],
        [west, north],
        [west, south],
      ]]],
    },
  };
}

// The server answers ?parent=CODE with that place's children, ?parent= with
// the top level, and no parameter (and /api/region-locator) with every level.
async function routeRegionOutlines(page, features, { mapDetail = true } = {}) {
  const byCode = new Map((features || []).map((feature) => [feature.properties.code, feature]));
  const depth = (feature) => (feature?.properties.parent ? 1 + depth(byCode.get(feature.properties.parent)) : 1);
  const all = (features || []).map((feature) => ({
    ...feature,
    properties: { parent: null, depth: depth(feature), ...feature.properties },
  }));
  const collection = (list) => JSON.stringify({ type: 'FeatureCollection', features: list });
  // ?code= is the zoomed-in map asking for full detail. The mock's full copy
  // has one extra vertex (a notch midway along the first edge), so a swap from
  // the coarse rectangle shows in the drawn path.
  const fullDetail = (feature) => {
    const ring = feature.geometry.coordinates[0][0];
    const [a, b] = ring;
    const notch = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2 + 0.01];
    return { ...feature, geometry: { type: 'MultiPolygon', coordinates: [[[a, notch, ...ring.slice(1)]]] } };
  };
  await page.route(/\/api\/region-boundaries(\?.*)?$/, (route) => {
    const params = new URL(route.request().url()).searchParams;
    if (params.has('code')) {
      // mapDetail: false keeps the map coarse, so the locator's own fetch shows.
      if (!mapDetail) return route.fulfill({ status: 503, body: '' });
      const codes = new Set(params.get('code').split(','));
      return route.fulfill({ contentType: 'application/json', body: collection(all.filter((feature) => codes.has(feature.properties.code)).map(fullDetail)) });
    }
    const parent = params.get('parent');
    const parents = new Set(parent == null ? [] : parent.split(','));
    const list = parent == null
      ? all
      : all.filter((feature) => parents.has(feature.properties.parent || '') && !(!feature.properties.parent && feature.properties.empty));
    return route.fulfill({ contentType: 'application/json', body: collection(list) });
  });
  // The locator loads every level coarse, then ?code= for the places whose
  // edge passes near the point (full detail, notched as above).
  await page.route(/\/api\/region-locator(\?.*)?$/, (route) => {
    const params = new URL(route.request().url()).searchParams;
    if (params.has('code')) {
      const codes = new Set(params.get('code').split(','));
      return route.fulfill({ contentType: 'application/json', body: collection(all.filter((feature) => codes.has(feature.properties.code)).map(fullDetail)) });
    }
    return route.fulfill({ contentType: 'application/json', body: collection(all) });
  });
}

function mapSession(expectedObservers, seenKeys = [], receipts = []) {
  const seen = new Set(seenKeys);
  const now = Date.now();
  return {
    id: 'map-session',
    code: 'MHC-MAP123',
    instructions: 'Send MHC-MAP123 to #health-check',
    status: 'active',
    createdAt: now,
    expiresAt: now + 600000,
    resultExpiresAt: now + 604800000,
    maxUses: 3,
    useCount: 0,
    usesRemaining: 3,
    expectedCount: expectedObservers.length,
    observedCount: 0,
    healthPercent: 0,
    healthLabel: 'POOR',
    expectedObserverSource: 'selected observers',
    expectedObservers: expectedObservers.map((observer) => ({
      key: observer.key,
      hash: observer.hash,
      label: observer.label,
      seen: seen.has(observer.key),
    })),
    receipts,
  };
}

async function openMockMapSession(
  page,
  observerDirectory,
  expectedObservers,
  cartoBasemapKey = 'test-carto-key',
  {
    seenKeys = [], boundaries = null, receipts = [], session = {}, path = '/share/map-session', expand = [], mapDetail = true,
  } = {},
) {
  await page.addInitScript(() => {
    window.WebSocket = class {
      addEventListener() {}
      close() {}
    };
  });
  await page.route('**/api/bootstrap', (route) => route.fulfill({
    contentType: 'application/json',
    body: JSON.stringify(mapBootstrap(observerDirectory, cartoBasemapKey, { expand })),
  }));
  await page.route('**/api/sessions/map-session', (route) => route.fulfill({
    contentType: 'application/json',
    body: JSON.stringify({ ...mapSession(expectedObservers, seenKeys, receipts), ...session }),
  }));
  await routeRegionOutlines(page, boundaries, { mapDetail });
  await page.goto(path);
}

// At phone widths the region chips fold into one summary chip (1.4.0 draft).
// Opens it if it is showing and closed; does nothing on desktop.
async function openRegions(page) {
  const summary = page.locator('#region-filter .region-btn--summary');
  if (await summary.isVisible() && (await summary.getAttribute('aria-expanded')) === 'false') {
    await summary.click();
  }
}

test('dashboard loads and creates a session code', async ({ page }) => {
  await page.goto('/app');

  await expect(page).toHaveTitle(/MeshCore Observer Coverage/i);
  await expect(page.getByText('MeshCore Observer Coverage')).toBeVisible();
  await expect(page.getByRole('button', { name: 'New Code' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'tmcgee/bayarea-mesh-health-check' })).toBeVisible();
  await expect(page.locator('#session-code')).toContainText('MHC-', { timeout: 10000 });
  await expect(page.getByRole('button', { name: 'Copy' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Coverage Map' })).toBeVisible();
  await expect(page.getByText('Where the observers are')).toHaveCount(0);
  await expect(page.locator('#map-observer-note')).toContainText('mapped observers reached.');
  await expect(page.locator('#observer-map')).toBeVisible();

  // The observers and reports panels moved inside the collapsed "Show
  // Additional Information" section. The coverage map deliberately stays
  // outside it, so it is visible above without any interaction.
  await expect(page.locator('#observer-reports')).not.toBeVisible();
  await expect(page.locator('#additional-info-label')).toHaveText('Show Additional Information');
  await page.locator('#additional-info-toggle').click();
  await expect(page.locator('#additional-info-label')).toHaveText('Hide Additional Information');
  await expect(page.getByText('Observer Reports')).toBeVisible();
  await expect(page.getByText('Heard and not heard')).toBeVisible();

  // The roster is the list now, so a session that has heard nothing yet shows
  // one not-heard row per rostered observer instead of the old "No observer
  // reports yet." empty state. That string only survives for the no-session
  // case. The counts come from the two observers this project pins.
  await expect(page.locator('#receipts-empty')).toBeHidden();
  await expect(page.locator('#receipts .receipt-card--quiet')).toHaveCount(2);
  await expect(page.locator('#observer-allowlist-note')).toHaveText('2 observers.');
  await expect(page.locator('#receipts-filter .region-btn')).toHaveCount(3);
});

test('the steps carry counter markers and every control wears one coat', async ({ page }) => {
  await page.goto('/app');
  await expect(page.locator('#session-code')).toContainText('MHC-', { timeout: 10000 });

  // The numbering is drawn by a CSS counter, so the copy must not repeat it.
  const steps = page.locator('.session-step');
  await expect(steps).toHaveCount(3);
  for (const text of await steps.allInnerTexts()) {
    expect(text).not.toMatch(/Step \d/);
  }
  const markers = await page.evaluate(() =>
    [...document.querySelectorAll('.session-step')].map((el) => {
      const before = getComputedStyle(el, '::before');
      return { content: before.content, radius: before.borderRadius, colour: before.color };
    }));
  expect(markers.map((m) => m.content)).toEqual(['counter(session-step)', 'counter(session-step)', 'counter(session-step)']);
  markers.forEach((m) => expect(m.radius).toBe('999px'));

  // The channel in step 1 and the code in step 2 are the two things a visitor
  // has to carry to another app, so both are emphasised.
  // The channel name comes from the deployment's own config, so match the shape
  // and the panel's own copy of it rather than pinning the Bay Area value.
  await expect(page.locator('#session-step-channel')).toHaveText(/^#\S+$/);
  const channel = await page.locator('#session-step-channel').innerText();
  await expect(page.locator('#channel-name')).toHaveText(channel);
  const code = await page.locator('#session-code').innerText();
  await expect(page.locator('#session-instructions strong')).toHaveText(code);
  await expect(page.locator('#session-instructions')).toHaveText(`Send the code ${code} as a message in the ${channel} channel.`);

  // Nothing is filled in until a message lands.
  await expect(page.locator('#session-status')).toHaveText('--');
  await expect(page.locator('#session-hash')).toHaveText('--');
  await expect(page.locator('#sender-name')).toHaveText('--');

  // One button style across the page: the New Code treatment won. The header
  // utilities keep their smaller padding on purpose - it is the paint that has
  // to match, not the footprint.
  const paint = await page.evaluate(() =>
    ['#new-session-button', '#copy-session-code', '#share-session', '#ui-theme-toggle'].map((sel) => {
      const cs = getComputedStyle(document.querySelector(sel));
      return `${cs.backgroundImage}|${cs.color}|${cs.fontWeight}|${cs.borderRadius}`;
    }));
  expect(new Set(paint).size).toBe(1);

  const box = await page.evaluate(() =>
    ['#new-session-button', '#copy-session-code', '#share-session'].map(
      (sel) => getComputedStyle(document.querySelector(sel)).padding));
  expect(new Set(box).size).toBe(1);
});

test('share button uses the browser share API with the retained share link', async ({ page }) => {
  await page.addInitScript(() => {
    window.__shareCalls = [];
    navigator.share = async (payload) => {
      window.__shareCalls.push(payload);
    };
  });

  await page.goto('/app');
  await expect(page.locator('#session-code')).toContainText('MHC-', { timeout: 10000 });

  await page.getByRole('button', { name: 'Share' }).click();
  await expect(page.getByRole('button', { name: 'Shared' })).toBeVisible();

  const shareCalls = await page.evaluate(() => window.__shareCalls);
  expect(shareCalls).toHaveLength(1);
  expect(shareCalls[0].text).toBeUndefined();
  expect(shareCalls[0].url).toMatch(/^http:\/\/127\.0\.0\.1:3091\/share\/[0-9a-f-]+$/i);
});

// Sharing belongs after the result it offers to share. It used to sit inside the
// Three Easy Steps sequence, above the code, inviting the reader to share results
// that did not exist yet.
test('sharing sits between the coverage map and the collapsed section', async ({ page }) => {
  await page.goto('/app');
  await expect(page.locator('#session-code')).toContainText('MHC-', { timeout: 10000 });

  const positions = await page.evaluate(() => {
    const top = (selector) => {
      const el = document.querySelector(selector);
      return el ? el.getBoundingClientRect().top + window.scrollY : null;
    };
    return {
      map: top('#coverage-map'),
      share: top('.share-panel'),
      toggle: top('#additional-info-toggle'),
      strandedInSequence: Boolean(document.querySelector('.session-sequence .session-share-invite')),
      buttonInPanel: Boolean(document.querySelector('.share-panel #share-session')),
      noteInPanel: Boolean(document.querySelector('.share-panel #session-share-note')),
    };
  });

  expect(positions.strandedInSequence).toBe(false);
  expect(positions.buttonInPanel).toBe(true);
  expect(positions.noteInPanel).toBe(true);
  expect(positions.map).toBeLessThan(positions.share);
  expect(positions.share).toBeLessThan(positions.toggle);

  // Its own panel now, so the divider rule it used to carry inside the sequence
  // would draw across the full page width for no reason.
  const invite = page.locator('.share-panel .session-share-invite');
  await expect(invite).toHaveCSS('border-top-width', '0px');
});

test('the merged report list is read-only and the code survives opening it', async ({ page }) => {
  await page.goto('/app');

  const sessionCode = page.locator('#session-code');
  await expect(sessionCode).toContainText('MHC-', { timeout: 10000 });
  const initialCode = await sessionCode.textContent();

  await page.locator('#additional-info-toggle').click();
  await expect(page.locator('#observer-reports')).toBeVisible();

  // The standalone Observers panel is gone; its roster is now the tail of this
  // list. There were never any per-observer checkboxes to change here, so
  // opening the section must not mint a new code. What is left is a read-only
  // list plus the heard filter and the roster note.
  await expect(page.locator('#observer-reports input[type="checkbox"]')).toHaveCount(0);
  await expect(page.locator('#observer-allowlist-note')).toContainText('observers');

  await page.waitForTimeout(500);
  await expect(sessionCode).toHaveText(initialCode || '');
});

// The roster note has three branches and this is the least-exercised one: it runs
// only when no roster is configured AND nothing was heard in the active window,
// so the scoring set came from the 7-day ranking instead of live activity. It has
// to say that it is the scoring set, not just recite the ranking rule.
test('roster note explains a target picked by 7-day ranking', async ({ page }) => {
  const directory = Array.from({ length: 10 }, (unused, index) => mapObserver(
    `!top${index}`,
    `Top Observer ${index}`,
    37.8 + index * 0.01,
    -122.27,
    'East Bay',
  ));

  await page.addInitScript(() => {
    window.WebSocket = class {
      addEventListener() {}
      close() {}
    };
  });
  await page.route('**/api/bootstrap', (route) => {
    const payload = mapBootstrap(directory);
    payload.defaultObserverSource = 'top-window';
    payload.observerStats.configuredCount = 0;
    payload.observerStats.activeCount = 0;
    payload.observerStats.topCount = 10;
    payload.observerStats.topWindowDays = 7;
    return route.fulfill({ contentType: 'application/json', body: JSON.stringify(payload) });
  });

  await page.goto('/app');
  await page.locator('#additional-info-toggle').click();

  const note = page.locator('#observer-allowlist-note');
  await expect(note).toHaveText('Scored against the 10 observers most active over the last 7 days.');
  await expect(note).not.toContainText('Top 10');
});

test('coverage map only plots observers targeted by the selected region', async ({ page }) => {
  const target = mapObserver(MAP_TEST_KEYS.target, 'Target Observer', 42.3601, -71.0589, 'BOS');
  const outside = mapObserver(MAP_TEST_KEYS.outside, 'Outside Observer', 48.8566, 2.3522, 'CDG');

  await openMockMapSession(page, [target, outside], [target]);

  await expect(page.locator('#map-observer-note')).toHaveText('0/1 mapped observers reached.');
  await expect(page.locator('#observer-map .leaflet-marker-icon')).toHaveCount(1);
});

test('not-scored observers carry one visible explanation line, not just a tooltip', async ({ page }) => {
  // A tooltip never shows on a phone, so the reason lives in the list (1.1.0).
  const target = mapObserver(MAP_TEST_KEYS.target, 'Target Observer', 42.3601, -71.0589, 'BOS');
  const late = mapObserver(MAP_TEST_KEYS.outside, 'Late Observer', 42.4, -71.1, 'BOS');
  await page.setViewportSize({ width: 390, height: 844 });
  await openMockMapSession(page, [target, late], [target], 'test-carto-key', { seenKeys: [MAP_TEST_KEYS.target] });
  await page.locator('#additional-info-toggle').click();

  const notes = page.locator('#receipts .receipts-unscored-note');
  await expect(notes).toHaveCount(1);
  await expect(notes).toBeVisible();
  await expect(notes).toHaveText('Not scored: these observers were not active when this test started, so they do not count toward its score.');
  // It sits directly before the first not-scored card, after the scored ones.
  const order = await page.evaluate(() => [...document.querySelectorAll('#receipts > *')]
    .map((el) => (el.classList.contains('receipts-unscored-note') ? 'note' : el.querySelector('.receipt-state')?.textContent.trim() || '')));
  expect(order.indexOf('note')).toBe(order.indexOf('Not scored') - 1);
  expect(order.indexOf('note')).toBeGreaterThan(0);
  const box = await notes.boundingBox();
  expect(box.width).toBeLessThanOrEqual(390);
});

test('extra reach: a Las Vegas receipt is listed and explained, and quiet ones are left out', async ({ page }) => {
  const target = mapObserver(MAP_TEST_KEYS.target, 'Target Observer', 42.3601, -71.0589, 'BOS');
  const extra = (key, label) => ({
    ...mapObserver(key, label, null, null, null),
    hasLocation: false,
    uplinkCode: 'LAS',
    extraReach: true,
    extraReachLabel: 'Las Vegas',
  });
  const vegas = extra('34945E9CDD2680CD8F2B760211271A9C2E99289A70872B5B224DC616BE357048', 'Pahrump obs');
  const quiet = extra('B8AE4893BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB', 'Quiet Vegas');
  const now = Date.now();
  const receipts = [
    pathReceipt(target, [{ hash: '1111', label: target.label, key: target.key, lat: 42.36, lon: -71.06 }], now - 5000),
    {
      ...pathReceipt(vegas, [{ hash: '3434', label: vegas.label, key: vegas.key }], now - 3000),
      extraReach: true,
      extraReachLabel: 'Las Vegas',
    },
  ];
  await page.setViewportSize({ width: 390, height: 844 });
  await openMockMapSession(page, [target, vegas, quiet], [target], 'test-carto-key', {
    seenKeys: [target.key],
    receipts,
    session: {
      matchedAt: now - 5000,
      useCount: 1,
      observedCount: 1,
      expectedCount: 1,
      healthPercent: 100,
      healthLabel: 'VERY HEALTHY',
      extraReach: { count: 1, observers: [{ key: vegas.key, label: vegas.label, area: 'Las Vegas' }] },
    },
  });

  const scoreNote = page.locator('#extra-reach-note');
  await expect(scoreNote).toBeVisible();
  await expect(scoreNote).toHaveText('Also heard by 1 observer in Las Vegas, outside the scored area. Not counted in the score.');
  await expect(page.locator('#observed-count')).toHaveText('1 / 1');

  await page.locator('#additional-info-toggle').click();
  const card = (label) => page.locator('#receipts .receipt-card', { hasText: label });
  await expect(card('Pahrump obs').locator('.receipt-state')).toHaveText(/Heard outside area$/);
  await expect(card('Pahrump obs').locator('.observer-detail')).toContainText('Las Vegas via LAS');
  await expect(card('Quiet Vegas')).toHaveCount(0);
  const note = page.locator('#receipts .receipts-extra-note');
  await expect(note).toHaveCount(1);
  await expect(note).toHaveText('Heard outside area. These receipts do not count toward the score.');
  // Scored cards first, then the note, then the extra-reach card.
  const order = await page.evaluate(() => [...document.querySelectorAll('#receipts > *')]
    .map((el) => (el.classList.contains('receipts-extra-note') ? 'note' : el.querySelector('.receipt-title')?.textContent.trim() || '')));
  expect(order).toEqual(['Target Observer', 'note', 'Pahrump obs']);
  for (const box of [await note.boundingBox(), await scoreNote.boundingBox()]) {
    expect(box.width).toBeLessThanOrEqual(390);
  }
});

test('extra reach: Las Vegas and Reno receipts are named together beside the score', async ({ page }) => {
  const target = mapObserver(MAP_TEST_KEYS.target, 'Target Observer', 42.3601, -71.0589, 'BOS');
  const extra = (key, label, code, area) => ({
    ...mapObserver(key, label, null, null, null),
    hasLocation: false,
    uplinkCode: code,
    extraReach: true,
    extraReachLabel: area,
  });
  const vegas = extra('34945E9CDD2680CD8F2B760211271A9C2E99289A70872B5B224DC616BE357048', 'Pahrump obs', 'LAS', 'Las Vegas');
  const reno = extra('3BA7DBF8CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC', 'SS-Observer', 'RNO', 'Reno');
  const now = Date.now();
  const receipts = [
    pathReceipt(target, [{ hash: '1111', label: target.label, key: target.key, lat: 42.36, lon: -71.06 }], now - 5000),
    { ...pathReceipt(reno, [{ hash: '3b3b', label: reno.label, key: reno.key }], now - 4000), extraReach: true, extraReachLabel: 'Reno' },
    { ...pathReceipt(vegas, [{ hash: '3434', label: vegas.label, key: vegas.key }], now - 3000), extraReach: true, extraReachLabel: 'Las Vegas' },
  ];
  await page.setViewportSize({ width: 390, height: 844 });
  await openMockMapSession(page, [target, vegas, reno], [target], 'test-carto-key', {
    seenKeys: [target.key],
    receipts,
    session: {
      matchedAt: now - 5000,
      useCount: 1,
      observedCount: 1,
      expectedCount: 1,
      healthPercent: 100,
      healthLabel: 'VERY HEALTHY',
      extraReach: {
        count: 2,
        observers: [
          { key: reno.key, label: reno.label, area: 'Reno' },
          { key: vegas.key, label: vegas.label, area: 'Las Vegas' },
        ],
      },
    },
  });

  await expect(page.locator('#extra-reach-note')).toHaveText('Also heard by 2 observers in Reno and Las Vegas, outside the scored area. Not counted in the score.');
  await expect(page.locator('#observed-count')).toHaveText('1 / 1');
  await page.locator('#additional-info-toggle').click();
  const card = (label) => page.locator('#receipts .receipt-card', { hasText: label });
  await expect(card('SS-Observer').locator('.observer-detail')).toContainText('Reno via RNO');
  await expect(card('SS-Observer').locator('.receipt-state')).toHaveText(/Heard outside area$/);
  await expect(page.locator('#receipts .receipts-extra-note')).toHaveCount(1);
});

test('map markers are 16px heard, 15px not heard, in a 24px tap target; heard draw on top and flash once', async ({ page }) => {
  const turning = mapObserver(MAP_TEST_KEYS.target, 'Turning Observer', 42.3601, -71.0589, 'BOS');
  const already = mapObserver(MAP_TEST_KEYS.outside, 'Already Heard', 42.45, -71.2, 'BOS');
  const now = Date.now();
  await page.setViewportSize({ width: 390, height: 844 });
  const state = { seen: [already.key] };
  await openMockMapSession(page, [turning, already], [turning, already], 'test-carto-key', {
    seenKeys: [already.key],
    receipts: [pathReceipt(already, [{ hash: '2222', label: already.label, key: already.key, lat: 42.45, lon: -71.2 }], now - 5000)],
    session: { matchedAt: now - 5000, useCount: 1, observedCount: 1, expectedCount: 2, healthPercent: 50 },
  });
  // Later polls answer from state, so the test can turn one marker heard.
  await page.route('**/api/sessions/map-session', (route) => route.fulfill({
    contentType: 'application/json',
    body: JSON.stringify({
      ...mapSession([turning, already], state.seen, state.seen.map((key, i) => {
        const o = key === turning.key ? turning : already;
        return pathReceipt(o, [{ hash: i ? '1111' : '2222', label: o.label, key: o.key, lat: o.lat, lon: o.lon }], now - 5000 + i * 1000);
      })),
      matchedAt: now - 5000,
      useCount: 1,
      observedCount: state.seen.length,
      expectedCount: 2,
    }),
  }));

  await expect(page.locator('#observer-map .observer-map-icon')).toHaveCount(2);
  const markerInfo = () => page.locator('#observer-map .observer-map-icon').evaluateAll((els) => els.map((el) => {
    // Layout widths, so the heard flash (a transform) can't skew them.
    return {
      seen: el.classList.contains('seen'),
      shell: el.parentElement.offsetWidth,
      dot: el.offsetWidth,
      z: Number(el.parentElement.style.zIndex),
    };
  }));
  const first = await markerInfo();
  const heard = first.find((m) => m.seen);
  const missed = first.find((m) => !m.seen);
  expect([heard.shell, heard.dot]).toEqual([24, 16]);
  expect([missed.shell, missed.dot]).toEqual([24, 15]);
  // Heard draws above not heard whatever the latitude (Leaflet stacks by y).
  expect(heard.z).toBeGreaterThan(missed.z + 50000);
  // First draw never flashes, heard or not.
  await expect(page.locator('#observer-map .observer-map-icon.just-heard')).toHaveCount(0);
  await expect(page.locator('#observer-map .observer-map-icon.seen')).toHaveCount(1);

  state.seen = [already.key, turning.key];
  await expect(page.locator('#observer-map .observer-map-icon.seen')).toHaveCount(2, { timeout: 12000 });
  // Only the marker that changed carries the flash.
  await expect(page.locator('#observer-map .observer-map-icon.just-heard')).toHaveCount(1);
  // The marker that turned heard rose to the top layer with it.
  await expect.poll(async () => (await markerInfo()).every((m) => m.seen && m.dot === 16 && m.z > 50000)).toBe(true);
});

// The 5 s poll must swallow a failed refresh: an outage or a bad response
// used to surface as an unhandled rejection on every tick. The next tick
// still runs, and the page picks up again once the server answers.
test('a failed 5 s refresh is not an unhandled rejection, and the next poll recovers', async ({ page }) => {
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.addInitScript(() => {
    window.WebSocket = class {
      addEventListener() {}
      close() {}
    };
  });
  let failing = false;
  let failed = 0;
  let served = 0;
  await page.route('**/api/bootstrap', (route) => {
    if (failing) {
      failed += 1;
      return route.abort('connectionrefused');
    }
    served += 1;
    return route.fulfill({ contentType: 'application/json', body: JSON.stringify(mapBootstrap([])) });
  });
  await page.goto('/app');
  await expect.poll(() => served).toBeGreaterThan(0);
  failing = true;
  await expect.poll(() => failed, { timeout: 15000 }).toBeGreaterThanOrEqual(2);
  failing = false;
  const before = served;
  await expect.poll(() => served, { timeout: 10000 }).toBeGreaterThan(before);
  expect(errors).toEqual([]);
});

// Same rule for a snapshot pushed over the WebSocket: if refreshing the
// tracked checks fails, that is not an unhandled rejection, and the next
// snapshot refreshes them again.
test('a failed check refresh after a WebSocket snapshot is not an unhandled rejection', async ({ page }) => {
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.addInitScript(() => {
    window.__wsListeners = [];
    window.WebSocket = class {
      addEventListener(type, listener) {
        if (type === 'message') window.__wsListeners.push(listener);
      }
      close() {}
    };
    sessionStorage.setItem('mesh-health-check-session-id', 'life-session');
    sessionStorage.setItem('mesh-health-check-session-history', JSON.stringify(['life-session']));
  });
  let failing = false;
  let failed = 0;
  let served = 0;
  await page.route('**/api/bootstrap', (route) => route.fulfill({
    contentType: 'application/json',
    body: JSON.stringify(mapBootstrap([])),
  }));
  await page.route('**/api/sessions/*', (route) => {
    if (failing) {
      failed += 1;
      return route.abort('connectionrefused');
    }
    served += 1;
    return route.fulfill({
      contentType: 'application/json',
      body: JSON.stringify(lifeSession({ id: 'life-session', code: 'MHC-LIFE01' })),
    });
  });
  await page.goto('/app');
  await expect(page.locator('#session-code')).toHaveText('MHC-LIFE01');
  await page.waitForFunction(() => window.__wsListeners.length > 0);
  const pushSnapshot = (snapshot) => page.evaluate((data) => {
    for (const listener of window.__wsListeners) {
      listener({ data: JSON.stringify({ type: 'snapshot', data }) });
    }
  }, snapshot);
  failing = true;
  const failedBefore = failed;
  await pushSnapshot(mapBootstrap([]));
  await expect.poll(() => failed).toBeGreaterThan(failedBefore);
  // Let the rejected promise settle, then make sure nothing escaped.
  await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 200)));
  failing = false;
  const servedBefore = served;
  await pushSnapshot(mapBootstrap([]));
  await expect.poll(() => served).toBeGreaterThan(servedBefore);
  await expect(page.locator('#session-code')).toHaveText('MHC-LIFE01');
  expect(errors).toEqual([]);
});

test('the map has a full screen button top right, and falls back to filling the window without the Fullscreen API', async ({ page }) => {
  // iPhone Safari has no element Fullscreen API; remove it to test the fallback.
  await page.addInitScript(() => {
    Element.prototype.requestFullscreen = undefined;
    Element.prototype.webkitRequestFullscreen = undefined;
  });
  const one = mapObserver(MAP_TEST_KEYS.target, 'One Observer', 42.3601, -71.0589, 'BOS');
  await page.setViewportSize({ width: 390, height: 844 });
  await openMockMapSession(page, [one], [one], 'test-carto-key', {
    seenKeys: [one.key],
    session: { matchedAt: Date.now() - 5000, useCount: 1, observedCount: 1, expectedCount: 1, healthPercent: 100 },
  });

  const map = page.locator('#observer-map');
  const enter = page.getByRole('button', { name: 'Full screen map' });
  await expect(page.locator('#observer-map .leaflet-top.leaflet-right #map-fullscreen-control')).toHaveCount(1);
  await expect(enter).toBeVisible();
  // Use map center is a pin now, not the corner brackets.
  await expect(page.locator('[data-locate="center"] svg path')).toHaveAttribute('d', /^M12 21s/);

  const urlBefore = page.url();
  await enter.click();
  const exit = page.getByRole('button', { name: 'Exit full screen' });
  await expect(exit).toHaveAttribute('aria-pressed', 'true');
  await expect(map).toHaveClass(/observer-map--expanded/);
  const box = await map.boundingBox();
  expect([Math.round(box.x), Math.round(box.y), Math.round(box.width), Math.round(box.height)]).toEqual([0, 0, 390, 844]);
  expect(page.url()).toBe(urlBefore);

  // Escape closes it.
  await page.keyboard.press('Escape');
  await expect(map).not.toHaveClass(/observer-map--expanded/);
  await expect(enter).toHaveAttribute('aria-pressed', 'false');

  // So does the back gesture, without leaving the page.
  await enter.click();
  await expect(map).toHaveClass(/observer-map--expanded/);
  await page.goBack();
  await expect(map).not.toHaveClass(/observer-map--expanded/);
  expect(page.url()).toBe(urlBefore);

  // And the button.
  await enter.click();
  await exit.click();
  await expect(map).not.toHaveClass(/observer-map--expanded/);
  expect(page.url()).toBe(urlBefore);
});

test('the Heard / Not heard filter sits above the map and filters its markers without moving the frame', async ({ page }) => {
  const heard = mapObserver(MAP_TEST_KEYS.target, 'Heard Observer', 42.3601, -71.0589, 'BOS');
  const missed = mapObserver(MAP_TEST_KEYS.outside, 'Missed Observer', 42.45, -71.2, 'BOS');
  const unlocated = { ...mapObserver(MAP_TEST_KEYS.neighbour, 'Unlocated Heard', null, null, 'BOS'), hasLocation: false };
  const now = Date.now();
  await page.setViewportSize({ width: 390, height: 844 });
  await openMockMapSession(page, [heard, missed, unlocated], [heard, missed, unlocated], 'test-carto-key', {
    seenKeys: [heard.key, unlocated.key],
    receipts: [
      pathReceipt(heard, [{ hash: '1111', label: heard.label, key: heard.key, lat: 42.36, lon: -71.06 }], now - 5000),
      pathReceipt(unlocated, [{ hash: '4444', label: unlocated.label, key: unlocated.key }], now - 4000),
    ],
    session: { matchedAt: now - 5000, useCount: 1, observedCount: 2, expectedCount: 3, healthPercent: 67 },
  });

  const filter = page.locator('#receipts-filter');
  await expect(filter).toBeVisible();
  // Under the region chips, above the note and the map, in the map panel.
  const order = await page.evaluate(() => [...document.querySelectorAll('#coverage-map > *')].map((el) => el.id).filter(Boolean));
  expect(order.indexOf('receipts-filter')).toBe(order.indexOf('region-filter') + 1);
  expect(order.indexOf('receipts-filter')).toBeLessThan(order.indexOf('observer-map'));
  expect((await filter.boundingBox()).width).toBeLessThanOrEqual(390);
  // At phone width "Not heard" reads "Not", keeps its full name, and the three
  // buttons share one line.
  const unheard = filter.getByRole('button', { name: /^Not heard \d+$/ });
  await expect(unheard).toBeVisible();
  expect((await unheard.innerText()).replace(/\s+/g, ' ').trim()).toMatch(/^Not \d+$/);
  const tops = await filter.locator('.region-btn').evaluateAll((els) => els.map((el) => el.offsetTop));
  expect(new Set(tops).size).toBe(1);

  const markers = page.locator('#observer-map .observer-map-icon');
  const note = page.locator('#map-observer-note');
  await expect(markers).toHaveCount(2);
  await expect(note).toHaveText('1/2 mapped observers reached.');
  const frame = () => page.evaluate(() => document.querySelector('#observer-map .leaflet-map-pane')?.style.transform
    + '|' + document.querySelector('#observer-map .leaflet-tile-container, #observer-map .leaflet-proxy')?.style.transform);
  const before = await frame();
  expect(before).toMatch(/translate/);

  const button = (label) => filter.locator('.region-btn', { hasText: label });
  await button(/^Heard/).click();
  await expect(markers).toHaveCount(1);
  await expect(page.locator('#observer-map .observer-map-icon.seen')).toHaveCount(1);
  await expect(note).toHaveText('Showing 1 heard of 2 mapped observers. 1 more heard has no position, so it is not on the map.');
  expect(await frame()).toBe(before);

  await button(/^Not heard/).click();
  await expect(markers).toHaveCount(1);
  await expect(page.locator('#observer-map .observer-map-icon.missed')).toHaveCount(1);
  await expect(note).toHaveText('Showing 1 not heard of 2 mapped observers.');
  expect(await frame()).toBe(before);

  // The same control still scopes the reports list.
  await page.locator('#additional-info-toggle').click();
  await expect(page.locator('#receipts .receipt-card')).toHaveCount(1);
  await expect(page.locator('#receipts .receipt-card')).toContainText('Missed Observer');

  await button(/^All/).click();
  await expect(markers).toHaveCount(2);
  await expect(note).toHaveText('1/2 mapped observers reached.');
  expect(await frame()).toBe(before);
});

test('no explanation line when every listed observer is scored', async ({ page }) => {
  const target = mapObserver(MAP_TEST_KEYS.target, 'Target Observer', 42.3601, -71.0589, 'BOS');
  await openMockMapSession(page, [target], [target]);
  await page.locator('#additional-info-toggle').click();
  await expect(page.locator('#receipts .receipt-card')).toHaveCount(1);
  await expect(page.locator('#receipts .receipts-unscored-note')).toHaveCount(0);
});

test('region outlines draw under the markers, colour by status, and follow the region filter', async ({ page }) => {
  // Two regions, and the first has two counties so the drill-down below has
  // something to narrow to.
  const heard = mapObserver(MAP_TEST_KEYS.target, 'Heard Observer', 42.3601, -71.0589, 'Boston', 'North America');
  const quietNear = mapObserver(MAP_TEST_KEYS.neighbour, 'Quiet Neighbour', 42.65, -71.3, 'Lowell', 'North America');
  const quietFar = mapObserver(MAP_TEST_KEYS.outside, 'Quiet Observer', 48.8566, 2.3522, 'Paris', 'Europe');
  const observers = [heard, quietNear, quietFar];

  await openMockMapSession(page, observers, observers, 'test-carto-key', {
    seenKeys: [heard.key],
    boundaries: [
      boundaryFeature('North America', -71.5, 42, -70.5, 42.7),
      boundaryFeature('Europe', 2, 48.5, 2.7, 49.2),
      boundaryFeature('Boston', -71.2, 42.2, -70.9, 42.5, 'North America'),
      boundaryFeature('Lowell', -71.45, 42.55, -71.15, 42.69, 'North America'),
      // An observer-less county: outlined in gray under its parent only.
      boundaryFeature('Cape', -70.9, 42, -70.5, 42.2, 'North America', { empty: true }),
      boundaryFeature('Paris', 2.2, 48.7, 2.5, 49, 'Europe'),
    ],
  });

  const outlines = page.locator('#observer-map path.region-shape');
  const outline = (name) => page.locator(`#observer-map path[data-region-place="${placeCode(name)}"]`);
  await expect(outlines).toHaveCount(2);

  // One outline per top-level region, matching the chip dots: the region where
  // something was heard is part-green, the silent region is red.
  await expect(outline('North America')).toHaveClass(/region-shape--some/);
  await expect(outline('Europe')).toHaveClass(/region-shape--none/);

  // Fill is off, so the interior of a region never paints over the basemap or
  // becomes a hit target.
  await expect(outlines.first()).toHaveCSS('fill', 'none');

  // The outlines live in their own pane between the tiles (200) and the markers
  // (600), and that pane takes no pointer events, so observer taps are untouched.
  const panes = await page.evaluate(() => ({
    regions: getComputedStyle(document.querySelector('.leaflet-observerRegions-pane')).zIndex,
    regionsPointerEvents: getComputedStyle(document.querySelector('.leaflet-observerRegions-pane')).pointerEvents,
    markers: getComputedStyle(document.querySelector('.leaflet-marker-pane')).zIndex,
    tiles: getComputedStyle(document.querySelector('.leaflet-tile-pane')).zIndex,
  }));
  expect(Number(panes.tiles)).toBeLessThan(Number(panes.regions));
  expect(Number(panes.regions)).toBeLessThan(Number(panes.markers));
  expect(panes.regionsPointerEvents).toBe('none');

  // A marker still opens its popup with outlines on the map.
  await page.locator('#observer-map .leaflet-marker-icon').first().click();
  await expect(page.locator('.leaflet-popup-content')).toContainText('Heard Observer');

  // Selecting a region shows it subdivided: its children's outlines replace
  // the top level (1.2.0).
  await page.locator('.region-btn--group', { hasText: 'Europe' }).first().click();
  await expect(outlines).toHaveCount(1);
  await expect(outline('Paris')).toHaveClass(/region-shape--none/);
  await expect(outline('Europe')).toHaveCount(0);
  await expect(outline('North America')).toHaveCount(0);

  // North America's two counties with observers, and the one without in gray.
  await page.locator('.region-btn--group', { hasText: 'North America' }).first().click();
  await expect(page.locator('#observer-map .leaflet-marker-icon')).toHaveCount(2);
  await expect(outlines).toHaveCount(3);
  await expect(outline('Boston')).toHaveClass(/region-shape--all/);
  await expect(outline('Lowell')).toHaveClass(/region-shape--none/);
  await expect(outline('Cape')).toHaveClass(/region-shape--unknown/);

  // Drilling into a county narrows the plotted observers but keeps its
  // siblings outlined, as a county kept its group's outline in 1.1.0.
  await page.locator('.region-btn--child', { hasText: 'Lowell' }).first().click();
  await expect(page.locator('#observer-map .leaflet-marker-icon')).toHaveCount(1);
  await expect(outlines).toHaveCount(3);

  await page.locator('.region-btn--all').first().click();
  await expect(outlines).toHaveCount(2);
  await expect(outline('Cape')).toHaveCount(0);
});

// Overrides `expand` and faint lines (1.2.0): under All an expanded top-level
// place is drawn as its children, and every bold outline shows its own
// children as faint, status-less lines inside it.
test('an expanded place opens subdivided, and each outline shows its children faintly', async ({ page }) => {
  const boston = mapObserver(MAP_TEST_KEYS.target, 'Boston Observer', 42.3601, -71.0589, 'Boston', 'North America');
  const lowell = mapObserver(MAP_TEST_KEYS.neighbour, 'Lowell Observer', 42.65, -71.3, 'Lowell', 'New England');
  const paris = mapObserver(MAP_TEST_KEYS.outside, 'Paris Observer', 48.8566, 2.3522, 'Paris', 'Europe');
  boston.regionParent = 'Americas';
  lowell.regionParent = 'Americas';
  const observers = [boston, lowell, paris];
  const requests = [];
  page.on('request', (request) => { if (request.url().includes('/api/region-')) requests.push(request.url()); });

  await openMockMapSession(page, observers, observers, 'test-carto-key', {
    seenKeys: [boston.key],
    expand: ['americas'],
    boundaries: [
      boundaryFeature('Americas', -71.5, 42, -70.5, 42.9),
      boundaryFeature('Europe', 2, 48.5, 2.7, 49.2),
      boundaryFeature('North America', -71.2, 42, -70.5, 42.5, 'Americas'),
      boundaryFeature('New England', -71.5, 42.5, -71, 42.9, 'Americas'),
      boundaryFeature('Boston', -71.2, 42.2, -70.9, 42.5, 'North America'),
      boundaryFeature('Lowell', -71.45, 42.55, -71.15, 42.69, 'New England'),
      boundaryFeature('Paris', 2.2, 48.7, 2.5, 49, 'Europe'),
    ],
  });

  const bold = () => page.$$eval('#observer-map path.region-shape', (paths) => paths.map((path) => path.dataset.regionPlace).sort());
  const faint = () => page.$$eval('#observer-map path.region-faint', (paths) => paths.map((path) => path.dataset.regionFaint).sort());
  await expect.poll(bold).toEqual(['europe', 'newengland', 'northamerica']);
  await expect.poll(faint).toEqual(['boston', 'lowell', 'paris']);
  // The chip still offers the expanded place whole.
  await expect(page.locator('#region-filter .region-btn[data-place="americas"]')).toBeVisible();
  // One request for everything the first view draws, bold and faint.
  expect(requests.filter((url) => url.includes('region-boundaries'))).toHaveLength(1);

  // Faint lines carry no status and sit under the bold outlines.
  await expect(page.locator('#observer-map path.region-faint').first()).not.toHaveClass(/region-shape--/);
  const order = await page.$$eval('#observer-map path.region-shape, #observer-map path.region-faint',
    (paths) => paths.map((path) => (path.classList.contains('region-faint') ? 'faint' : 'bold')));
  expect(order.lastIndexOf('faint')).toBeLessThan(order.indexOf('bold'));
  // The faint lines' opacity is their pane's, so overlapping borders do not darken.
  await expect(page.locator('#observer-map .leaflet-observerRegionsFaint-pane')).toHaveCSS('opacity', '0.45');

  // Selected, the expanded place draws as it did under All, minus Europe.
  await page.locator('#region-filter .region-btn[data-place="americas"]').click();
  await expect.poll(bold).toEqual(['newengland', 'northamerica']);
  await expect.poll(faint).toEqual(['boston', 'lowell']);

  // A level down: its counties are bold and have nothing faint below them.
  await page.locator('#region-filter .region-btn[data-place="newengland"]').click();
  await expect.poll(bold).toEqual(['lowell']);
  await expect.poll(faint).toEqual([]);

  await page.locator('#region-filter .region-btn--all').click();
  await expect.poll(bold).toEqual(['europe', 'newengland', 'northamerica']);
  await expect.poll(faint).toEqual(['boston', 'lowell', 'paris']);
});

// Two detail levels (1.2.0): levels load coarse, and once the map is zoomed in
// the outlines in view, and only those, are fetched again at full detail.
test('outlines load coarse and swap to full detail for what is in view when zoomed in', async ({ page }) => {
  const boston = mapObserver(MAP_TEST_KEYS.target, 'Boston Observer', 42.3601, -71.0589, 'Boston', 'North America');
  const lowell = mapObserver(MAP_TEST_KEYS.neighbour, 'Lowell Observer', 42.65, -71.3, 'Lowell', 'New England');
  const paris = mapObserver(MAP_TEST_KEYS.outside, 'Paris Observer', 48.8566, 2.3522, 'Paris', 'Europe');
  boston.regionParent = 'Americas';
  lowell.regionParent = 'Americas';
  const observers = [boston, lowell, paris];
  const requests = [];
  page.on('request', (request) => { if (request.url().includes('/api/region-boundaries')) requests.push(new URL(request.url())); });

  await openMockMapSession(page, observers, observers, 'test-carto-key', {
    seenKeys: [boston.key],
    expand: ['americas'],
    boundaries: [
      boundaryFeature('Americas', -71.5, 42, -70.5, 42.9),
      boundaryFeature('Europe', 2, 48.5, 2.7, 49.2),
      boundaryFeature('North America', -71.2, 42, -70.5, 42.5, 'Americas'),
      boundaryFeature('New England', -71.5, 42.5, -71, 42.9, 'Americas'),
      boundaryFeature('Boston', -71.2, 42.2, -70.9, 42.5, 'North America'),
      boundaryFeature('Lowell', -71.45, 42.55, -71.15, 42.69, 'New England'),
      boundaryFeature('Paris', 2.2, 48.7, 2.5, 49, 'Europe'),
    ],
  });
  const bold = () => page.$$eval('#observer-map path.region-shape', (paths) => paths.map((path) => path.dataset.regionPlace).sort());
  await expect.poll(bold).toEqual(['europe', 'newengland', 'northamerica']);
  // Boston to Paris is a world view: coarse only.
  await mapSettled(page);
  expect(requests.map((url) => url.searchParams.get('detail'))).toEqual(['coarse']);
  expect(requests.some((url) => url.searchParams.has('code'))).toBe(false);

  const lowellPath = () => page.locator('#observer-map path.region-shape[data-region-place="lowell"]').getAttribute('d');
  await page.locator('#region-filter .region-btn[data-place="americas"]').click();
  await page.locator('#region-filter .region-btn[data-place="newengland"]').click();
  await expect.poll(bold).toEqual(['lowell']);
  await mapSettled(page);
  // Lowell's frame is about 0.3 degrees wide, around zoom 10.
  await expect.poll(() => requests.filter((url) => url.searchParams.has('code')).length).toBeGreaterThan(0);
  const asked = requests.filter((url) => url.searchParams.has('code')).flatMap((url) => url.searchParams.get('code').split(','));
  expect(asked).toContain('lowell');
  expect(asked).not.toContain('paris');
  expect(asked).not.toContain('europe');
  // The swap redraws the outline with the full copy's extra vertex.
  await expect.poll(async () => ((await lowellPath()) || '').split(/[ML]/).length).toBeGreaterThan(5);
});

// Once a check has a result the chips show heard / in this check, not the live
// count (MHC-417EE0: "All regions 93" beside a 66/85 result). Per place the
// numbers come from scopeScores, so a chip agrees with that region's score; All
// uses the check's expected set. Before a result they keep the live count.
// Same chips on the share page and the app page.
test('region chips and the Heard / Not heard row count the check once it has a result, on both pages', async ({ page }) => {
  const boston = mapObserver(MAP_TEST_KEYS.target, 'Boston Observer', 42.3601, -71.0589, 'Boston', 'North America');
  const lowell = mapObserver(MAP_TEST_KEYS.neighbour, 'Lowell Observer', 42.65, -71.3, 'Lowell', 'New England');
  const paris = mapObserver(MAP_TEST_KEYS.outside, 'Paris Observer', 48.8566, 2.3522, 'Paris', 'Europe');
  boston.regionParent = 'Americas';
  lowell.regionParent = 'Americas';
  // A fourth observer is live now but was not in the check's set.
  const late = mapObserver('D'.repeat(64), 'Late Observer', 42.36, -71.06, 'Boston', 'North America');
  late.regionParent = 'Americas';
  const boundaries = [
    boundaryFeature('Americas', -71.5, 42, -70.5, 42.9),
    boundaryFeature('Europe', 2, 48.5, 2.7, 49.2),
    boundaryFeature('North America', -71.2, 42, -70.5, 42.5, 'Americas'),
    boundaryFeature('New England', -71.5, 42.5, -71, 42.9, 'Americas'),
  ];
  const result = {
    observedCount: 2,
    healthPercent: 67,
    healthLabel: 'GOOD',
    healthMeasured: true,
    scopeScores: {
      americas: { observedCount: 1, expectedCount: 2, healthPercent: 50 },
      europe: { observedCount: 1, expectedCount: 1, healthPercent: 100 },
    },
  };
  const count = (name) => page.locator(`#region-filter .region-btn[data-place="${placeCode(name)}"] .region-btn__count`);
  const allCount = page.locator('#region-filter .region-btn--all .region-btn__count');
  const summaryCount = page.locator('#region-filter .region-btn--summary .region-btn__count');
  const heardRow = page.locator('#receipts-filter .receipts-filter__btn');
  const heardButton = (label) => heardRow.filter({ hasText: label === 'Not heard' ? /^Not/ : new RegExp(`^${label}`) });

  for (const path of ['/share/map-session', '/app']) {
    await page.unrouteAll({ behavior: 'ignoreErrors' });
    if (path === '/app') {
      await page.addInitScript(() => {
        sessionStorage.setItem('mesh-health-check-session-id', 'map-session');
        sessionStorage.setItem('mesh-health-check-session-history', JSON.stringify(['map-session']));
      });
    }
    await page.setViewportSize({ width: 1440, height: 900 });
    await openMockMapSession(page, [boston, lowell, paris, late], [boston, lowell, paris], 'test-carto-key', {
      boundaries, seenKeys: [boston.key, paris.key], session: result, path,
    });
    await expect(allCount, path).toHaveText('2/3');
    await expect(count('Americas'), path).toHaveText('1/2');
    await expect(count('Europe'), path).toHaveText('1/1');
    await expect(count('Americas')).toHaveAttribute('title', '1 of the 2 observers in this check heard it.');
    // The Heard / Not heard row counts the check's set too: the late observer is
    // listed (as not scored) but is not a miss.
    await expect(heardRow, path).toHaveText([/All\s*3/, /Heard\s*2/, /Not\s*(heard)?\s*1/]);
    await heardButton('Not heard').click();
    await expect(page.locator('#receipts .receipt-card'), path).toHaveCount(1);
    await heardButton('All').click();
    // A region narrows both rows the same way.
    await page.locator('#region-filter .region-btn[data-place="americas"]').click();
    await expect(heardRow, path).toHaveText([/All\s*2/, /Heard\s*1/, /Not\s*(heard)?\s*1/]);
    await page.locator('#region-filter .region-btn--all').click();
    // The phone summary chip reads the same.
    await page.setViewportSize({ width: 390, height: 900 });
    await expect(summaryCount, path).toHaveText('2/3');
  }

  // Before a result: the live count, which includes the late observer.
  await page.unrouteAll({ behavior: 'ignoreErrors' });
  await page.setViewportSize({ width: 1440, height: 900 });
  await openMockMapSession(page, [boston, lowell, paris, late], [boston, lowell, paris], 'test-carto-key', {
    boundaries, session: { healthLabel: 'WAITING', healthMeasured: false, healthPercent: 0 },
  });
  await expect(allCount).toHaveText('4');
  await expect(count('Americas')).toHaveText('3');
  await expect(heardRow).toHaveText([/All\s*4/, /Heard\s*0/, /Not\s*(heard)?\s*4/]);
});

// Nesting (1.2.0): one row of top-level places, then a row per level of the
// selected path, each led by "All <place>" and indented by depth. A chip above
// the selection on its path is marked within, not active.
test('nested places open a row per level and select everything under them', async ({ page }) => {
  const boston = mapObserver(MAP_TEST_KEYS.target, 'Boston Observer', 42.3601, -71.0589, 'Boston', 'North America');
  const lowell = mapObserver(MAP_TEST_KEYS.neighbour, 'Lowell Observer', 42.65, -71.3, 'Lowell', 'New England');
  const paris = mapObserver(MAP_TEST_KEYS.outside, 'Paris Observer', 48.8566, 2.3522, 'Paris', 'Europe');
  boston.regionParent = 'Americas';
  lowell.regionParent = 'Americas';
  const observers = [boston, lowell, paris];

  await openMockMapSession(page, observers, observers, 'test-carto-key', {
    boundaries: [
      boundaryFeature('Americas', -71.5, 42, -70.5, 42.9),
      boundaryFeature('Europe', 2, 48.5, 2.7, 49.2),
      boundaryFeature('North America', -71.2, 42, -70.5, 42.5, 'Americas'),
      boundaryFeature('New England', -71.5, 42.5, -71, 42.9, 'Americas'),
      boundaryFeature('Lowell', -71.45, 42.55, -71.15, 42.69, 'New England'),
    ],
  });

  const filter = page.locator('.region-filter--map');
  const rows = filter.locator('.region-filter__row[data-depth]');
  const chip = (name) => filter.locator(`.region-btn[data-place="${placeCode(name)}"]`);
  const summary = filter.locator('.region-btn--summary');
  const tree = filter.locator('.region-filter__tree');
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 900 });
    if (width <= 720) {
      // A phone folds the tree into one summary chip until it is tapped.
      await expect(summary).toBeVisible();
      await expect(summary).toHaveAttribute('aria-expanded', 'false');
      await expect(tree).toBeHidden();
      await summary.click();
      await expect(summary).toHaveAttribute('aria-expanded', 'true');
      await expect(tree).toBeVisible();
    } else {
      await expect(summary).toBeHidden();
      await expect(tree).toBeVisible();
    }
    await expect(rows).toHaveCount(1);
    await expect(rows.first().locator('.region-btn')).toHaveText([/All regions/, /Americas/, /Europe/]);
    // The mock check has a result with nothing heard, so the chip reads 0 of 2.
    await expect(chip('Americas').locator('.region-btn__count')).toHaveText('0/2');

    await chip('Americas').click();
    await expect(chip('Americas')).toHaveClass(/active/);
    await expect(chip('Americas')).toHaveAttribute('aria-pressed', 'true');
    await expect(rows).toHaveCount(2);
    await expect(rows.nth(1)).toHaveAttribute('data-depth', '2');
    await expect(rows.nth(1)).toHaveAttribute('aria-label', 'Americas');
    await expect(rows.nth(1).locator('.region-btn')).toHaveText([/All Americas/, /New England/, /North America/]);
    await expect(page.locator('#observer-map .leaflet-marker-icon')).toHaveCount(2);
    await expect(page.locator('#observer-map path.region-shape')).toHaveCount(2);
    await expect(page.locator('#observer-map path[data-region-place="europe"]')).toHaveCount(0);
    await expect(page.locator('#map-observer-note')).toContainText('Americas');

    // A level down: Americas is now within, and New England opens its own row.
    await chip('New England').click();
    await expect(chip('Americas')).not.toHaveClass(/active/);
    await expect(chip('Americas')).toHaveClass(/region-btn--within/);
    await expect(rows).toHaveCount(3);
    await expect(rows.nth(2)).toHaveAttribute('data-depth', '3');
    await expect(rows.nth(2).locator('.region-btn')).toHaveText([/All New England/, /Lowell/]);
    await expect(page.locator('#observer-map .leaflet-marker-icon')).toHaveCount(1);
    await expect(page.locator('#observer-map path[data-region-place="lowell"]')).toHaveCount(1);

    // The deeper row is indented further than the one above it.
    const indent = async (index) => (await rows.nth(index).boundingBox()).x;
    expect(await indent(2)).toBeGreaterThan(await indent(1));
    // A place with subregions keeps the phone tree open; the summary names it.
    if (width <= 720) {
      await expect(tree).toBeVisible();
      await expect(summary).toContainText('New England');
    }

    await filter.locator('.region-btn--all').click();
    await expect(page.locator('#observer-map .leaflet-marker-icon')).toHaveCount(3);
    await expect(rows).toHaveCount(1);
    await expect(filter.locator('.region-btn--within')).toHaveCount(0);
    if (width <= 720) {
      // A final pick folds it up again.
      await expect(tree).toBeHidden();
      await expect(summary).toContainText('All regions');
      await expect(summary).toHaveAttribute('aria-expanded', 'false');
    }
  }
});

// Screen-space rectangle of a set of drawn outlines (their union) against the
// map, for asserting what the viewport frames without reaching into Leaflet's
// module-scoped map.
// Leaflet ignores a new frame while a zoom or pan animation runs, so a test that
// clicks again must first let the map come to rest: no animation class, and
// the panes' transforms unchanged across a few frames.
async function mapSettled(page) {
  const snapshot = () => page.evaluate(() => {
    const map = document.querySelector('#observer-map');
    const panes = [...map.querySelectorAll('.leaflet-map-pane, .leaflet-proxy, .leaflet-zoom-animated')]
      .map((pane) => pane.style.transform).join(';');
    return map.querySelector('.leaflet-zoom-anim') || map.classList.contains('leaflet-zoom-anim') ? null : panes;
  });
  await expect.poll(async () => {
    const first = await snapshot();
    await page.waitForTimeout(300);
    return first !== null && first === await snapshot();
  }, { timeout: 5000 }).toBe(true);
}

async function outlineFraming(page, ...names) {
  return page.evaluate((codes) => {
    const paths = codes.map((code) => document.querySelector(`#observer-map path[data-region-place="${code}"]`));
    const map = document.querySelector('#observer-map');
    if (paths.some((path) => !path) || !map) return null;
    const boxes = paths.map((path) => path.getBoundingClientRect());
    const o = {
      left: Math.min(...boxes.map((box) => box.left)),
      right: Math.max(...boxes.map((box) => box.right)),
      top: Math.min(...boxes.map((box) => box.top)),
      bottom: Math.max(...boxes.map((box) => box.bottom)),
    };
    o.width = o.right - o.left;
    o.height = o.bottom - o.top;
    const m = map.getBoundingClientRect();
    // Leaflet clips an outline that is panned wholly off-screen to an empty
    // path, whose zero-size box would otherwise read as "inside" the map.
    const empty = o.width === 0 && o.height === 0;
    return {
      inside: !empty && o.left >= m.left - 1 && o.right <= m.right + 1 && o.top >= m.top - 1 && o.bottom <= m.bottom + 1,
      // How much of the padded viewport the outline fills on its tighter axis.
      // Leaflet snaps to whole zoom levels, so a fitted outline lands between
      // 0.5 and 1; the world view at zoom 2 would be near 0.1.
      fill: Math.max(o.width / (m.width - 52), o.height / (m.height - 52)),
    };
  }, names.map(placeCode));
}

test('a region chip zooms to the region outline, a county chip to its own', async ({ page }) => {
  // Two mapped observers clustered in one corner of a large region, so fitting
  // the markers and fitting the outline give very different views.
  const boston = mapObserver(MAP_TEST_KEYS.target, 'Boston Observer', 42.3601, -71.0589, 'Boston', 'North America');
  const cambridge = mapObserver(MAP_TEST_KEYS.neighbour, 'Cambridge Observer', 42.3736, -71.1097, 'Cambridge', 'North America');
  // A region whose only observer has no coordinates - the empty-region map path.
  const unmapped = {
    ...mapObserver(MAP_TEST_KEYS.outside, 'Unmapped Observer', null, null, null, 'Europe'),
    hasLocation: false,
    regionInferred: true,
  };
  const observers = [boston, cambridge, unmapped];

  // The two counties tile North America, so their union is its outline. Boston
  // is a narrow strip, so framing it pushes its neighbour out of view.
  await openMockMapSession(page, observers, observers, 'test-carto-key', {
    boundaries: [
      boundaryFeature('North America', -80, 35, -65, 48),
      boundaryFeature('Europe', -5, 43, 8, 51),
      boundaryFeature('Boston', -80, 41, -77, 44, 'North America'),
      boundaryFeature('Cambridge', -77, 35, -65, 48, 'North America'),
    ],
  });
  await expect(page.locator('#observer-map path.region-shape')).toHaveCount(2);

  // Region chip: the whole outline is in view and fills the padded viewport on
  // one axis. Fitting the two markers instead would zoom to 10 and push the
  // outline far past every edge. Selected, it is drawn as its counties.
  await page.locator('.region-btn--group', { hasText: 'North America' }).first().click();
  await expect.poll(() => outlineFraming(page, 'Boston', 'Cambridge'), { timeout: 5000 })
    .toMatchObject({ inside: true });
  expect((await outlineFraming(page, 'Boston', 'Cambridge')).fill).toBeGreaterThan(0.45);

  // County chip (1.2.0): a county has an outline of its own, so it frames that
  // rather than its one observer, and its neighbour falls partly out of view.
  await mapSettled(page);
  await page.locator('.region-btn--child', { hasText: 'Boston' }).first().click();
  await expect(page.locator('#observer-map .leaflet-marker-icon')).toHaveCount(1);
  // Polled on the fill: Boston already sits inside North America's frame, so
  // "inside" alone would pass before the map moves.
  await expect.poll(async () => (await outlineFraming(page, 'Boston'))?.fill, { timeout: 5000 })
    .toBeGreaterThan(0.45);
  // Leaflet ignores a new frame while a zoom animation runs, so let it land
  // before the next click.
  await mapSettled(page);
  expect((await outlineFraming(page, 'Boston')).inside).toBe(true);
  expect((await outlineFraming(page, 'Boston', 'Cambridge')).inside).toBe(false);

  // "All North America" is the region again, so the whole framing returns.
  await mapSettled(page);
  await page.locator('.region-btn--child', { hasText: 'All North America' }).first().click();
  await expect.poll(() => outlineFraming(page, 'Boston', 'Cambridge'), { timeout: 5000 })
    .toMatchObject({ inside: true });

  // A region with no mapped observers still moves the map to itself. Before,
  // the map stayed on North America and Europe's outline sat off-screen.
  await mapSettled(page);
  await page.locator('.region-btn--group', { hasText: 'Europe' }).first().click();
  await expect(page.locator('#map-observer-note')).toHaveText('No mapped observers in Europe.');
  await expect(page.locator('#observer-map .leaflet-marker-icon')).toHaveCount(0);
  await expect.poll(async () => (await outlineFraming(page, 'Europe'))?.fill, { timeout: 5000 })
    .toBeGreaterThan(0.45);
  expect((await outlineFraming(page, 'Europe')).inside).toBe(true);

  // A poll re-render with the same selection keeps the user's view: pan away,
  // wait past the 5 s refresh, and the map has not snapped back.
  const map = page.locator('#observer-map');
  // The drag starts at the map's centre, so the map has to be on screen: at
  // 1280x720 the location buttons (1.1.0) put the centre just below the fold.
  await mapSettled(page);
  await map.scrollIntoViewIfNeeded();
  const box = await map.boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * 0.95, box.y + box.height * 0.95, { steps: 8 });
  await page.mouse.up();
  await expect.poll(() => outlineFraming(page, 'Europe'), { timeout: 5000 })
    .toMatchObject({ inside: false });
  await page.waitForTimeout(6000);
  expect((await outlineFraming(page, 'Europe')).inside).toBe(false);
});

// Pixel colours from a screenshot of the map, decoded in the page so the suite
// needs no image library. Points are page (CSS) coordinates at DPR 1.
async function sampleMapColours(page, points) {
  const map = page.locator('#observer-map');
  const box = await map.boundingBox();
  // Raw bytes into a Blob: the page's CSP forbids fetching a data: URL.
  const png = [...await map.screenshot()];
  return page.evaluate(async ({ data, origin, pts }) => {
    const blob = new Blob([new Uint8Array(data)], { type: 'image/png' });
    const bitmap = await createImageBitmap(blob);
    const canvas = document.createElement('canvas');
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    const ctx = canvas.getContext('2d');
    ctx.drawImage(bitmap, 0, 0);
    return pts.map(([x, y]) => {
      const px = Math.floor(x - origin.x);
      const py = Math.floor(y - origin.y);
      if (px < 0 || py < 0 || px >= canvas.width || py >= canvas.height) return null;
      return [...ctx.getImageData(px, py, 1, 1).data.slice(0, 3)];
    });
  }, { data: png, origin: { x: box.x, y: box.y }, pts: points });
}

// Nearest named colour, so anti-aliasing and blending never need exact values.
function nearestColour(rgb, palette) {
  if (!rgb) return null;
  let best = null;
  let bestDistance = Infinity;
  for (const [name, ref] of Object.entries(palette)) {
    const distance = ref.reduce((sum, value, index) => sum + (value - rgb[index]) ** 2, 0);
    if (distance < bestDistance) {
      best = name;
      bestDistance = distance;
    }
  }
  return best;
}

function parseRgb(css) {
  return (css.match(/\d+(\.\d+)?/g) || []).slice(0, 3).map(Number);
}

for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
  test(`a shared border is one 2px line, split 1px a side where statuses differ, at ${viewport.width}px`, async ({ page }) => {
    await page.setViewportSize(viewport);
    // Three abutting squares: a silent (red) region between two heard (green)
    // ones - the case where a centred stroke let one colour hide the other.
    const west = mapObserver(MAP_TEST_KEYS.target, 'West Observer', 0.6, -2, 'West County', 'West');
    const middle = mapObserver(MAP_TEST_KEYS.neighbour, 'Middle Observer', -0.6, 0, 'Middle County', 'Middle');
    const east = mapObserver(MAP_TEST_KEYS.outside, 'East Observer', 0.6, 2, 'East County', 'East');
    const observers = [west, middle, east];
    await openMockMapSession(page, observers, observers, 'test-carto-key', {
      seenKeys: [west.key, east.key],
      boundaries: [
        boundaryFeature('West', -3, -1, -1, 1),
        boundaryFeature('Middle', -1, -1, 1, 1),
        boundaryFeature('East', 1, -1, 3, 1),
        // Middle's one county fills it, so selected on its own (which draws its
        // children, 1.2.0) the map shows the same square alone.
        boundaryFeature('Middle County', -1, -1, 1, 1, 'Middle'),
      ],
    });
    // Pixel samples read the outlines alone: no basemap, no markers.
    await page.addStyleTag({ content: '.leaflet-tile-pane, .leaflet-marker-pane, .leaflet-shadow-pane { visibility: hidden !important; }' });

    const outline = (name) => page.locator(`#observer-map path.region-shape[data-region-place="${placeCode(name)}"]`);
    await expect(outline('West')).toHaveClass(/region-shape--all/);
    await expect(outline('Middle')).toHaveClass(/region-shape--none/);
    await expect(outline('East')).toHaveClass(/region-shape--all/);
    await page.locator('#observer-map').scrollIntoViewIfNeeded();

    // Draw order puts the most urgent status last (on top), whatever the
    // feature order - Middle arrives second but is drawn last.
    const order = await page.locator('#observer-map path.region-shape').evaluateAll(
      (paths) => paths.map((path) => path.getAttribute('data-region-place')),
    );
    expect(order[order.length - 1]).toBe('middle');

    // Outlines are plain centred strokes. Each region has a split overlay along
    // its different-status borders, masked to that region's own outline, whose
    // path the mask tracks across zooms. Middle County (faint, inside Middle)
    // has none.
    await expect(page.locator('#observer-map path.region-shape[mask]')).toHaveCount(0);
    const splitsInStep = () => page.locator('#observer-map path.region-split').evaluateAll((paths) => paths.map((path) => {
      const id = (path.getAttribute('mask') || '').match(/url\(#([^)]+)\)/)?.[1];
      const source = id ? document.getElementById(id)?.querySelector('path') : null;
      const area = document.querySelector(`#observer-map path.region-shape[data-region-place="${path.dataset.regionSplit}"]`);
      return Boolean(source && area) && source.getAttribute('d') === area.getAttribute('d')
        && source.getAttribute('fill-rule') === 'evenodd' ? path.dataset.regionSplit : `bad:${path.dataset.regionSplit}`;
    }).sort());
    expect(await splitsInStep()).toEqual(['east', 'middle', 'west']);
    await expect(page.locator('#observer-map mask')).toHaveCount(3);

    const palette = {
      green: parseRgb(await outline('West').evaluate((path) => getComputedStyle(path).stroke)),
      red: parseRgb(await outline('Middle').evaluate((path) => getComputedStyle(path).stroke)),
      background: parseRgb(await page.locator('#observer-map').evaluate((map) => getComputedStyle(map).backgroundColor)),
    };
    // The colours along a horizontal line of pixels across a border, from 5px
    // left of it to 5px right, with consecutive repeats folded together.
    const across = async (x, y) => {
      const samples = await sampleMapColours(page, Array.from({ length: 11 }, (_, i) => [x - 5 + i, y]));
      const names = samples.map((rgb) => nearestColour(rgb, palette));
      return {
        sequence: names.filter((name, i) => name !== names[i - 1]),
        width: names.filter((name) => name !== 'background').length,
      };
    };
    const middleBox = () => outline('Middle').evaluate((path) => {
      const r = path.getBoundingClientRect();
      return { left: r.left, right: r.right, top: r.top, bottom: r.bottom };
    });

    // Each green/red border: green on the green side, red on the red side, and
    // 2px in all (3 pixels at most where it falls between pixels) - not the two
    // 2px lines of 1.1.0.
    const bordersSplit = async () => {
      const r = await middleBox();
      const y = (r.top + r.bottom) / 2;
      const left = await across(r.left, y);
      const right = await across(r.right, y);
      return [left.sequence, right.sequence, left.width <= 3 && right.width <= 3];
    };
    const expected = [['background', 'green', 'red', 'background'], ['background', 'red', 'green', 'background'], true];
    await expect.poll(bordersSplit, { timeout: 5000 }).toEqual(expected);

    // Zooming out rewrites every path's d; the masks must follow or the
    // overlays are cut away.
    await page.locator('#observer-map .leaflet-control-zoom-out').click();
    await expect.poll(splitsInStep, { timeout: 5000 }).toEqual(['east', 'middle', 'west']);
    await mapSettled(page);
    await expect.poll(bordersSplit, { timeout: 5000 }).toEqual(expected);

    // Selected on its own, the red region shows one complete red 2px line and
    // no overlays: there is no neighbour to differ from.
    await openRegions(page);
    await page.locator('.region-btn--group', { hasText: 'Middle' }).first().click();
    await expect(page.locator('#observer-map path.region-shape')).toHaveCount(1);
    await expect(page.locator('#observer-map path.region-split')).toHaveCount(0);
    await expect(page.locator('#observer-map mask')).toHaveCount(0);
    const alone = async () => {
      const r = await outline('Middle County').evaluate((path) => {
        const b = path.getBoundingClientRect();
        return { left: b.left, right: b.right, top: b.top, bottom: b.bottom };
      });
      const y = (r.top + r.bottom) / 2;
      const left = await across(r.left, y);
      const right = await across(r.right, y);
      return [left.sequence, right.sequence, left.width <= 3 && right.width <= 3];
    };
    await mapSettled(page);
    await expect.poll(alone, { timeout: 5000 }).toEqual([
      ['background', 'red', 'background'], ['background', 'red', 'background'], true,
    ]);
  });
}

// Two outlines that share a border, each clipped to its own side, both antialias
// the same edge: where the line does not fall on the pixel grid, each covers only
// part of the pixel and the two partial coverages leave a dark hairline of map
// between two strokes. A diagonal border is off the grid at almost every pixel,
// so it shows what the axis-aligned squares above cannot. Both triangles are the
// same status, so a pixel on the border should read as the stroke colour.
for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
  test(`outlines sharing a diagonal border leave no bare line between them at ${viewport.width}px`, async ({ page }) => {
    await page.setViewportSize(viewport);
    const northwest = mapObserver(MAP_TEST_KEYS.target, 'NW Observer', 1.2, -1.2, 'NW County', 'NW');
    const southeast = mapObserver(MAP_TEST_KEYS.neighbour, 'SE Observer', -1.2, 1.2, 'SE County', 'SE');
    const observers = [northwest, southeast];
    const triangle = (group, ring) => ({
      type: 'Feature',
      properties: { code: placeCode(group), name: group },
      geometry: { type: 'MultiPolygon', coordinates: [[ring]] },
    });
    await openMockMapSession(page, observers, observers, 'test-carto-key', {
      seenKeys: [northwest.key, southeast.key],
      boundaries: [
        triangle('NW', [[-2, -2], [2, 2], [-2, 2], [-2, -2]]),
        triangle('SE', [[-2, -2], [2, -2], [2, 2], [-2, -2]]),
      ],
    });
    // The full screen button sits on the sampled diagonal at 390px (the map is
    // 320px tall there); this test is about the outlines, so hide it too.
    await page.addStyleTag({ content: '.leaflet-tile-pane, .leaflet-marker-pane, .leaflet-shadow-pane, .map-fullscreen-control { visibility: hidden !important; }' });

    const outlines = page.locator('#observer-map path.region-shape');
    await expect(outlines).toHaveCount(2);
    await expect(outlines.first()).toHaveClass(/region-shape--all/);
    await expect(outlines.last()).toHaveClass(/region-shape--all/);
    await page.locator('#observer-map').scrollIntoViewIfNeeded();

    const stroke = parseRgb(await outlines.first().evaluate((path) => getComputedStyle(path).stroke));
    const background = parseRgb(await page.locator('#observer-map').evaluate((map) => getComputedStyle(map).backgroundColor));
    // How much of a pixel is stroke rather than map: 1 is all stroke, 0 is bare.
    // The observers sit symmetrically about (0, 0), so the map is centred there
    // and the border through (0, 0) runs at 45 degrees through the middle of the
    // view, however much of the square the zoom leaves in frame.
    const weakestCoverage = async () => {
      const box = await page.locator('#observer-map').boundingBox();
      const cx = box.x + box.width / 2;
      const cy = box.y + box.height / 2;
      const reach = Math.min(box.width, box.height) / 2 - 30;
      const points = [];
      for (let offset = -reach; offset <= reach; offset += reach / 40) {
        points.push([cx + offset, cy - offset]);
      }
      const samples = await sampleMapColours(page, points);
      const axis = stroke.map((value, index) => value - background[index]);
      const span = axis.reduce((sum, value) => sum + value * value, 0);
      const coverage = samples.map((rgb) => (rgb
        ? rgb.reduce((sum, value, index) => sum + (value - background[index]) * axis[index], 0) / span
        : 1));
      return Math.min(...coverage);
    };
    await expect.poll(weakestCoverage, { timeout: 5000 }).toBeGreaterThan(0.92);
  });
}

// A heard receipt with the fields the card and the path map read. Hops carry a
// position only when the server resolved them to exactly one located node.
function pathReceipt(observer, hops, firstSeenAt) {
  return {
    observerKey: observer.key,
    observerLabel: observer.label,
    observerHash: observer.key.slice(0, 4).toUpperCase(),
    observerShortKey: observer.shortKey,
    firstSeenAt,
    lastSeenAt: firstSeenAt,
    count: 1,
    path: hops.map((hop) => hop.hash),
    pathHops: hops.map((hop, index) => ({
      hash: hop.hash,
      label: hop.label || hop.hash,
      key: hop.key || '',
      resolved: Boolean(hop.key),
      hasLocation: hop.lat != null,
      lat: hop.lat ?? null,
      lon: hop.lon ?? null,
      isTerminal: index === hops.length - 1,
    })),
  };
}

for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
  test(`a 2-byte receipt path is drawn on the coverage map at ${viewport.width}px`, async ({ page }) => {
    await page.setViewportSize(viewport);
    const west = mapObserver(MAP_TEST_KEYS.target, 'West Observer', 0, 2, 'West County', 'West');
    const east = mapObserver(MAP_TEST_KEYS.outside, 'East Observer', 0.5, 6, 'East County', 'East');
    const now = Date.now();
    const twoByte = pathReceipt(west, [
      { hash: 'AAAA', label: 'Alpha Rptr', key: 'a'.repeat(64), lat: 0, lon: -2 },
      { hash: 'BBBB' },
      { hash: 'CCCC', label: 'Charlie Rptr', key: 'c'.repeat(64), lat: 0, lon: 0 },
      { hash: '1111', label: west.label, key: west.key, lat: 0, lon: 2 },
    ], now - 5000);
    // Every hop located, but 1-byte: no map is offered.
    const oneByte = pathReceipt(east, [
      { hash: 'AA', label: 'Alpha Rptr', key: 'a'.repeat(64), lat: 0, lon: -2 },
      { hash: '22', label: east.label, key: east.key, lat: 0.5, lon: 6 },
    ], now - 4000);
    await openMockMapSession(page, [west, east], [west, east], 'test-carto-key', {
      seenKeys: [west.key, east.key],
      receipts: [twoByte, oneByte],
    });
    await page.locator('#additional-info-toggle').click();

    const card = (label) => page.locator('#receipts .receipt-card', { hasText: label });
    const westButton = card('West Observer').locator('[data-receipt-path]');
    await expect(westButton).toHaveText('Show path on map');
    await expect(westButton).toHaveAttribute('aria-pressed', 'false');
    await expect(card('East Observer').locator('[data-receipt-path]')).toHaveCount(0);
    await expect(page.locator('#observer-map .receipt-path-point')).toHaveCount(0);

    await westButton.click();
    await expect(westButton).toHaveText('Hide path on map');
    await expect(westButton).toHaveAttribute('aria-pressed', 'true');
    await expect(card('West Observer').locator('.receipt-map-note')).toContainText(
      'straight lines between the 3 of 4 hops with a known position, not the radio path',
    );

    // Three located hops, BBBB has no position: Alpha to Charlie is dashed
    // because it passes through it, Charlie to the observer is solid.
    const points = page.locator('#observer-map .receipt-path-point');
    await expect(points).toHaveCount(3);
    await expect(page.locator('#observer-map .receipt-path-point--first')).toHaveCount(1);
    await expect(page.locator('#observer-map .receipt-path-point--observer')).toHaveCount(1);
    const legs = page.locator('#observer-map path.receipt-path-leg');
    await expect(legs).toHaveCount(2);
    expect(await legs.evaluateAll((paths) => paths.map((path) => path.classList.contains('receipt-path-leg--gap'))))
      .toEqual([true, false]);
    expect(await page.locator('#observer-map .receipt-path-leg--gap').evaluate((path) => getComputedStyle(path).strokeDasharray))
      .not.toBe('none');

    // The map frames the path: every point inside the map. Map and points are
    // measured in one evaluate, polled, because the toggle may still be
    // smooth-scrolling the map into view.
    const pointsInsideMap = () => page.evaluate(() => {
      const map = document.querySelector('#observer-map').getBoundingClientRect();
      return [...document.querySelectorAll('#observer-map .receipt-path-point')].every((el) => {
        const r = el.getBoundingClientRect();
        const x = r.left + r.width / 2;
        const y = r.top + r.height / 2;
        return x > map.left && x < map.right && y > map.top && y < map.bottom;
      });
    });
    await expect.poll(pointsInsideMap, { timeout: 5000 }).toBe(true);

    // Toggling off removes it.
    await westButton.click();
    await expect(westButton).toHaveText('Show path on map');
    await expect(points).toHaveCount(0);
    await expect(legs).toHaveCount(0);

    // A region filter that hides the card drops the path with it, and clearing
    // the filter does not bring it back.
    await westButton.click();
    await expect(points).toHaveCount(3);
    await openRegions(page);
    await page.locator('.region-btn--group', { hasText: 'East' }).first().click();
    await expect(card('West Observer')).toHaveCount(0);
    await expect(points).toHaveCount(0);
    await openRegions(page);
    await page.locator('#region-filter .region-btn', { hasText: 'All' }).first().click();
    await expect(card('West Observer').locator('[data-receipt-path]')).toHaveText('Show path on map');
    await expect(points).toHaveCount(0);
  });
}

// 1.1.0 regional scoring fixture: North Bay (Sonoma x3, Napa) and Peninsula
// (San Mateo) under the Bay Area parent; Valley (Fresno) in the directory but
// not active when the code was created.
function scopeFixture() {
  const key = (digit) => digit.repeat(64);
  const inBayArea = (observer) => ({ ...observer, regionParent: 'Bay Area' });
  const sonoma = [
    inBayArea(mapObserver(key('a'), 'Sonoma One', 38.29, -122.46, 'Sonoma', 'North Bay')),
    inBayArea(mapObserver(key('b'), 'Sonoma Two', 38.30, -122.47, 'Sonoma', 'North Bay')),
    inBayArea(mapObserver(key('c'), 'Sonoma Three', 38.31, -122.48, 'Sonoma', 'North Bay')),
  ];
  const napa = inBayArea(mapObserver(key('d'), 'Napa One', 38.30, -122.29, 'Napa', 'North Bay'));
  const sanMateo = inBayArea(mapObserver(key('e'), 'San Mateo One', 37.56, -122.32, 'San Mateo', 'Peninsula'));
  // In the directory but not active when the code was created.
  const fresno = mapObserver(key('f'), 'Fresno One', 36.74, -119.79, 'Fresno', 'Valley');
  const directory = [...sonoma, napa, sanMateo, fresno];
  const expected = [...sonoma, napa, sanMateo];
  const seenKeys = [key('a'), key('b'), key('d'), key('e')];

  const score = (observedCount, expectedCount, healthLabel, regionCoverage = null) => {
    const healthRated = expectedCount >= 3;
    return {
      observedCount,
      expectedCount,
      healthPercent: Math.round((observedCount / expectedCount) * 100),
      healthMeasured: true,
      healthRated,
      healthUnratedReason: healthRated ? null : 'target-too-small',
      healthLabel: healthRated ? healthLabel : 'NOT RATED',
      regionCoverage,
    };
  };
  const coverage = (places) => ({
    reached: places.filter(([, , seenCount]) => seenCount > 0).length,
    total: places.length,
    places: places.map(([name, observerCount, seenCount]) => ({ code: placeCode(name), name, observerCount, seenCount })),
  });
  const byName = (entries) => entries.map(([name, observerCount, seenCount]) => [name, observerCount, seenCount]);

  // scopeScores is keyed by place code (1.2.0). Regions Reached for All counts
  // the top-level places; Valley had nobody active, so it is not counted.
  const session = {
    useCount: 1,
    matchedAt: Date.now(),
    minScoringSet: 3,
    ...score(4, 5, 'GOOD', coverage(byName([['Bay Area', 5, 4]]))),
    scopeScores: {
      bayarea: score(4, 5, 'GOOD', coverage(byName([['North Bay', 4, 3], ['Peninsula', 1, 1]]))),
      northbay: score(3, 4, 'GOOD', coverage(byName([['Napa', 1, 1], ['Sonoma', 3, 2]]))),
      peninsula: score(1, 1, 'VERY HEALTHY', coverage(byName([['San Mateo', 1, 1]]))),
      sonoma: score(2, 3, 'GOOD'),
      napa: score(1, 1, 'VERY HEALTHY'),
      sanmateo: score(1, 1, 'VERY HEALTHY'),
    },
    shareUrl: '/share/map-session',
  };
  return { directory, expected, seenKeys, session };
}

test('a code made while nobody was live says who heard it, with no percentage', async ({ page }) => {
  // MHC-A0EEDE: made before the broker reconnected, it read 58 of 58. Until
  // the live list is taken the server marks it live-list-loading.
  const { directory, expected, seenKeys } = scopeFixture();
  const unscored = (observedCount, healthUnratedReason) => ({
    observedCount,
    expectedCount: observedCount,
    healthPercent: 100,
    healthMeasured: true,
    healthRated: false,
    healthUnratedReason,
    healthLabel: 'NOT RATED',
    regionCoverage: null,
  });
  const session = {
    useCount: 1,
    matchedAt: Date.now(),
    minScoringSet: 3,
    ...unscored(4, 'live-list-loading'),
    scopeScores: { bayarea: unscored(4, 'live-list-loading') },
    shareUrl: '/share/map-session',
  };
  await page.setViewportSize({ width: 390, height: 900 });
  await openMockMapSession(page, directory, expected, 'test-carto-key', { seenKeys, session });
  await expect(page.locator('#health-label')).toHaveText('Heard by 4 observers');
  await expect(page.locator('#health-percent')).toHaveText('--');
  await expect(page.locator('#observed-count')).toHaveText('4');
  await expect(page.locator('#health-note')).toContainText('still loading the list of live observers');
  await expect(page.locator('#health-note')).toBeVisible();
});

test('region chips switch the score between scopes and back to All', async ({ page }) => {
  // The chips pick which scope the score is read for. The code and the
  // receipts never change; scopeScores carries one score per place.
  const { directory, expected, seenKeys, session } = scopeFixture();
  await page.setViewportSize({ width: 390, height: 900 });
  await openMockMapSession(page, directory, expected, 'test-carto-key', { seenKeys, session });

  const headline = page.locator('#health-label');
  const percent = page.locator('#health-percent');
  const reached = page.locator('#observed-count');
  const scope = page.locator('#health-scope');
  const regions = page.locator('#region-coverage');
  const regionsCard = page.locator('#region-coverage-card');
  const note = page.locator('#health-note');
  const chip = (name) => page.locator(`#region-filter .region-btn[data-place="${placeCode(name)}"]`);

  // All.
  await expect(headline).toHaveText('GOOD');
  await expect(percent).toHaveText('80%');
  await expect(reached).toHaveText('4 / 5');
  await expect(scope).toHaveText('Scored for all observers');
  await expect(regions).toHaveText('1 / 1');
  await expect(regions).toHaveAttribute('title', 'Reached: Bay Area (4/5)');
  await expect(note).toBeHidden();

  // A top-level place: Regions Reached counts its children.
  await openRegions(page);
  await chip('Bay Area').click();
  await expect(scope).toHaveText('Scored for Bay Area');
  await expect(reached).toHaveText('4 / 5');
  await expect(regions).toHaveText('2 / 2');

  // A level down: Regions Reached now counts its counties.
  await openRegions(page);
  await chip('North Bay').click();
  await expect(headline).toHaveText('GOOD');
  await expect(percent).toHaveText('75%');
  await expect(reached).toHaveText('3 / 4');
  await expect(scope).toHaveText('Scored for North Bay');
  await expect(regions).toHaveText('2 / 2');
  await expect(regions).toHaveAttribute('title', 'Reached: Napa (1/1), Sonoma (2/3)');

  // A county: no Regions Reached below it.
  await openRegions(page);
  await chip('Sonoma').click();
  await expect(percent).toHaveText('67%');
  await expect(reached).toHaveText('2 / 3');
  await expect(scope).toHaveText('Scored for Sonoma');
  await expect(regionsCard).toBeHidden();

  // A one-observer county: count and percentage, no grade word.
  await openRegions(page);
  await chip('Napa').click();
  await expect(headline).toHaveText('Small sample: 1 observer');
  await expect(headline).not.toHaveClass(/health-/);
  await expect(percent).toHaveText('100%');
  await expect(reached).toHaveText('1 / 1');
  await expect(note).toHaveText('1 observer in Napa was active, fewer than the 3 needed for a grade. The percentage is what was heard.');
  // The headline wraps between words at 390px, never past the card.
  const fits = await headline.evaluate((el) => el.scrollWidth <= el.clientWidth + 1);
  expect(fits).toBe(true);

  // A place nobody in it was active for.
  await openRegions(page);
  await chip('Valley').click();
  await expect(headline).toHaveText('No active observers');
  await expect(percent).toHaveText('--');
  await expect(reached).toHaveText('0 / 0');
  await expect(note).toHaveText('No observers in Valley were active when this code was created, so there is nothing to score here.');
  await expect(regionsCard).toBeVisible();
  await expect(regions).toHaveText('--');

  // Back to All: the All score, whatever was picked before.
  await openRegions(page);
  await page.locator('#region-filter .region-btn--all').click();
  await expect(headline).toHaveText('GOOD');
  await expect(percent).toHaveText('80%');
  await expect(reached).toHaveText('4 / 5');
  await expect(scope).toHaveText('Scored for all observers');
  await expect(note).toBeHidden();
});

test('a region never reaches the share link or the address bar', async ({ page }) => {
  // 1.1.0 decision: links and the address bar carry no region, for the sharer
  // and the recipient alike. A shared link always opens on All, and choosing a
  // region changes only this view.
  await page.addInitScript(() => {
    window.__shareCalls = [];
    navigator.share = async (payload) => {
      window.__shareCalls.push(payload);
    };
  });
  const { directory, expected, seenKeys, session } = scopeFixture();
  await openMockMapSession(page, directory, expected, 'test-carto-key', { seenKeys, session });
  await expect(page).toHaveURL(/\/share\/map-session$/);
  await expect(page.locator('#health-scope')).toHaveText('Scored for all observers');

  await page.locator('#region-filter .region-btn[data-place="bayarea"]').click();
  await page.locator('#region-filter .region-btn[data-place="northbay"]').click();
  await expect(page.locator('#health-scope')).toHaveText('Scored for North Bay');
  await page.locator('#region-filter .region-btn[data-place="sonoma"]').click();
  await page.locator('#region-filter .region-btn[data-place="bayarea"]').click();
  await expect(page).toHaveURL(/\/share\/map-session$/);

  await page.getByRole('button', { name: 'Share' }).click();
  await expect(page.getByRole('button', { name: 'Shared' })).toBeVisible();
  const [shared] = await page.evaluate(() => window.__shareCalls);
  // The fixture's shareUrl is relative; it must come back exactly as stored.
  expect(shared.url).toBe('/share/map-session');
});

// Every level of outline, as /api/region-locator serves them: each place with
// its parent and, where it has one, its MeshCore scope. Boxes, not counties,
// so each test point is unambiguous.
function locatorFeature(name, parent, scope, west, south, east, north) {
  return boundaryFeature(name, west, south, east, north, parent, scope ? { scope } : {});
}

const LOCATOR_FIXTURE = [
  locatorFeature('Bay Area', null, null, -123, 37, -122, 39),
  locatorFeature('North Bay', 'Bay Area', null, -122.9, 38.1, -122.1, 38.85),
  locatorFeature('Peninsula', 'Bay Area', 'peninsula', -122.55, 37.1, -122.1, 37.7),
  locatorFeature('Sonoma', 'North Bay', 'sonoma', -122.9, 38.1, -122.35, 38.85),
  locatorFeature('Napa', 'North Bay', 'napa', -122.35, 38.1, -122.1, 38.85),
  locatorFeature('San Mateo', 'Peninsula', null, -122.55, 37.1, -122.1, 37.7),
];

test('Use my location picks the subregion chip and offers to widen a small one', async ({ page, context }) => {
  // 1.1.0 location opt-in. The point is tested in the browser; the chip it
  // picks behaves exactly like a click, and the URL never changes.
  await context.grantPermissions(['geolocation']);
  await context.setGeolocation({ latitude: 38.30, longitude: -122.29, accuracy: 30 }); // Napa
  const { directory, expected, seenKeys, session } = scopeFixture();
  await openMockMapSession(page, directory, expected, 'test-carto-key', { seenKeys, session, boundaries: LOCATOR_FIXTURE });

  const status = page.locator('#region-locate .region-locate__status');
  await expect(page.getByRole('button', { name: 'Use my location' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Use map center' })).toBeVisible();
  // On the map, under the zoom buttons, not in a row above it.
  await expect(page.locator('#observer-map .leaflet-top.leaflet-left #map-locate-control [data-locate]')).toHaveCount(2);
  await expect(page.locator('#region-filter [data-locate]')).toHaveCount(0);
  await expect(status).toBeEmpty();

  // Napa has one observer: below the minimum of 3, so the note offers North Bay.
  await page.getByRole('button', { name: 'Use my location' }).click();
  await expect(status).toContainText('Napa, from your location.');
  await expect(page.locator('#region-filter .region-btn--child', { hasText: 'Napa' }).first()).toHaveClass(/\bactive\b/);
  await expect(page.locator('#health-scope')).toHaveText('Scored for Napa');
  await expect(page).toHaveURL(/\/share\/map-session$/);
  // A shared result is not where a test is sent from: no channel suggestion.
  await expect(status).not.toContainText('Send to');

  await page.getByRole('button', { name: 'Widen to North Bay (4 observers)' }).click();
  await expect(status).toHaveText('North Bay, widened from Napa.');
  await expect(page.locator('#health-scope')).toHaveText('Scored for North Bay');
  await expect(page).toHaveURL(/\/share\/map-session$/);

  // Sonoma has three: no widen offer.
  await context.setGeolocation({ latitude: 38.29, longitude: -122.46, accuracy: 30 });
  await page.getByRole('button', { name: 'Use my location' }).click();
  await expect(status).toHaveText('Sonoma, from your location.');
  await expect(page.locator('#health-scope')).toHaveText('Scored for Sonoma');
  await expect(page.getByRole('button', { name: /^Widen to/ })).toHaveCount(0);

  // A chip click overrides the pick and clears its note.
  await page.locator('#region-filter .region-btn--all').first().click();
  await expect(status).toBeEmpty();
  await expect(page.locator('#health-scope')).toHaveText('Scored for all observers');

  // Off the coast: nothing to pick, and the selection is left alone.
  await context.setGeolocation({ latitude: 37.9, longitude: -123.6, accuracy: 3000 });
  await page.getByRole('button', { name: 'Use my location' }).click();
  await expect(status).toHaveText('Your location is outside the regions on the map.');
  await expect(page.locator('#health-scope')).toHaveText('Scored for all observers');
  await expect(page).toHaveURL(/\/share\/map-session$/);
});

test('the locator loads coarse and fetches full detail only near a border', async ({ page, context }) => {
  // 1.2.0: the first press fetches every level coarse. Mid-Napa is far from
  // every edge, so nothing more is fetched; 300 m from the Sonoma-Napa line the
  // two places on that line are fetched at full detail before the point is tested.
  await context.grantPermissions(['geolocation']);
  await context.setGeolocation({ latitude: 38.30, longitude: -122.29, accuracy: 30 });
  const { directory, expected, seenKeys, session } = scopeFixture();
  await openMockMapSession(page, directory, expected, 'test-carto-key', {
    seenKeys, session, boundaries: LOCATOR_FIXTURE, mapDetail: false,
  });
  const locator = [];
  page.on('request', (request) => {
    if (request.url().includes('/api/region-locator')) locator.push(new URL(request.url()).search);
  });
  const status = page.locator('#region-locate .region-locate__status');

  await page.getByRole('button', { name: 'Use my location' }).click();
  await expect(status).toContainText('Napa, from your location.');
  expect(locator).toEqual(['?detail=coarse']);

  await context.setGeolocation({ latitude: 38.30, longitude: -122.3534, accuracy: 30 });
  await page.getByRole('button', { name: 'Use my location' }).click();
  await expect(status).toHaveText('Sonoma, from your location.');
  expect(locator).toHaveLength(2);
  const codes = new URLSearchParams(locator[1]).get('code').split(',').sort();
  const byName = Object.fromEntries(LOCATOR_FIXTURE.map((feature) => [feature.properties.name, feature.properties.code]));
  expect(codes).toEqual([byName.Napa, byName.Sonoma].sort());

  // Once full, a place is not fetched again.
  await page.getByRole('button', { name: 'Use my location' }).click();
  await expect(status).toHaveText('Sonoma, from your location.');
  expect(locator).toHaveLength(2);
});

test('Use map center works without location permission', async ({ page }) => {
  // No permission granted: the browser declines, and the note points at the
  // map-center button, which needs none.
  const { directory, expected, seenKeys, session } = scopeFixture();
  await openMockMapSession(page, directory, expected, 'test-carto-key', {
    seenKeys,
    session,
    boundaries: [
      // One box over the whole state, so wherever the map settles is inside it.
      locatorFeature('Bay Area', null, null, -126, 32, -113, 43),
      locatorFeature('North Bay', 'Bay Area', null, -126, 32, -113, 43),
      locatorFeature('Sonoma', 'North Bay', 'sonoma', -126, 32, -113, 43),
    ],
  });
  const status = page.locator('#region-locate .region-locate__status');

  await page.getByRole('button', { name: 'Use my location' }).click();
  await expect(status).toContainText('Try Use map center.');
  await expect(page.locator('#health-scope')).toHaveText('Scored for all observers');

  await page.getByRole('button', { name: 'Use map center' }).click();
  await expect(status).toHaveText('Sonoma, from the map center.');
  await expect(page.locator('#health-scope')).toHaveText('Scored for Sonoma');
});

test('on the dashboard a located subregion suggests its regional channel', async ({ page, context }) => {
  await context.grantPermissions(['geolocation']);
  await context.setGeolocation({ latitude: 38.29, longitude: -122.46, accuracy: 2500 });
  await routeRegionOutlines(page, LOCATOR_FIXTURE);
  const { directory } = scopeFixture();
  await page.addInitScript(() => {
    window.WebSocket = class {
      addEventListener() {}
      close() {}
    };
  });
  await page.route('**/api/bootstrap', (route) => {
    const bootstrap = mapBootstrap(directory);
    bootstrap.testChannel = {
      ...bootstrap.testChannel,
      regional: { names: ['slo-health-check', 'sonoma-health-check'] },
    };
    return route.fulfill({ contentType: 'application/json', body: JSON.stringify(bootstrap) });
  });
  await page.goto('/app');

  await page.getByRole('button', { name: 'Use my location' }).click();
  const status = page.locator('#region-locate .region-locate__status');
  await expect(status).toContainText('Sonoma, from your location. Approximate location (about 3 km).');
  await expect(status).toContainText('Testing Sonoma? Send to #sonoma-health-check.');
  // The dashboard has no share route, so the address bar is left alone.
  await expect(page).toHaveURL(/\/app$/);

  // Napa has no regional channel in this list, so no suggestion.
  await context.setGeolocation({ latitude: 38.30, longitude: -122.29, accuracy: 30 });
  await page.getByRole('button', { name: 'Use my location' }).click();
  await expect(status).toContainText('Napa, from your location.');
  await expect(status).not.toContainText('Send to');
});

test('coverage map omits observers with 0,0 coordinates', async ({ page }) => {
  const target = mapObserver(MAP_TEST_KEYS.target, 'Target Observer', 42.3601, -71.0589, 'BOS');
  const zero = mapObserver(MAP_TEST_KEYS.zero, 'Zero Observer', 0, 0, 'BOS');

  await openMockMapSession(page, [target, zero], [target, zero]);

  await expect(page.locator('#map-observer-note')).toHaveText('0/1 mapped observers reached.');
  await expect(page.locator('#observer-map .leaflet-marker-icon')).toHaveCount(1);
});

test('dark coverage map requests CARTO tiles with the configured key', async ({ page }) => {
  const target = mapObserver(MAP_TEST_KEYS.target, 'Target Observer', 37.8044, -122.2712, 'East Bay');
  const cartoRequests = [];
  const cartoReferers = [];
  await page.route('https://*.basemaps.cartocdn.com/**', async (route) => {
    // Read the header first so a request and its referer are recorded together.
    const referer = await route.request().headerValue('referer');
    cartoReferers.push(referer);
    cartoRequests.push(route.request().url());
    await route.abort();
  });

  await openMockMapSession(page, [target], [target]);

  await expect.poll(() => cartoRequests.length).toBeGreaterThan(0);
  // Upstream dc3fe057: a website-restricted key needs the origin, and only the
  // origin; the page itself keeps no-referrer.
  const origin = `${new URL(page.url()).origin}/`;
  expect(cartoReferers.length).toBeGreaterThan(0);
  expect(cartoReferers.every((referer) => referer === origin)).toBe(true);
  await expect(page.locator('#observer-map img.leaflet-tile').first()).toHaveAttribute('referrerpolicy', 'strict-origin');
  expect(cartoRequests[0]).toContain('dark_all');
  expect(cartoRequests[0]).toContain('key=test-carto-key');
  // CARTO does serve a fourth subdomain, so the layer is entitled to use it.
  const cartoHosts = new Set(cartoRequests.map((url) => new URL(url).host));
  for (const host of cartoHosts) {
    expect(host).toMatch(/^[abcd]\.basemaps\.cartocdn\.com$/);
  }
});

test('dark dashboard falls back to OpenStreetMap without a CARTO key', async ({ page }) => {
  const target = mapObserver(MAP_TEST_KEYS.target, 'Target Observer', 37.8044, -122.2712, 'East Bay');
  const cartoRequests = [];
  const osmRequests = [];
  await page.route('https://*.basemaps.cartocdn.com/**', async (route) => {
    cartoRequests.push(route.request().url());
    await route.abort();
  });
  const osmReferers = [];
  await page.route('https://*.tile.openstreetmap.org/**', async (route) => {
    const referer = await route.request().headerValue('referer');
    osmReferers.push(referer);
    osmRequests.push(route.request().url());
    await route.abort();
  });

  await openMockMapSession(page, [target], [target], '');

  await expect.poll(() => osmRequests.length).toBeGreaterThan(0);
  expect(cartoRequests).toHaveLength(0);
  // Only CARTO tiles get the origin; OpenStreetMap keeps the page's no-referrer.
  expect(osmReferers.length).toBeGreaterThan(0);
  expect(osmReferers.every((referer) => referer === null)).toBe(true);
  // d.tile.openstreetmap.org has no DNS record, so requesting it means roughly a
  // quarter of the basemap silently fails to load for real users. The layer used
  // to hardcode CARTO's 'abcd' for both providers.
  const osmHosts = [...new Set(osmRequests.map((url) => new URL(url).host))].sort();
  expect(osmHosts).not.toContain('d.tile.openstreetmap.org');
  for (const host of osmHosts) {
    expect(host).toMatch(/^[abc]\.tile\.openstreetmap\.org$/);
  }
});

// Upstream 6126ea28, adapted to the fork's healthMeasured flag.
test('signal quality separates waiting, unavailable readings and reported readings', async ({ page }) => {
  const target = mapObserver(MAP_TEST_KEYS.target, 'Signal Observer', 37.8044, -122.2712, 'East Bay');
  await openMockMapSession(page, [target], [target]);
  const session = (extra) => ({ ...mapSession([target]), healthMeasured: false, healthLabel: 'WAITING', ...extra });
  await page.route('**/api/sessions/map-session', (route) => route.fulfill({ json: session() }));
  await page.reload();
  await expect(page.locator('#signal-quality')).toHaveText('--');
  await expect(page.locator('#signal-quality-label')).toHaveText('Awaiting telemetry.');

  const receipt = { observerKey: target.key, firstSeenAt: Date.now(), lastSeenAt: Date.now(), path: [], rssi: null, snr: null };
  await page.route('**/api/sessions/map-session', (route) => route.fulfill({ json: session({
    healthMeasured: true, healthLabel: 'POOR', matchedAt: Date.now(), observedCount: 1, receipts: [receipt],
  }) }));
  await page.reload();
  await expect(page.locator('#signal-quality')).toHaveText('--');
  await expect(page.locator('#signal-quality-label')).toHaveText('Signal data unavailable.');

  await page.route('**/api/sessions/map-session', (route) => route.fulfill({ json: session({
    healthMeasured: true, healthLabel: 'POOR', matchedAt: Date.now(), observedCount: 1,
    receipts: [{ ...receipt, rssi: -90, snr: 0 }],
  }) }));
  await page.reload();
  await expect(page.locator('#signal-quality')).toHaveText(/\d+%/);
  await expect(page.locator('#signal-quality-label')).not.toHaveText(/Awaiting|unavailable/);
});

// Bridged copies (brief section D): the card says so, the distance block names the
// bridge leg it left out, and the map draws that leg in long dashes, not as radio.
test('a bridged receipt is labelled and its bridge leg is marked on card and map', async ({ page }) => {
  const west = mapObserver(MAP_TEST_KEYS.target, 'West Observer', 0, 2, 'West County', 'West');
  const east = mapObserver(MAP_TEST_KEYS.outside, 'East Observer', 0.5, 6, 'East County', 'East');
  const now = Date.now();
  const direct = pathReceipt(east, [
    { hash: 'AAAA', label: 'Alpha Rptr', key: 'a'.repeat(64), lat: 0, lon: -2 },
    { hash: '2222', label: east.label, key: east.key, lat: 0.5, lon: 6 },
  ], now - 5000);
  const bridged = {
    ...pathReceipt(west, [
      { hash: 'AAAA', label: 'Alpha Rptr', key: 'a'.repeat(64), lat: 0, lon: -2 },
      { hash: 'BBBB', label: 'Last Near Hop', key: 'b'.repeat(64), lat: 0, lon: -1 },
      { hash: 'CCCC', label: 'Bridge Node', key: 'c'.repeat(64), lat: 0, lon: 1 },
      { hash: '1111', label: west.label, key: west.key, lat: 0, lon: 2 },
    ], now - 4000),
    viaBridge: true,
    bridgeHopIndex: 1,
    pathBridgeLeg: {
      fromHash: 'BBBB', toHash: 'CCCC', fromLabel: 'Last Near Hop', toLabel: 'Bridge Node',
      fromKey: 'b'.repeat(64), toKey: 'c'.repeat(64),
    },
    pathDistance: 138,
    pathDistanceText: '138 mi',
    pathSpannedHopCount: 2,
    pathDistanceSegments: [
      { fromHash: 'AAAA', toHash: 'BBBB', fromLabel: 'Alpha Rptr', toLabel: 'Last Near Hop', fromKey: 'a'.repeat(64), toKey: 'b'.repeat(64), skippedHops: [], skippedHopCount: 0, estimated: false, distance: 69, distanceText: '69 mi' },
      { fromHash: 'CCCC', toHash: '1111', fromLabel: 'Bridge Node', toLabel: west.label, fromKey: 'c'.repeat(64), toKey: west.key, skippedHops: [], skippedHopCount: 0, estimated: false, distance: 69, distanceText: '69 mi' },
    ],
  };
  await openMockMapSession(page, [west, east], [west, east], 'test-carto-key', {
    seenKeys: [west.key, east.key],
    receipts: [direct, bridged],
  });
  await page.locator('#additional-info-toggle').click();

  const card = (label) => page.locator('#receipts .receipt-card', { hasText: label });
  await expect(card('West Observer').locator('.receipt-bridge')).toHaveText('Heard via bridge');
  await expect(card('East Observer').locator('.receipt-bridge')).toHaveCount(0);
  await expect(card('West Observer').locator('.receipt-distance__bridge'))
    .toHaveText(/^Bridge leg Last Near Hop \(BBBB\)\s+to Bridge Node \(CCCC\)\s+not counted$/);

  await card('West Observer').locator('[data-receipt-path]').click();
  const legs = page.locator('#observer-map path.receipt-path-leg');
  await expect(legs).toHaveCount(3);
  expect(await legs.evaluateAll((paths) => paths.map((path) => path.classList.contains('receipt-path-leg--bridge'))))
    .toEqual([false, true, false]);
  await expect(card('West Observer').locator('.receipt-map-note'))
    .toContainText('The long-dashed leg is the bridge, not a radio hop.');
  const dashes = await page.locator('#observer-map .receipt-path-leg--bridge')
    .evaluate((path) => getComputedStyle(path).strokeDasharray);
  expect(dashes).not.toBe('none');
});

// MeshCore routing scope (bayarea.17): one summary line for the code and one line per
// receipt card. Display only, so the score fields are left exactly as the server sent them.
test('MeshCore scope lines summarise the code and label each heard copy', async ({ page }) => {
  const first = mapObserver(MAP_TEST_KEYS.target, 'Scope Observer A', 37.8044, -122.2712, 'East Bay');
  const second = mapObserver(MAP_TEST_KEYS.neighbour, 'Scope Observer B', 37.7749, -122.4194, 'San Francisco');
  await openMockMapSession(page, [first, second], [first, second]);
  const now = Date.now();
  const receipt = (observer, meshcoreScopes) => ({
    observerKey: observer.key, observerLabel: observer.name, observerName: observer.name,
    firstSeenAt: now, lastSeenAt: now, count: 1, path: [], rssi: -80, snr: 5, meshcoreScopes,
  });
  const session = (receipts) => ({
    ...mapSession([first, second]), healthMeasured: true, healthLabel: 'POOR', matchedAt: now,
    observedCount: receipts.length, receipts,
  });

  await page.route('**/api/sessions/map-session', (route) => route.fulfill({ json: session([]) }));
  await page.reload();
  await expect(page.locator('#meshcore-scopes')).toHaveText('No receipts yet.');

  await page.route('**/api/sessions/map-session', (route) => route.fulfill({ json: session([
    receipt(first, [{ state: 'known', names: ['#bayarea'] }, { state: 'unscoped', names: [] }]),
    receipt(second, [{ state: 'unscoped', names: [] }]),
  ]) }));
  await page.reload();
  await expect(page.locator('#meshcore-scopes')).toHaveText('Unscoped (2) · bayarea (1)');
  const scopeLine = (name) => page.locator('#receipts .receipt-card', { hasText: name }).locator('.receipt-scope');
  await expect(page.locator('#receipts .receipt-scope')).toHaveCount(2);
  await expect(scopeLine('Scope Observer A')).toHaveText('Scope: bayarea · Unscoped');
  await expect(scopeLine('Scope Observer B')).toHaveText('Scope: Unscoped');

  // Receipts stored before scopes were recorded, and scoped copies with no matching name.
  await page.route('**/api/sessions/map-session', (route) => route.fulfill({ json: session([
    receipt(first, undefined),
    receipt(second, [{ state: 'unknown', names: [] }, { state: 'ambiguous', names: ['#a', '#b'] }]),
  ]) }));
  await page.reload();
  await expect(page.locator('#meshcore-scopes')).toHaveText(
    'Ambiguous: a or b (1) · Not recorded (1) · Scoped, name not listed (1)',
  );
  await expect(scopeLine('Scope Observer A')).toHaveText('Scope: Not recorded');
  await expect(scopeLine('Scope Observer B')).toHaveText('Scope: Scoped, name not listed · Ambiguous: a or b');
});

// Regional test channels (bayarea.19): intended scope against heard scope, from the
// server's scopeCheck. Hidden on the primary channel, where scopeCheck is null.
test('intended-scope line reports a regional channel session against its heard copies', async ({ page }) => {
  const first = mapObserver(MAP_TEST_KEYS.target, 'Region Observer A', 37.8044, -122.2712, 'East Bay');
  await openMockMapSession(page, [first], [first]);
  // The share page keeps this panel collapsed, so the attribute is what is checked.
  const note = page.locator('#scope-check-note');
  await expect(note).toHaveAttribute('hidden', '');
  const session = (scopeCheck) => ({
    ...mapSession([first]), healthMeasured: true, matchedAt: Date.now(),
    channelName: 'slo-healthcheck', intendedScope: '#slo', scopeCheck,
  });
  const counts = (values) => ({ asIntended: 0, ambiguous: 0, unscoped: 0, other: 0, unrecorded: 0, ...values });
  for (const [check, text] of [
    [{ verdict: 'waiting', counts: counts({}), otherNames: [] }, 'slo, waiting for receipts'],
    [{ verdict: 'as-intended', counts: counts({ asIntended: 3, ambiguous: 1 }), otherNames: [] },
      'slo, heard as intended (4 copies, 1 through an ambiguous match)'],
    [{ verdict: 'not-as-intended', counts: counts({ unscoped: 1 }), otherNames: [] },
      'slo, not as intended: 1 copy unscoped'],
    [{ verdict: 'mixed', counts: counts({ asIntended: 2, unscoped: 1, other: 2 }), otherNames: ['#sf', '(unlisted)'] },
      'slo, mixed: 2 copies as intended, 1 copy unscoped, 2 copies under sf or (unlisted)'],
  ]) {
    await page.route('**/api/sessions/map-session', (route) => route.fulfill({ json: session({ intended: '#slo', ...check }) }));
    await page.reload();
    await expect(page.locator('#scope-check')).toHaveText(text);
    await expect(note).not.toHaveAttribute('hidden', '');
  }
});

test('step 1 offers the regional channels when the server lists them', async ({ page }) => {
  // Only /api/bootstrap is rewritten below; the real socket's snapshot would
  // carry the smoke server's empty list and, with the poll slowed to once a
  // minute while the socket is healthy, nothing would put the names back.
  await page.addInitScript(() => {
    window.WebSocket = class {
      addEventListener() {}
      close() {}
    };
  });
  await page.goto('/app');
  // The smoke server loads no scope names, so the note stays hidden by default.
  await expect(page.locator('#regional-channel-note')).toBeHidden();
  await page.route('**/api/bootstrap', async (route) => {
    const response = await route.fetch();
    const body = await response.json();
    body.testChannel.regional = { count: 3, names: ['sf-health-check', 'slo-health-check', 'sonoma-health-check'] };
    await route.fulfill({ response, json: body });
  });
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 900 });
    await page.reload();
    const note = page.locator('#regional-channel-note');
    await expect(note).toBeVisible();
    await expect(page.locator('#regional-channel-pattern')).toHaveText('#region-health-check');
    await expect(page.locator('#regional-channel-example')).toHaveText('#slo-health-check');
    await expect(note.locator('summary')).toHaveText('Testing within a region?');
    await expect(page.locator('#regional-channel-pattern')).toBeHidden();
    await expect(page.locator('#regional-channel-names')).toBeHidden();
    await note.locator('summary').click();
    await expect(page.locator('#regional-channel-pattern')).toBeVisible();
    await expect(page.locator('#regional-channel-names')).toHaveText('sf, slo, sonoma');
  }
});

// The lede is prose with an inline channel chip in the middle. It was styled by a
// rule shared with .session-share-invite, which made the paragraph a flex
// container: its three spans became flex items, so a 390px viewport rendered them
// as three ragged columns and desktop showed 16px holes around the chip.
test('hero lede stays one text flow with the channel chip inline', async ({ page }) => {
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto('/app');
    const lede = page.locator('.dock-lede').first();
    if (width <= 720) {
      // 1.4.0: phones drop the app page's lede (it repeats the three steps)
      // so the map starts higher.
      await expect(lede).toBeHidden();
      continue;
    }
    await expect(lede).toBeVisible();

    const layout = await lede.evaluate((el) => ({
      display: getComputedStyle(el).display,
      chipDisplay: getComputedStyle(el.querySelector('#hero-channel')).display,
      // First and last line box of each part of the sentence.
      parts: [...el.children].map((child) => {
        const rects = [...child.getClientRects()].map(({ left, right, top, bottom }) => ({ left, right, top, bottom }));
        return { first: rects[0], last: rects.at(-1) };
      }),
    }));
    expect(layout.display).toBe('block');
    expect(layout.chipDisplay).toBe('inline');
    // Each part starts where the previous one ends: beside it with at most a word
    // space between, or on the next line. Holds however the font wraps the text.
    expect(layout.parts.length).toBeGreaterThan(1);
    layout.parts.slice(1).forEach(({ first }, i) => {
      const { last } = layout.parts[i];
      const sameLine = first.top < last.bottom - 2 && first.bottom > last.top + 2;
      if (sameLine) {
        expect(Math.abs(first.left - last.right)).toBeLessThan(12);
      } else {
        expect(first.top).toBeGreaterThan(last.top);
        expect(first.top - last.bottom).toBeLessThan(last.bottom - last.top);
      }
    });

    // No space before the comma that resumes the sentence after the chip, which
    // also denies the browser a break that would start a line with a comma.
    const text = (await lede.innerText()).replace(/\s+/g, ' ');
    expect(text).toContain('#health-check, and watch');
  }
});

test('on a phone the map starts higher: paired cards, message details folded, header buttons in the footer', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/app');
  const kept = page.locator('.health-pocket .health-pocket__stats > .metric-card .metric-label');
  await expect(kept).toHaveText(['Status', 'Observers Reached', 'Regions Reached', 'Longest Packet']);
  // Two to a row.
  const tops = await kept.evaluateAll((els) => els.map((el) => Math.round(el.getBoundingClientRect().top)));
  expect(tops[0]).toBe(tops[1]);
  expect(tops[2]).toBe(tops[3]);
  expect(tops[2]).toBeGreaterThan(tops[0]);

  // The other four sit under Show Additional Information, ids intact.
  await expect(page.locator('#more-results-stats .metric-label')).toHaveText(['Sender', 'Repeaters Found', 'Message Packet', 'Matched Message']);
  await expect(page.locator('#more-results')).toBeHidden(); // closed <details>
  await page.locator('#additional-info-toggle').click();
  await expect(page.locator('#more-results')).toBeVisible();
  await expect(page.locator('#more-results #message-preview')).toBeVisible();
  await expect(page.locator('#more-results #session-hash')).toHaveText('--');
  // After the observer reports, just above Previous checks.
  const order = await page.evaluate(() => {
    const y = (sel) => document.querySelector(sel).getBoundingClientRect().top;
    return [y('#receipts') < y('#more-results'), y('#more-results') < y('#session-history')];
  });
  expect(order).toEqual([true, true]);

  // Header: no lede, buttons moved to the footer and still working.
  await expect(page.locator('.dock-lede')).toBeHidden();
  await expect(page.locator('.dock-brand .control-utility-actions')).toHaveCount(0);
  await expect(page.locator('.site-footer #ui-theme-toggle')).toBeVisible();
  await page.locator('.site-footer #ui-theme-toggle').click();
  await expect(page.locator('body')).toHaveAttribute('data-ui-theme', 'light');

  // Widening puts everything back where it was.
  await page.setViewportSize({ width: 1440, height: 900 });
  await expect(page.locator('.health-pocket .health-pocket__stats > .metric-card .metric-label')).toHaveText([
    'Status', 'Observers Reached', 'Regions Reached', 'Longest Packet',
    'Sender', 'Repeaters Found', 'Message Packet', 'Matched Message',
  ]);
  await expect(page.locator('#more-results')).toBeHidden();
  await expect(page.locator('.dock-brand > .control-utility-actions #ui-theme-toggle')).toHaveCount(1);
  await expect(page.locator('.dock-lede')).toBeVisible();
});

test('one heading per section, and a back to top button while Additional Information is open', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/app');
  // The small labels that repeated the headings are gone.
  await expect(page.locator('.panel-label', { hasText: /^(Recent Sessions|Control Center)$/ })).toHaveCount(0);
  await expect(page.locator('h2', { hasText: /^Previous checks$/ })).toHaveCount(1);
  await expect(page.locator('h2', { hasText: /^System Telemetry$/ })).toHaveCount(1);
  // Message Details is a heading the same size as Previous checks.
  const sizes = await page.evaluate(() => ['Message Details', 'Previous checks'].map((name) =>
    getComputedStyle([...document.querySelectorAll('h2')].find((h) => h.textContent.trim() === name)).fontSize));
  expect(sizes[0]).toBe(sizes[1]);

  const back = page.getByRole('button', { name: 'Back to top' });
  // Closed: never shown, however far down.
  await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
  await expect(back).toBeHidden();
  await page.locator('#additional-info-toggle').click();
  await page.evaluate(() => window.scrollTo(0, 0));
  // Open but at the top: nothing to go back to.
  await expect(back).toBeHidden();
  await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
  await expect(back).toBeVisible();
  const box = await back.boundingBox();
  expect(Math.round(390 - (box.x + box.width))).toBe(16);
  expect(Math.round(844 - (box.y + box.height))).toBe(16);
  await back.click();
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(0);
  await expect(back).toBeHidden();
  await expect(page.locator('#hero-title')).toBeFocused();

  // Closing the section hides it again.
  await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
  await expect(back).toBeVisible();
  await page.locator('#additional-info-toggle').evaluate((el) => el.scrollIntoView());
  await page.locator('#additional-info-toggle').click();
  await expect(back).toBeHidden();
});

test('buttons are 38px (main) and 34px (utility) with icons, and keep a 44px tap target', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/app');
  await expect(page.locator('#session-code')).not.toHaveText('...');
  const info = await page.evaluate(() => ['#new-session-button', '#copy-session-code', '#share-session', '#ui-theme-toggle'].map((sel) => {
    const el = document.querySelector(sel);
    const icon = getComputedStyle(el, '::before');
    const hit = getComputedStyle(el, '::after');
    const h = el.getBoundingClientRect().height;
    const extra = -2 * parseFloat(hit.top || '0');
    return [sel, Math.round(h), icon.width, /url\(/.test(icon.maskImage || icon.webkitMaskImage), Math.round(h + extra)];
  }));
  expect(info).toEqual([
    ['#new-session-button', 38, '16px', true, 44],
    ['#copy-session-code', 38, '16px', true, 44],
    ['#share-session', 38, '16px', true, 44],
    ['#ui-theme-toggle', 34, '15px', true, 44],
  ]);
  // Copy swaps its icon to a check while it says "Copied".
  const mask = () => page.locator('#copy-session-code').evaluate((el) => getComputedStyle(el, '::before').maskImage || getComputedStyle(el, '::before').webkitMaskImage);
  const before = await mask();
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.locator('#copy-session-code').click();
  await expect(page.locator('#copy-session-code')).toHaveText('Copied');
  await expect(page.locator('#copy-session-code')).toHaveClass(/is-flashed/);
  expect(await mask()).not.toBe(before);
  await expect(page.locator('#copy-session-code')).toHaveText('Copy', { timeout: 3000 });
  await expect(page.locator('#copy-session-code')).not.toHaveClass(/is-flashed/);
});

test('Install shows in the phone footer when offered, and gives way below 360px', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/app');
  await expect(page.locator('#session-code')).not.toHaveText('...');
  const install = page.locator('.site-footer #install-app-button');
  await expect(install).toBeHidden();
  await page.evaluate(() => {
    const event = new Event('beforeinstallprompt');
    event.prompt = () => {};
    event.userChoice = Promise.resolve({ outcome: 'dismissed' });
    window.dispatchEvent(event);
  });
  await expect(install).toBeVisible();
  await expect(install).toHaveText('Install');
  const rows = () => page.locator('.site-footer .control-utility-actions--footer > :visible')
    .evaluateAll((els) => new Set(els.map((el) => Math.round(el.getBoundingClientRect().top))).size);
  expect(await rows()).toBe(1);
  for (const width of [375, 360]) {
    await page.setViewportSize({ width, height: 844 });
    await expect(install).toBeVisible();
    expect(await rows()).toBe(1);
  }
  await page.setViewportSize({ width: 320, height: 844 });
  await expect(install).toBeHidden();
  expect(await rows()).toBe(1);
});

test('footer entries break between items, never inside one', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 900 });
  await page.goto('/app');
  const entries = page.locator('.site-footer .footer-entry');
  await expect(entries).toHaveCount(2);
  await expect(page.locator('#site-version-note')).toHaveAttribute('href', 'https://github.com/tmcgee/bayarea-mesh-health-check/blob/main/CHANGES.md');
  await expect(page.locator('#repo-note-link')).toHaveAttribute('href', 'https://github.com/tmcgee/bayarea-mesh-health-check');
  await expect(page.locator('#upstream-note-link')).toHaveCount(0);
  await expect(page.locator('#site-version-note')).toHaveText('Version: v1.6.1+upstream.1.3.8');
  await expect(page.locator('#site-version-note')).toHaveAttribute('title', 'Based on yellowcooln/meshcore-health-check v1.3.8 (MIT)');

  const tops = [];
  for (const entry of await entries.all()) {
    // An entry spans several inline boxes (its label text plus its link), so
    // count the distinct line tops rather than the rects: one line top means the
    // entry did not wrap, whatever it is made of internally.
    const box = await entry.evaluate((el) => ({
      whiteSpace: getComputedStyle(el).whiteSpace,
      lineTops: [...new Set([...el.getClientRects()].map((rect) => Math.round(rect.top)))],
      right: el.getBoundingClientRect().right,
    }));
    expect(box.whiteSpace).toBe('nowrap');
    expect(box.lineTops).toHaveLength(1);
    expect(box.right).toBeLessThanOrEqual(390);
    tops.push(box.lineTops[0]);
  }

  // At 390px the entries do not all fit side by side, so breaks have to land
  // between them. Previously one landed inside the second entry, stranding the
  // "Source:" label a line above its repo slug.
  expect(new Set(tops).size).toBeGreaterThan(1);
});

test('escapes untrusted observer labels in timeline and map popups', async ({ page }) => {
  const maliciousLabel = '<img src=x onerror="window.__meshHealthXssHit=true">Evil Observer';
  const observerKey = 'AF07FC2005E04D08DDA921E64985E62201BF974AE0B0E35084B804229ED11A2B';
  const now = Date.now();
  const session = {
    id: 'xss-session',
    code: 'MHC-XSS123',
    instructions: 'Send MHC-XSS123 to #health-check',
    status: 'active',
    createdAt: now,
    expiresAt: now + 600000,
    resultExpiresAt: now + 604800000,
    maxUses: 3,
    useCount: 1,
    usesRemaining: 2,
    expectedCount: 1,
    observedCount: 1,
    healthPercent: 100,
    healthLabel: 'VERY HEALTHY',
    messageHash: 'ABCDEF1234567890',
    messageBody: 'malicious label check',
    sender: 'Tester',
    channelName: 'health-check',
    shareUrl: 'http://127.0.0.1:3091/share/xss-session',
    expectedObserverSource: 'configured',
    expectedObservers: [{
      key: observerKey,
      hash: 'AF',
      label: maliciousLabel,
      seen: true,
    }],
    receipts: [{
      observerKey,
      observerHash: 'AF',
      observerShortKey: 'AF07FC...D11A2B',
      observerLabel: maliciousLabel,
      firstSeenAt: now,
      lastSeenAt: now,
      count: 1,
      messageHash: 'ABCDEF1234567890',
      rssi: -45,
      snr: 8,
      duration: 125,
      path: ['AF07'],
    }],
  };

  await page.addInitScript(() => {
    window.__meshHealthXssHit = false;
    window.WebSocket = class {
      addEventListener() {}
      close() {}
    };
  });
  await page.route('**/api/bootstrap', async (route) => {
    await route.fulfill({
      contentType: 'application/json',
      body: JSON.stringify({
        site: {
          title: 'MeshCore Observer Coverage',
          eyebrow: 'MeshCore Observer Coverage',
          headline: 'Check your mesh reach.',
          description: 'Generate a test code, send it to the configured channel, and watch observer coverage build in real time.',
          version: '1.3.5',
          coreScopeUrl: 'https://analyzer.example.test',
          repoUrl: 'https://github.com/tmcgee/bayarea-mesh-health-check',
          changesUrl: 'https://github.com/tmcgee/bayarea-mesh-health-check/blob/main/CHANGES.md',
        },
        mqtt: {
          connected: false,
          broker: 'mqtt.example.test',
          topics: ['meshcore/SITE/#'],
        },
        testChannel: {
          name: 'health-check',
          hash: '99',
        },
        turnstile: {
          enabled: false,
          verified: true,
        },
        defaultObserverSource: 'configured',
        defaultObservers: [{
          key: observerKey,
          hash: 'AF',
          label: maliciousLabel,
          name: maliciousLabel,
          shortKey: 'AF07FC...D11A2B',
          lat: 42.3601,
          lon: -71.0589,
          hasLocation: true,
          isActive: true,
          isRetained: true,
          packetCount: 1,
        }],
        observerDirectory: [{
          key: observerKey,
          hash: 'AF',
          label: maliciousLabel,
          name: maliciousLabel,
          shortKey: 'AF07FC...D11A2B',
          lat: 42.3601,
          lon: -71.0589,
          hasLocation: true,
          isActive: true,
          isRetained: true,
          packetCount: 1,
        }],
        observerStats: {
          activeCount: 1,
          windowSeconds: 900,
          configuredCount: 1,
          retentionSeconds: 0,
          topWindowDays: 7,
          topCount: 10,
          hashDisplayBytes: 1,
          distanceUnit: 'mi',
        },
        availableRegions: [],
        regionTree: [],
        results: {
          retentionSeconds: 604800,
        },
      }),
    });
  });
  await page.route('**/api/sessions', async (route) => {
    await route.fulfill({
      status: 201,
      contentType: 'application/json',
      body: JSON.stringify(session),
    });
  });

  await page.goto('/app');
  await expect(page.locator('#session-code')).toHaveText('MHC-XSS123');
  await expect(page.locator('#session-hash')).toHaveAttribute(
    'href',
    'https://analyzer.example.test/#/packets/abcdef1234567890',
  );
  await expect(page.locator('#receipts')).toContainText('Evil Observer');
  await expect(page.locator('#receipts img')).toHaveCount(0);
  await expect(page.locator('#observer-reports img')).toHaveCount(0);

  await page.locator('.leaflet-marker-icon').first().click();
  await expect(page.locator('.leaflet-popup-content')).toContainText('Evil Observer');
  await expect(page.locator('.leaflet-popup-content img')).toHaveCount(0);
  await expect.poll(() => page.evaluate(() => window.__meshHealthXssHit)).toBe(false);
});

// --- Session code lifetime -------------------------------------------------
//
// A code stops being accepted at expiresAt, but the server keeps the session
// readable for the whole result-retention window, so the page could hold a
// dead code on screen for days without saying so. These cover what the page
// now says about that, and - just as importantly - what it refuses to do.

function lifeSession(overrides = {}) {
  const code = overrides.code || 'MHC-LIFE01';
  return {
    id: 'life-session',
    code,
    instructions: `Send the code ${code} as a message in the #health-check channel.`,
    status: 'waiting',
    createdAt: Date.now() - 1000,
    expiresAt: Date.now() + 600000,
    resultExpiresAt: Date.now() + 604800000,
    maxUses: 3,
    useCount: 0,
    usesRemaining: 3,
    matchedAt: 0,
    expectedCount: 0,
    observedCount: 0,
    repeaterCount: 0,
    healthPercent: 0,
    healthLabel: 'Waiting',
    healthMeasured: false,
    expectedObserverSource: 'active observers',
    expectedObservers: [],
    receipts: [],
    ...overrides,
  };
}

// Routes the dashboard's three session calls. `buildSession` is a builder
// rather than a value so each poll re-serialises against the current clock
// while the absolute expiresAt inside it stays put.
//
// The create endpoint hands back the intended session the first time and a
// loudly different code every time after that. The page is supposed to mint
// exactly once, at load; any second mint puts MHC-SWAPPD on screen and fails
// whichever assertion named the real code. Without that the swap tests pass
// vacuously - a mock that returns the same code forever cannot tell a page
// that kept its code from one that replaced it with an identical one.
async function openCodeLifePage(page, buildSession, { preseedId = '' } = {}) {
  const swapped = () => lifeSession({ id: 'swapped-session', code: 'MHC-SWAPPD' });
  let mints = 0;
  await page.addInitScript((sessionId) => {
    window.WebSocket = class {
      addEventListener() {}
      close() {}
    };
    if (sessionId) {
      sessionStorage.setItem('mesh-health-check-session-id', sessionId);
      sessionStorage.setItem('mesh-health-check-session-history', JSON.stringify([sessionId]));
    }
  }, preseedId);
  await page.route('**/api/bootstrap', (route) => route.fulfill({
    contentType: 'application/json',
    body: JSON.stringify(mapBootstrap([])),
  }));
  await page.route('**/api/sessions', (route) => {
    mints += 1;
    return route.fulfill({
      status: 201,
      contentType: 'application/json',
      body: JSON.stringify(mints === 1 ? buildSession() : swapped()),
    });
  });
  await page.route('**/api/sessions/*', (route) => {
    const id = route.request().url().split('/').pop();
    return route.fulfill({
      contentType: 'application/json',
      body: JSON.stringify(id === 'swapped-session' ? swapped() : buildSession()),
    });
  });
  await page.goto('/app');
}

// Previous checks link to their own share page in a new tab. The list is
// this tab's sessionStorage, so every row is a check this browser ran; a
// shared result someone else ran never joins it.
async function openHistoryPage(page, path = '/app') {
  const live = () => lifeSession({ id: 'life-session', code: 'MHC-LIFE01' });
  const old = () => lifeSession({
    id: 'old-session', code: 'MHC-OLD001', status: 'expired',
    createdAt: Date.now() - 3600000, expiresAt: Date.now() - 3000000, matchedAt: Date.now() - 3500000,
    useCount: 1, usesRemaining: 2, messageBody: 'MHC-OLD001 from the ridge', sender: 'Old Sender',
    shareUrl: 'http://127.0.0.1:3091/share/old-session',
  });
  const other = () => lifeSession({ id: 'other-session', code: 'MHC-OTHER1', sender: 'Someone Else' });
  const byId = { 'life-session': live, 'old-session': old, 'other-session': other };
  let mints = 0;
  await page.addInitScript(() => {
    window.WebSocket = class {
      addEventListener() {}
      close() {}
    };
    if (!sessionStorage.getItem('mesh-health-check-session-history')) {
      sessionStorage.setItem('mesh-health-check-session-id', 'life-session');
      sessionStorage.setItem('mesh-health-check-session-history', JSON.stringify(['life-session', 'old-session']));
    }
  });
  await page.route('**/api/bootstrap', (route) => route.fulfill({
    contentType: 'application/json',
    body: JSON.stringify(mapBootstrap([])),
  }));
  await page.route('**/api/sessions', (route) => {
    mints += 1;
    return route.fulfill({ status: 201, contentType: 'application/json', body: JSON.stringify(live()) });
  });
  await page.route('**/api/sessions/*', (route) => {
    const id = route.request().url().split('/').pop();
    const build = byId[id];
    return build
      ? route.fulfill({ contentType: 'application/json', body: JSON.stringify(build()) })
      : route.fulfill({ status: 404, contentType: 'application/json', body: '{"error":"session_not_found"}' });
  });
  await page.goto(path);
  return { mints: () => mints };
}

test('a previous check\'s code opens its result in a new tab, and only this browser\'s checks are listed', async ({ page, context }) => {
  const { mints } = await openHistoryPage(page);
  await page.locator('#additional-info-toggle').click();
  const rows = page.locator('#session-history .history-item');
  await expect(rows).toHaveCount(2);
  const links = page.locator('#session-history .history-code a.hash-link');
  await expect(links).toHaveText(['MHC-LIFE01', 'MHC-OLD001']);
  // shareUrl from the API when there is one, the relative path when not.
  await expect(links.nth(1)).toHaveAttribute('href', 'http://127.0.0.1:3091/share/old-session');
  await expect(links.nth(0)).toHaveAttribute('href', '/share/life-session');
  await expect(links.nth(1)).toHaveAttribute('target', '_blank');
  await expect(links.nth(1)).toHaveAttribute('rel', 'noopener noreferrer');

  const [opened] = await Promise.all([context.waitForEvent('page'), links.nth(1).click()]);
  await opened.waitForLoadState('domcontentloaded');
  expect(new URL(opened.url()).pathname).toBe('/share/old-session');
  await opened.close();
  // The dashboard tab is untouched, and nothing was minted.
  await expect(page.locator('#session-code')).toHaveText('MHC-LIFE01');
  expect(mints()).toBe(0);
});

test('the packet hash, matched message and previous-check codes read as links', async ({ page }) => {
  await openHistoryPage(page);
  const hash = 'aabbccddeeff0011';
  await page.route('**/api/sessions/life-session', (route) => route.fulfill({
    contentType: 'application/json',
    body: JSON.stringify(lifeSession({
      status: 'matched', matchedAt: Date.now() - 500, useCount: 1, usesRemaining: 2,
      messageHash: hash, messageBody: 'MHC-LIFE01 test transmission', sender: 'Tester',
    })),
  }));
  await page.reload();
  const packet = page.locator('#session-hash');
  await expect(packet).toHaveText(hash);
  const message = page.locator('#message-preview a.hash-link');
  await expect(message).toHaveText('MHC-LIFE01 test transmission');
  // Same packet page, same new-tab behaviour as the Message Packet hash.
  await expect(message).toHaveAttribute('href', await packet.getAttribute('href'));
  await expect(message).toHaveAttribute('target', '_blank');
  await expect(message).toHaveAttribute('rel', 'noopener noreferrer');

  // Underlined at rest like "Testing within a region?", not only on hover.
  await page.locator('#additional-info-toggle').click();
  for (const link of [packet, message, page.locator('#session-history .history-code a').first()]) {
    expect(await link.evaluate((el) => getComputedStyle(el).textDecorationLine)).toBe('underline');
  }
  // Both sit in the bold value slot every metric card uses.
  for (const link of [packet, message]) {
    expect(await link.evaluate((el) => el.parentElement.tagName)).toBe('STRONG');
    expect(Number(await link.evaluate((el) => getComputedStyle(el).fontWeight))).toBeGreaterThanOrEqual(600);
  }
});

test('the matched message link is the same element after a server refresh', async ({ page }) => {
  await openHistoryPage(page);
  await page.route('**/api/sessions/life-session', (route) => route.fulfill({
    contentType: 'application/json',
    body: JSON.stringify(lifeSession({
      status: 'matched', matchedAt: Date.now() - 500, useCount: 1, usesRemaining: 2,
      messageHash: 'aabbccddeeff0011', messageBody: 'MHC-LIFE01 test transmission', sender: 'Tester',
    })),
  }));
  await page.reload();
  const message = page.locator('#message-preview a.hash-link');
  await expect(message).toHaveText('MHC-LIFE01 test transmission');
  await message.evaluate((el) => { window.__messageLink = el; el.focus(); });
  // Two five-second polls with unchanged content.
  for (let poll = 0; poll < 2; poll += 1) {
    await page.waitForResponse((response) => new URL(response.url()).pathname === '/api/sessions/life-session');
  }
  await page.waitForTimeout(200);
  expect(await message.evaluate((el) => el === window.__messageLink && el.isConnected)).toBe(true);
  expect(await message.evaluate((el) => document.activeElement === el)).toBe(true);
});

test('a shared result someone else ran never joins previous checks', async ({ page }) => {
  // The share page hides the list; what matters is that opening someone
  // else's link leaves this browser's own list as it was.
  await openHistoryPage(page, '/share/other-session');
  await expect(page.locator('#session-code')).toHaveText('MHC-OTHER1');
  await expect(page.locator('#session-history')).toBeHidden();
  const tracked = await page.evaluate(() => JSON.parse(sessionStorage.getItem('mesh-health-check-session-history')));
  expect(tracked).toEqual(['life-session', 'old-session']);

  await page.goto('/app');
  await page.locator('#additional-info-toggle').click();
  await expect(page.locator('#session-history .history-item')).toHaveCount(2);
  await expect(page.locator('#session-history')).not.toContainText('MHC-OTHER1');
});

test('a live code shows a countdown and no dead styling', async ({ page }) => {
  await openCodeLifePage(page, () => lifeSession());

  await expect(page.locator('#session-code')).toHaveText('MHC-LIFE01');
  await expect(page.locator('#session-code-expiry')).toBeVisible();
  await expect(page.locator('#session-code-expiry')).toContainText(/^Expires in \d+:\d\d$/);
  await expect(page.locator('#session-code-expiry')).not.toHaveClass(/is-dead/);
  await expect(page.locator('#session-code')).not.toHaveClass(/is-dead/);
  await expect(page.locator('#session-instructions')).toHaveText('Send the code MHC-LIFE01 as a message in the #health-check channel.');
  await expect(page.locator('#session-code-label')).toHaveText('Active Code');
  // A live code is genuinely still waiting, so the headline says so.
  await expect(page.locator('#health-label')).toHaveText('Waiting');
  await expect(page.locator('#message-preview')).toContainText('Waiting for your');
});

// The regression guard for the whole change. A code that dies while the page
// is open must be reported, never replaced: swapping it under someone who has
// already sent it is the exact failure this work exists to prevent.
test('a code that expires while the page is open is marked dead, not swapped', async ({ page }) => {
  const expiresAt = Date.now() + 3000;
  await openCodeLifePage(page, () => lifeSession({ expiresAt }));

  await expect(page.locator('#session-code')).toHaveText('MHC-LIFE01');
  await expect(page.locator('#session-code')).not.toHaveClass(/is-dead/);

  await expect(page.locator('#session-code-expiry')).toHaveText('Expired', { timeout: 10000 });
  await expect(page.locator('#session-code')).toHaveClass(/is-dead/);
  await expect(page.locator('#session-status')).toHaveText('EXPIRED');
  await expect(page.locator('#session-instructions'))
    .toHaveText('This code is no longer accepted. Press New Code and send the fresh one.');
  // Nothing adjacent may still call it active.
  await expect(page.locator('#session-code-label')).toHaveText('Expired Code');
  // Step 2 now ends with the send, so step 3 is true as written and stays put.
  await expect(page.locator('.session-steps__list li').nth(2))
    .toHaveText('Return to this page to see your results.');
  // Nothing is coming for this code, so the page stops saying it is waiting.
  await expect(page.locator('#health-label')).toHaveText('No result');
  await expect(page.locator('#message-preview'))
    .toHaveText('No message was heard before this code expired.');

  // And it has to STAY said. The correction has two independent callers - the
  // one-second ticker and the five-second poll's render - and if render applied
  // it before writing the headline rather than after, the poll would put
  // "Waiting" back and the ticker would undo it a second later. A single-moment
  // assertion cannot see that; sampling across a full poll cycle can. Any value
  // other than 'No result' turning up here is that flicker.
  const seen = new Set();
  const deadline = Date.now() + 6500;
  while (Date.now() < deadline) {
    seen.add((await page.locator('#health-label').textContent())?.trim());
    await page.waitForTimeout(250);
  }
  expect([...seen]).toEqual(['No result']);
  // The point of the test: same code, still on screen, nothing minted behind it.
  await expect(page.locator('#session-code')).toHaveText('MHC-LIFE01');
});

// A code cannot run out of uses without messages having landed on it, so this
// state always carries a real result. Being dead is a fact about the code, not
// about the measurement, and the grade it earned has to survive saying so.
test('a code with no uses left reads as used up and keeps the result it earned', async ({ page }) => {
  await openCodeLifePage(page, () => lifeSession({
    expiresAt: Date.now() + 600000,
    useCount: 3,
    usesRemaining: 0,
    matchedAt: Date.now() - 500,
    status: 'matched',
    healthMeasured: true,
    healthRated: true,
    healthLabel: 'FAIR',
    healthPercent: 55,
    observedCount: 2,
    expectedCount: 4,
    minScoringSet: 3,
    sender: 'N6ABC',
    messageBody: 'MHC-LIFE01 test transmission',
  }));

  await expect(page.locator('#session-code-expiry')).toHaveText('Used up');
  await expect(page.locator('#session-status')).toHaveText('USED UP');
  await expect(page.locator('#session-code')).toHaveClass(/is-dead/);
  await expect(page.locator('#session-instructions')).toContainText('used the maximum number of times');
  await expect(page.locator('#session-code-label')).toHaveText('Used-Up Code');

  // The measurement is untouched by the code being dead.
  await expect(page.locator('#health-label')).toHaveText('FAIR');
  await expect(page.locator('#observed-count')).toHaveText('2 / 4');
  await expect(page.locator('#message-preview')).toHaveText('MHC-LIFE01 test transmission');
});

// The one case where replacing the code is right: nothing is in flight against
// a code that expired unused before the page was even opened.
test('an expired unused code restored on load is replaced with a fresh one', async ({ page }) => {
  const stale = () => lifeSession({ expiresAt: Date.now() - 60000 });
  const fresh = () => lifeSession({ id: 'fresh-session', code: 'MHC-FRESH1' });

  await page.addInitScript(() => {
    window.WebSocket = class {
      addEventListener() {}
      close() {}
    };
    sessionStorage.setItem('mesh-health-check-session-id', 'life-session');
    sessionStorage.setItem('mesh-health-check-session-history', JSON.stringify(['life-session']));
  });
  await page.route('**/api/bootstrap', (route) => route.fulfill({
    contentType: 'application/json',
    body: JSON.stringify(mapBootstrap([])),
  }));
  let mints = 0;
  await page.route('**/api/sessions', (route) => {
    mints += 1;
    return route.fulfill({
      status: 201,
      contentType: 'application/json',
      body: JSON.stringify(fresh()),
    });
  });
  await page.route('**/api/sessions/*', (route) => {
    const id = route.request().url().split('/').pop();
    return route.fulfill({
      contentType: 'application/json',
      body: JSON.stringify(id === 'fresh-session' ? fresh() : stale()),
    });
  });
  await page.goto('/app');

  await expect(page.locator('#session-code')).toHaveText('MHC-FRESH1');
  await expect(page.locator('#session-code')).not.toHaveClass(/is-dead/);
  await expect(page.locator('#session-code-expiry')).toContainText(/^Expires in \d+:\d\d$/);
  // Once, at load - not once per poll. The replacement is a load-time repair,
  // and a page that keeps minting is a page burning codes in the background.
  await page.waitForTimeout(2500);
  expect(mints).toBe(1);
});

// ---------------------------------------------------------------------------
// Copy button. The rule is one derived invariant - Copy is enabled exactly
// when a session exists and its code is still sendable - rather than a set of
// remembered transitions. These tests exist mostly to pin the cases a
// transition-based implementation gets wrong.
// ---------------------------------------------------------------------------

test('Copy is enabled while the code lives and never survives its death', async ({ page }) => {
  const expiresAt = Date.now() + 3000;
  await openCodeLifePage(page, () => lifeSession({ expiresAt }));
  const copy = page.locator('#copy-session-code');

  await expect(copy).toBeEnabled();

  // The countdown is driven by the one-second ticker and the button state is
  // written in the same pass. Set the button from render() alone and there is
  // a window of up to five seconds where the code reads Expired while Copy
  // still works - invisible to a single-moment assertion, so sample instead.
  //
  // The sampling has to start before the code dies and run straight through
  // the death. An awaited toBeDisabled() placed here instead would block until
  // the button settles and so swallow the exact window this is looking for -
  // which it did, and the mutation that proves this test works went
  // undetected until the loop was moved ahead of it.
  const disagreements = [];
  const deadline = Date.now() + 9000;
  while (Date.now() < deadline) {
    const label = (await page.locator('#session-code-expiry').textContent())?.trim();
    const enabled = await copy.isEnabled();
    if (label === 'Expired' && enabled) {
      disagreements.push(`${Date.now()} Expired but Copy enabled`);
    }
    await page.waitForTimeout(200);
  }
  expect(disagreements).toEqual([]);

  // And it really did die during that window, so the loop was not watching a
  // still-live code and passing for nothing.
  await expect(page.locator('#session-code-expiry')).toHaveText('Expired');
  await expect(copy).toBeDisabled();
});

// Expiry is not the only way a code dies. This one has a real grade, so any
// implementation keying off "expired" or off the absence of a result leaves
// Copy enabled on a code the server will refuse.
test('Copy is disabled for a used-up code that still shows its grade', async ({ page }) => {
  await openCodeLifePage(page, () => lifeSession({
    expiresAt: Date.now() + 600000,
    useCount: 3,
    usesRemaining: 0,
    matchedAt: Date.now() - 500,
    status: 'matched',
    healthMeasured: true,
    healthRated: true,
    healthLabel: 'FAIR',
    healthPercent: 55,
    observedCount: 2,
    expectedCount: 4,
    sender: 'N6ABC',
    messageBody: 'MHC-LIFE01 test transmission',
  }));

  await expect(page.locator('#session-code-expiry')).toHaveText('Used up');
  await expect(page.locator('#copy-session-code')).toBeDisabled();
  // The grade is still on screen; only the code is dead.
  await expect(page.locator('#health-label')).toHaveText('FAIR');
});

// The case a "stays disabled after reload" rule gets backwards. The code was
// expired and unused, so it is replaced before first paint - and a fresh code
// must be copyable.
test('Copy is enabled after a reload replaces an expired unused code', async ({ page }) => {
  const stale = () => lifeSession({ expiresAt: Date.now() - 60000 });
  const fresh = () => lifeSession({ id: 'fresh-session', code: 'MHC-FRESH1' });

  await page.addInitScript(() => {
    window.WebSocket = class { addEventListener() {} close() {} };
    sessionStorage.setItem('mesh-health-check-session-id', 'life-session');
    sessionStorage.setItem('mesh-health-check-session-history', JSON.stringify(['life-session']));
  });
  await page.route('**/api/bootstrap', (route) => route.fulfill({
    contentType: 'application/json',
    body: JSON.stringify(mapBootstrap([])),
  }));
  await page.route('**/api/sessions', (route) => route.fulfill({
    status: 201,
    contentType: 'application/json',
    body: JSON.stringify(fresh()),
  }));
  await page.route('**/api/sessions/*', (route) => {
    const id = route.request().url().split('/').pop();
    return route.fulfill({
      contentType: 'application/json',
      body: JSON.stringify(id === 'fresh-session' ? fresh() : stale()),
    });
  });
  await page.goto('/app');

  await expect(page.locator('#session-code')).toHaveText('MHC-FRESH1');
  await expect(page.locator('#copy-session-code')).toBeEnabled();
});

// The narrower case where "stays disabled after reload" is right: the code was
// used at least once, so it is not replaceable and survives the load dead.
test('Copy stays disabled when a dead but used code survives the reload', async ({ page }) => {
  await openCodeLifePage(page, () => lifeSession({
    expiresAt: Date.now() - 60000,
    useCount: 1,
    usesRemaining: 2,
    matchedAt: Date.now() - 120000,
    status: 'matched',
    healthMeasured: true,
  }), { preseedId: 'life-session' });

  await expect(page.locator('#session-code')).toHaveText('MHC-LIFE01');
  await expect(page.locator('#session-code-expiry')).toHaveText('Expired');
  await expect(page.locator('#copy-session-code')).toBeDisabled();
});

// Pressing New Code is a request, not an outcome. If the mint fails the dead
// code is still on screen, and re-enabling Copy on the click would hand back a
// working button for a code the server rejects.
test('Copy stays disabled when pressing New Code fails to mint', async ({ page }) => {
  const dead = () => lifeSession({
    expiresAt: Date.now() - 60000,
    useCount: 1,
    usesRemaining: 2,
    matchedAt: Date.now() - 120000,
    status: 'matched',
    healthMeasured: true,
  });

  await page.addInitScript(() => {
    window.WebSocket = class { addEventListener() {} close() {} };
    sessionStorage.setItem('mesh-health-check-session-id', 'life-session');
    sessionStorage.setItem('mesh-health-check-session-history', JSON.stringify(['life-session']));
  });
  await page.route('**/api/bootstrap', (route) => route.fulfill({
    contentType: 'application/json',
    body: JSON.stringify(mapBootstrap([])),
  }));
  let mintAttempts = 0;
  await page.route('**/api/sessions', (route) => {
    mintAttempts += 1;
    return route.fulfill({
      status: 500,
      contentType: 'application/json',
      body: JSON.stringify({ error: 'mint unavailable' }),
    });
  });
  await page.route('**/api/sessions/*', (route) => route.fulfill({
    contentType: 'application/json',
    body: JSON.stringify(dead()),
  }));
  await page.goto('/app');

  await expect(page.locator('#copy-session-code')).toBeDisabled();
  await page.locator('#new-session-button').click();
  await expect.poll(() => mintAttempts).toBeGreaterThan(0);

  // The dead code is still the code on screen, so Copy is still wrong to offer.
  await expect(page.locator('#session-code')).toHaveText('MHC-LIFE01');
  await expect(page.locator('#copy-session-code')).toBeDisabled();
  // And it must not drift back to enabled on a later poll or ticker tick.
  await page.waitForTimeout(6500);
  await expect(page.locator('#copy-session-code')).toBeDisabled();
});

// Defence in depth. Disabling the button is a hint; the handler must refuse a
// dead code on its own, so a stale attribute cannot put one on the clipboard.
//
// The clipboard is stubbed rather than used for real. Chromium leaves a real
// clipboard write pending on an unfocused document instead of rejecting it,
// which made earlier versions of this test fail perhaps half the time for
// reasons having nothing to do with the code under test. The stub also removes
// the user-activation requirement, so both clicks can be dispatched
// synchronously and neither can race the one-second ticker.
test('the copy handler refuses a dead code even with the button re-enabled', async ({ page }) => {
  await page.addInitScript(() => {
    window.__clipboardWrites = [];
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: async (value) => { window.__clipboardWrites.push(value); } },
    });
  });

  const deadFields = {
    expiresAt: Date.now() - 60000,
    useCount: 1,
    usesRemaining: 2,
    matchedAt: Date.now() - 120000,
    status: 'matched',
    healthMeasured: true,
  };
  // A flag over the session data, not over the button attribute. Flipping the
  // attribute by hand is how the first draft fooled itself: toBeEnabled passed
  // because of the test's own override while the session was still dead, so
  // the handler correctly refused and the missing copy looked like a bug.
  let live = false;
  await openCodeLifePage(
    page,
    () => (live ? lifeSession() : lifeSession(deadFields)),
    { preseedId: 'life-session' },
  );

  const copy = page.locator('#copy-session-code');
  const writes = () => page.evaluate(() => window.__clipboardWrites);
  await expect(copy).toBeDisabled();

  // Simulate a stale attribute: clear it and click in one synchronous block,
  // because the ticker repairs the attribute within a second. That repair is
  // itself evidence the derived rule works; here it just has to be kept out of
  // the way so the handler's own guard is what gets tested.
  await page.evaluate(() => {
    const button = document.querySelector('#copy-session-code');
    button.disabled = false;
    button.click();
  });
  await page.waitForTimeout(400);
  expect(await writes()).toEqual([]);
  // Wait for the ticker to take the stale attribute back off before touching
  // the session data. Skipping this is what made the previous version flaky:
  // the button was still enabled from the override above, so the toBeEnabled
  // below passed on the test's own doing and the click that followed hit a
  // session that was still dead.
  await expect(copy).toBeDisabled({ timeout: 5000 });

  // Control. Without it the assertion above would also pass for a handler that
  // never runs, or a stub that never captures - both of which have already
  // happened while writing this test.
  live = true;
  await expect(copy).toBeEnabled({ timeout: 10000 });
  await page.evaluate(() => { document.querySelector('#copy-session-code').click(); });
  await expect.poll(writes).toEqual(['MHC-LIFE01']);
});

// ---------- Stalled refreshes and dead sockets (phone backgrounded) ----------
// Copying the code and switching to the MeshCore app to paste it backgrounds
// the tab, and a phone can freeze it mid-request. The refresh waits for the one
// before it, so one frozen request used to stop every later refresh, and a
// socket dropped while the phone was away stayed "open" with no updates.

async function stallPage(page, { socketMode = 'stub' } = {}) {
  await page.addInitScript((mode) => {
    window.__vis = 'visible';
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => window.__vis });
    window.__sockets = [];
    window.__sent = [];
    window.WebSocket = class {
      constructor() {
        this.listeners = {};
        this.closed = false;
        window.__sockets.push(this);
        if (mode !== 'stub') {
          setTimeout(() => this.fire('open', {}), 0);
        }
        if (mode === 'chatty') {
          // Open and talking, like the server's broadcast; window.__chatty
          // set to false makes it go quiet.
          this.readyState = 1;
          window.__chatty = window.__chatty ?? true;
          this.timer = setInterval(() => {
            if (window.__chatty && !this.closed) this.fire('message', { data: '{"type":"pong"}' });
          }, 3000);
        }
      }
      addEventListener(type, listener) {
        (this.listeners[type] ||= []).push(listener);
      }
      fire(type, event) {
        for (const listener of this.listeners[type] || []) listener(event);
      }
      send(data) {
        window.__sent.push(data);
        if (mode === 'answers' && data === 'ping') {
          setTimeout(() => this.fire('message', { data: '{"type":"pong"}' }), 0);
        }
      }
      close() {
        this.closed = true;
        this.readyState = 3;
        clearInterval(this.timer);
      }
    };
    sessionStorage.setItem('mesh-health-check-session-id', 'life-session');
    sessionStorage.setItem('mesh-health-check-session-history', JSON.stringify(['life-session']));
  }, socketMode);
}

const heardLifeSession = () => lifeSession({
  status: 'active',
  useCount: 1,
  usesRemaining: 2,
  matchedAt: Date.now() - 5000,
  sender: 'N6STALL',
  messageBody: 'MHC-LIFE01',
});

const setVisibility = (page, value) => page.evaluate((v) => {
  window.__vis = v;
  document.dispatchEvent(new Event('visibilitychange'));
}, value);

test('returning to the tab cancels a frozen refresh, reconnects the socket and shows the result', async ({ page }) => {
  await stallPage(page);
  let phase = 'waiting';
  let hung = 0;
  await page.route('**/api/bootstrap', (route) => route.fulfill({
    contentType: 'application/json',
    body: JSON.stringify(mapBootstrap([])),
  }));
  await page.route('**/api/sessions/*', (route) => {
    if (phase === 'hang') {
      hung += 1;
      return; // never answered, like a request frozen with the tab
    }
    return route.fulfill({
      contentType: 'application/json',
      body: JSON.stringify(phase === 'heard' ? heardLifeSession() : lifeSession()),
    });
  });
  await page.goto('/app');
  await expect(page.locator('#session-code')).toHaveText('MHC-LIFE01');
  await expect.poll(() => page.evaluate(() => window.__sockets.length)).toBe(1);

  phase = 'hang';
  await expect.poll(() => hung, { timeout: 8000 }).toBeGreaterThan(0);
  phase = 'heard';
  // The server has the result now, but the page is stuck behind the frozen
  // request: the 5 s polls are skipped.
  await page.waitForTimeout(5500);
  await expect(page.locator('#sender-name')).not.toHaveText('N6STALL');

  await setVisibility(page, 'hidden');
  await page.waitForTimeout(2200);
  await setVisibility(page, 'visible');
  await expect(page.locator('#sender-name')).toHaveText('N6STALL', { timeout: 3000 });
  const sockets = await page.evaluate(() => window.__sockets.map((s) => s.closed));
  expect(sockets).toEqual([true, false]);
});

test('a refresh that never answers times out and polling resumes', async ({ page }) => {
  await stallPage(page);
  let hangNext = false;
  let hung = 0;
  let served = 0;
  await page.route('**/api/bootstrap', (route) => {
    if (hangNext) {
      hangNext = false;
      hung += 1;
      return;
    }
    served += 1;
    return route.fulfill({ contentType: 'application/json', body: JSON.stringify(mapBootstrap([])) });
  });
  await page.route('**/api/sessions/*', (route) => route.fulfill({
    contentType: 'application/json',
    body: JSON.stringify(lifeSession()),
  }));
  await page.goto('/app');
  await expect(page.locator('#session-code')).toHaveText('MHC-LIFE01');
  hangNext = true;
  await expect.poll(() => hung, { timeout: 8000 }).toBe(1);
  const before = served;
  // 12 s deadline plus at most one 5 s poll interval.
  await expect.poll(() => served, { timeout: 25000 }).toBeGreaterThan(before);
});

test('a socket that goes quiet is pinged and replaced when nothing answers', async ({ page }) => {
  await page.clock.install();
  await stallPage(page, { socketMode: 'silent' });
  await page.route('**/api/bootstrap', (route) => route.fulfill({
    contentType: 'application/json',
    body: JSON.stringify(mapBootstrap([])),
  }));
  await page.route('**/api/sessions/*', (route) => route.fulfill({
    contentType: 'application/json',
    body: JSON.stringify(lifeSession()),
  }));
  await page.goto('/app');
  await expect(page.locator('#session-code')).toHaveText('MHC-LIFE01');
  await page.clock.runFor(1000);
  await expect.poll(() => page.evaluate(() => window.__sockets.length)).toBe(1);
  await page.clock.runFor(45000);
  const result = await page.evaluate(() => ({
    sockets: window.__sockets.map((s) => s.closed),
    pinged: window.__sent.includes('ping'),
  }));
  expect(result.pinged).toBe(true);
  expect(result.sockets.length).toBeGreaterThanOrEqual(2);
  expect(result.sockets[0]).toBe(true);
  expect(result.sockets.at(-1)).toBe(false);
});

test('a socket that answers the ping is kept', async ({ page }) => {
  await page.clock.install();
  await stallPage(page, { socketMode: 'answers' });
  await page.route('**/api/bootstrap', (route) => route.fulfill({
    contentType: 'application/json',
    body: JSON.stringify(mapBootstrap([])),
  }));
  await page.route('**/api/sessions/*', (route) => route.fulfill({
    contentType: 'application/json',
    body: JSON.stringify(lifeSession()),
  }));
  await page.goto('/app');
  await expect(page.locator('#session-code')).toHaveText('MHC-LIFE01');
  await page.clock.runFor(1000);
  await page.clock.runFor(90000);
  const result = await page.evaluate(() => ({
    sockets: window.__sockets.length,
    pings: window.__sent.filter((d) => d === 'ping').length,
  }));
  expect(result.pings).toBeGreaterThan(0);
  expect(result.sockets).toBe(1);
});

// The real server answers the page's heartbeat.
test('the server answers a WebSocket ping with a pong', async ({ page }) => {
  await page.goto('/app');
  const reply = await page.evaluate(() => new Promise((resolve, reject) => {
    const socket = new WebSocket(`ws://${window.location.host}`);
    const timer = setTimeout(() => reject(new Error('no pong')), 5000);
    socket.addEventListener('open', () => socket.send('ping'));
    socket.addEventListener('message', (event) => {
      const message = JSON.parse(event.data);
      if (message.type === 'pong') {
        clearTimeout(timer);
        socket.close();
        resolve(message.type);
      }
    });
  }));
  expect(reply).toBe('pong');
});

// An expired code cannot change on the server, so the app keeps its copy and
// stops downloading it; the live check goes on refreshing.
function countSessionFetches(page) {
  const counts = {};
  page.on('request', (request) => {
    const { pathname } = new URL(request.url());
    const match = pathname.match(/^\/api\/sessions\/(.+)$/);
    if (match) {
      counts[match[1]] = (counts[match[1]] || 0) + 1;
    }
  });
  return counts;
}

test('an expired previous check is fetched once and kept, while the live check keeps refreshing', async ({ page }) => {
  const counts = countSessionFetches(page);
  await openHistoryPage(page);
  await expect(page.locator('#session-code')).toHaveText('MHC-LIFE01');
  // Two more 5 s polls.
  const before = counts['life-session'];
  for (let poll = 0; poll < 2; poll += 1) {
    await page.waitForResponse((response) => new URL(response.url()).pathname === '/api/sessions/life-session');
  }
  expect(counts['life-session']).toBeGreaterThanOrEqual(before + 2);
  expect(counts['old-session']).toBe(1);
  // Still listed, from the kept copy.
  await page.locator('#additional-info-toggle').click();
  await expect(page.locator('#session-history')).toContainText('MHC-OLD001');
  const tracked = await page.evaluate(() => JSON.parse(sessionStorage.getItem('mesh-health-check-session-history')));
  expect(tracked).toEqual(['life-session', 'old-session']);
});

test('an exhausted check keeps refreshing until its code expires', async ({ page }) => {
  const counts = countSessionFetches(page);
  await openHistoryPage(page);
  await page.route('**/api/sessions/old-session', (route) => route.fulfill({
    contentType: 'application/json',
    body: JSON.stringify(lifeSession({
      id: 'old-session', code: 'MHC-OLD001', status: 'exhausted',
      useCount: 3, usesRemaining: 0, matchedAt: Date.now() - 2000,
    })),
  }));
  await page.reload();
  await expect(page.locator('#session-code')).toHaveText('MHC-LIFE01');
  const before = counts['old-session'] || 0;
  for (let poll = 0; poll < 2; poll += 1) {
    await page.waitForResponse((response) => new URL(response.url()).pathname === '/api/sessions/old-session');
  }
  expect(counts['old-session']).toBeGreaterThanOrEqual(before + 2);
});

test('a kept check is dropped without a request once its result retention passes', async ({ page }) => {
  const counts = countSessionFetches(page);
  await openHistoryPage(page);
  await page.route('**/api/sessions/old-session', (route) => route.fulfill({
    contentType: 'application/json',
    body: JSON.stringify(lifeSession({
      id: 'old-session', code: 'MHC-OLD001', status: 'expired',
      createdAt: Date.now() - 3600000, expiresAt: Date.now() - 3000000, matchedAt: Date.now() - 3500000,
      useCount: 1, usesRemaining: 2,
      resultExpiresAt: Date.now() + 1500,
    })),
  }));
  await page.reload();
  await expect(page.locator('#session-code')).toHaveText('MHC-LIFE01');
  await expect.poll(
    () => page.evaluate(() => JSON.parse(sessionStorage.getItem('mesh-health-check-session-history'))),
    { timeout: 12000 },
  ).toEqual(['life-session']);
  // Fetched at load only (the reload's one, plus the first page load's).
  expect(counts['old-session']).toBeLessThanOrEqual(2);
  await page.locator('#additional-info-toggle').click();
  await expect(page.locator('#session-history')).not.toContainText('MHC-OLD001');
});

// /api/bootstrap repeats the socket's snapshot, so while the socket is open and
// talking the poll runs once a minute instead of every 5 s.
async function countedBootstrap(page) {
  const counter = { count: 0 };
  await page.route('**/api/bootstrap', (route) => {
    counter.count += 1;
    return route.fulfill({ contentType: 'application/json', body: JSON.stringify(mapBootstrap([])) });
  });
  await page.route('**/api/sessions/*', (route) => route.fulfill({
    contentType: 'application/json',
    body: JSON.stringify(lifeSession()),
  }));
  return counter;
}

for (const path of ['/app', '/share/life-session']) {
  test(`${path.split('/')[1]} page polls bootstrap once a minute while the socket is healthy`, async ({ page }) => {
    await page.clock.install();
    await stallPage(page, { socketMode: 'chatty' });
    const bootstrap = await countedBootstrap(page);
    await page.goto(path);
    await expect(page.locator('#session-code')).toHaveText('MHC-LIFE01');
    await page.clock.runFor(1000);
    const before = bootstrap.count;
    await page.clock.runFor(125000);
    // Every 5 s would be 25 more; once a minute is 2.
    expect(bootstrap.count - before).toBeGreaterThanOrEqual(1);
    expect(bootstrap.count - before).toBeLessThanOrEqual(3);
  });
}

test('the 5 s bootstrap poll returns as soon as the socket goes quiet', async ({ page }) => {
  await page.clock.install();
  await stallPage(page, { socketMode: 'chatty' });
  const bootstrap = await countedBootstrap(page);
  await page.goto('/app');
  await expect(page.locator('#session-code')).toHaveText('MHC-LIFE01');
  await page.clock.runFor(30000);
  await page.evaluate(() => { window.__chatty = false; });
  // Healthy for 15 s after the last frame, then polled every 5 s.
  await page.clock.runFor(16000);
  const before = bootstrap.count;
  await page.clock.runFor(20000);
  expect(bootstrap.count - before).toBeGreaterThanOrEqual(3);
});

// The explainer link (EXPLAINER_VIDEO_URL). The test server sets none, so the
// configured case patches the real bootstrap with a video URL.
const EXPLAINER_URL = 'https://www.youtube.com/watch?v=abc123XYZ_-';

async function openWithExplainer(page) {
  await page.addInitScript(() => {
    window.WebSocket = class {
      addEventListener() {}
      close() {}
    };
  });
  await page.route('**/api/bootstrap', async (route) => {
    const response = await route.fetch();
    const payload = await response.json();
    payload.site = { ...payload.site, explainerVideoUrl: EXPLAINER_URL };
    await route.fulfill({ response, json: payload });
  });
  await page.goto('/app');
  await expect(page.locator('#session-code')).toContainText('MHC-', { timeout: 10000 });
}

test('no explainer link in Three Easy Steps when none is configured', async ({ page }) => {
  await page.goto('/app');
  await expect(page.locator('#session-code')).toContainText('MHC-', { timeout: 10000 });
  await expect(page.locator('#explainer-video')).toBeHidden();
});

test('Three Easy Steps links the explainer video in a new tab, on desktop and phone', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await openWithExplainer(page);
  const link = page.locator('#command-center .panel-header #explainer-video-link');
  await expect(link).toBeVisible();
  await expect(link).toHaveText('Watch how it works');
  await expect(link).toHaveAttribute('href', EXPLAINER_URL);
  await expect(link).toHaveAttribute('target', '_blank');
  await expect(link).toHaveAttribute('rel', 'noopener noreferrer');
  const box = await link.boundingBox();
  expect(box.height).toBeGreaterThanOrEqual(44);
  // Beside the heading on desktop.
  const heading = await page.locator('#command-center .panel-header h2').boundingBox();
  expect(box.x).toBeGreaterThan(heading.x + heading.width);

  // Phone: still in the panel header, and nothing runs off the screen.
  await page.setViewportSize({ width: 360, height: 800 });
  await expect(link).toBeVisible();
  const phoneBox = await link.boundingBox();
  expect(phoneBox.x + phoneBox.width).toBeLessThanOrEqual(360);
});

test('app page explains a result sent with 1-byte path IDs', async ({ page }) => {
  const target = mapObserver(MAP_TEST_KEYS.target, 'Target Observer', 42.3601, -71.0589, 'BOS');
  const now = Date.now();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.addInitScript(() => {
    sessionStorage.setItem('mesh-health-check-session-id', 'map-session');
    sessionStorage.setItem('mesh-health-check-session-history', JSON.stringify(['map-session']));
  });
  await openMockMapSession(page, [target], [target], 'test-carto-key', {
    path: '/app',
    seenKeys: [target.key],
    receipts: [pathReceipt(target, [{ hash: '24' }, { hash: '11', label: target.label, key: target.key, lat: 42.36, lon: -71.06 }], now - 5000)],
    session: { matchedAt: now - 5000, useCount: 1, observedCount: 1, expectedCount: 1, healthPercent: 100, healthLabel: 'VERY HEALTHY' },
  });
  await expect(page.locator('#path-id-note')).toHaveText("Sent with 1-byte path IDs, the MeshCore default. Many repeaters share the same ID, so most can't be named or mapped. The score is not affected.");
  await expect(page.locator('#path-id-note')).toBeVisible();
});
