// One feed down on a merged relay (1.6.0): the pill, the notes and the cards, on
// the app page and the share page.
import { test, expect } from '@playwright/test';

const KEYS = [1, 2, 3, 4, 5].map((digit) => `${digit}F`.padEnd(64, String(digit)));
const observer = (index, extra = {}) => ({
  key: KEYS[index], hash: '1F', shortKey: `${KEYS[index].slice(0, 6)}...`, label: `Observer ${index + 1}`,
  isActive: true, isRetained: true, lat: 38.2 + (index / 20), lon: -122.4 + (index / 20), hasLocation: true, ...extra,
});
const DIRECTORY = KEYS.map((key, index) => observer(index));
const FEEDS = (sacmesh, gomesh = true) => [
  { name: 'gomesh', label: 'GoMesh', up: gomesh }, { name: 'sacmesh', label: 'SacMesh', up: sacmesh },
];

function bootstrap(mqtt) {
  return {
    site: { title: 'Bay Area MeshCore Health Check', version: '1.6.1+upstream.1.3.8' },
    mqtt: { connected: true, broker: 'relay.example.test', topics: ['meshcore/#'], feedStatus: null, ...mqtt },
    testChannel: { name: 'healthcheck', hash: '99' },
    turnstile: { enabled: false, verified: true },
    defaultObserverSource: 'active-window',
    defaultObserverKeys: KEYS,
    defaultObservers: DIRECTORY,
    observerDirectory: DIRECTORY,
    activeObservers: DIRECTORY,
    observerStats: { activeCount: 5, windowSeconds: 900, configuredCount: 0, topWindowDays: 7, topCount: 10, hashDisplayBytes: 1, distanceUnit: 'mi' },
    availableRegions: [], regionTree: [], results: { retentionSeconds: 604800 }, serverTime: Date.now(),
  };
}

// Observers 1-3 are scored; 4 and 5 are carried only by the feed that dropped,
// and 4 heard it anyway.
function check(overrides = {}) {
  const now = Date.now();
  const receipt = (index, at) => ({
    observerKey: KEYS[index], observerLabel: `Observer ${index + 1}`, observerHash: '1F', observerShortKey: KEYS[index].slice(0, 6),
    firstSeenAt: at, lastSeenAt: at, count: 1, path: [], rssi: -90, snr: 5,
  });
  return {
    id: 'feed-session', code: 'MHC-FEED01', instructions: 'Send MHC-FEED01 to #healthcheck', status: 'active',
    createdAt: now - 60000, matchedAt: now - 50000, expiresAt: now + 540000, resultExpiresAt: now + 604800000,
    maxUses: 3, useCount: 1, usesRemaining: 2, minScoringSet: 3,
    expectedCount: 3, observedCount: 2, healthPercent: 67, healthLabel: 'FAIR',
    healthMeasured: true, healthRated: true, healthUnratedReason: null,
    messageHash: 'A1B2C3D4', sender: 'KO6JOT', channelName: 'healthcheck', messageBody: 'MHC-FEED01',
    expectedObserverSource: 'active-window',
    expectedObservers: [0, 1, 2].map((index) => ({ ...observer(index), seen: index < 2 })),
    receipts: [receipt(0, now - 50000), receipt(3, now - 49000), receipt(1, now - 48000)],
    feedOutage: {
      down: ['SacMesh'], all: false, absent: false,
      observers: [
        { key: KEYS[3], label: 'Observer 4', heard: true }, { key: KEYS[4], label: 'Observer 5', heard: false },
      ],
    },
    ...overrides,
  };
}

async function open(page, { share = false, mqtt = {}, session = check() } = {}) {
  await page.addInitScript(() => {
    window.WebSocket = class {
      addEventListener() {}
      close() {}
    };
  });
  await page.route('**/api/bootstrap', (route) => route.fulfill({ json: bootstrap(mqtt) }));
  await page.route('**/api/sessions/feed-session', (route) => route.fulfill({ json: session }));
  await page.route(/basemaps\.cartocdn\.com/, (route) => route.abort());
  if (!share) {
    await page.addInitScript(() => {
      sessionStorage.setItem('mesh-health-check-session-history', JSON.stringify(['feed-session']));
      sessionStorage.setItem('mesh-health-check-session-id', 'feed-session');
    });
  }
  await page.goto(share ? '/share/feed-session' : '/app');
}

const NOTE = "The SacMesh feed was down when this was sent, so 2 observers aren't scored.";

for (const share of [false, true]) {
  const where = share ? 'share page' : 'app page';

  test(`${where}: a feed outage is explained beside the score and on the cards`, async ({ page }) => {
    for (const width of [360, 390, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      await open(page, { share });
      await expect(page.locator('#feed-outage-note')).toHaveText(NOTE);
      await expect(page.locator('#health-percent')).toHaveText('67%');
      await expect(page.locator('#observed-count')).toHaveText('2 / 3');
      await page.evaluate(() => { document.querySelector('#additional-info').open = true; });
      const right = await page.evaluate(() => Math.max(...[
        ...document.querySelectorAll('#feed-outage-note, #receipts .receipt-card, #receipts .receipt-state, #mqtt-pill'),
      ].map((el) => el.getBoundingClientRect().right)));
      expect(right).toBeLessThanOrEqual(width);
      // Neither the label nor the name may be cut off or squeezed to a sliver.
      const squeezed = await page.evaluate(() => [...document.querySelectorAll('#receipts .receipt-card')].filter((card) => {
        const state = card.querySelector('.receipt-state');
        return state.scrollWidth > state.clientWidth + 1 || card.querySelector('.receipt-title').getBoundingClientRect().height > 40;
      }).length);
      expect(squeezed).toBe(0);
    }
    const cards = await page.evaluate(() => [...document.querySelectorAll('#receipts .receipt-card')].map((card) => [
      card.querySelector('.receipt-title').textContent.trim(), card.querySelector('.receipt-state').textContent.trim(),
    ]));
    expect(cards.map(([title]) => title)).toEqual(['Observer 1', 'Observer 2', 'Observer 4', 'Observer 3', 'Observer 5']);
    expect(cards[2][1]).toMatch(/ \u00b7 Not scored: its feed was down$/);
    expect(cards[3][1]).toBe('Not heard');
    expect(cards[4][1]).toBe('Not scored: its feed was down');
    await expect(page.locator('#observer-map .leaflet-marker-icon')).toHaveCount(4);
  });

  test(`${where}: every feed down shows who heard it and no percentage`, async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await open(page, {
      share,
      session: check({
        healthRated: false, healthLabel: 'NOT RATED', healthUnratedReason: 'feeds-down', healthPercent: null,
        observedCount: 3, expectedCount: 3, feedOutage: { down: ['GoMesh', 'SacMesh'], all: true, absent: false, observers: [] },
      }),
    });
    await expect(page.locator('#health-label')).toHaveText('Heard by 3 observers');
    await expect(page.locator('#health-percent')).toHaveText('--');
    await expect(page.locator('#health-note'))
      .toHaveText('The observer feeds were down when this was sent, so there is no percentage. This is who heard it.');
    await expect(page.locator('#feed-outage-note')).toBeHidden();
  });
}

test('the note for one observer, for observers already off the list, and for nobody affected', async ({ page }) => {
  const outage = (observers, absent) => check({ feedOutage: { down: ['SacMesh'], all: false, absent, observers } });
  const note = page.locator('#feed-outage-note');
  await open(page, { session: outage([{ key: KEYS[3], label: 'Observer 4', heard: true }], false) });
  await expect(note).toHaveText("The SacMesh feed was down when this was sent, so 1 observer isn't scored.");
  await open(page, { session: outage([], true) });
  await expect(note).toHaveText("The SacMesh feed was down when this was sent, so its observers aren't scored.");
  for (const [down, names] of [
    [['GoMesh', 'SacMesh'], 'GoMesh and SacMesh'],
    [['GoMesh', 'SacMesh', 'West Coast Mesh'], 'GoMesh, SacMesh and West Coast Mesh'],
  ]) {
    for (const share of [false, true]) {
      await open(page, { share, session: check({ feedOutage: { down, all: false, absent: true, observers: [] } }) });
      await expect(note).toHaveText(`The ${names} feeds were down when this was sent, so their observers aren't scored.`);
    }
  }
  await open(page, { session: outage([], false) });
  await expect(page.locator('#health-percent')).toHaveText('67%');
  await expect(note).toBeHidden();
});

test('the MQTT label covers the feeds on the app page and stays Shared Result on the share page', async ({ page }) => {
  const pill = page.locator('#mqtt-pill');
  for (const [mqtt, text, online] of [
    [{}, 'MQTT online', true],
    [{ feedStatus: { state: 'up', feeds: FEEDS(true) } }, 'MQTT online', true],
    [{ feedStatus: { state: 'partial', feeds: FEEDS(false) } }, '1 of 2 feeds down', false],
    [{ feedStatus: { state: 'down', feeds: FEEDS(false, false) } }, 'Feeds down', false],
    [{ feedStatus: { state: 'unknown', feeds: FEEDS(null, null) } }, 'Feed status unknown', false],
    [{ connected: false, feedStatus: { state: 'partial', feeds: FEEDS(false) } }, 'MQTT offline', false],
  ]) {
    await open(page, { mqtt });
    await expect(pill).toHaveText(text);
    expect(await pill.evaluate((el) => el.classList.contains('online'))).toBe(online);
  }
  await open(page, { mqtt: { feedStatus: { state: 'partial', feeds: FEEDS(false) } } });
  await expect(pill).toHaveAttribute('title', 'GoMesh: up, SacMesh: down');
  await open(page, { share: true, mqtt: { feedStatus: { state: 'partial', feeds: FEEDS(false) } } });
  await expect(pill).toHaveText('Shared Result');
});
