import { expect, test } from '@playwright/test';

import { buildGroupTextEnvelope } from '../support/build-meshcore-fixture.js';

// "Observers outside the boundary are never shown or scored." The browser only
// shows what the server sends, so this runs the real server (see
// scripts/start-boundary-test-server.js) with two in-area observers and three
// out of area: a code in outOfArea, a code no block lists, and an unlisted code
// with its own position outside the region. All three hear the code; none may
// appear as a card, heard or not heard, nor on the map or in the count.
const CONTROL = 'http://127.0.0.1:3195/ingest';
const SECRET = 'E6D973AAC5101145AD3A3F3A0B3D52EB';
const KEYS = {
  inHeard: 'A1A1A1A1AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
  inQuiet: 'B2B2B2B2BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB',
  listedOut: 'C3C3C3C3CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC',
  unlistedCode: 'D4D4D4D4DDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDD',
  positionedOutside: 'E5E5E5E5EEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEE',
  scoredLate: 'F6F6F6F6FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF',
  late: '0707070700000000000000000000000000000000000000000000000000000000',
};
test.describe.configure({ mode: 'serial' });

const OUT_NAMES = ['Listed Out Observer', 'Unlisted Code Observer', 'Outside Position Observer'];

async function ingest(request, messages) {
  const response = await request.post(CONTROL, { data: messages });
  expect(response.status()).toBe(204);
}

const status = (code, key, body) => ({ topic: `meshcore/${code}/${key}/status`, payload: body });
const hear = (code, key, message, hash) => ({
  topic: `meshcore/${code}/${key}/packets`,
  payload: buildGroupTextEnvelope({
    secretHex: SECRET, sender: 'KO6JOT', message, messageHash: hash, timestamp: Math.floor(Date.now() / 1000),
  }),
});

test('out-of-area observers that hear a code never appear as cards, markers or in the count', async ({ page, request }) => {
  await ingest(request, [
    status('SFO', KEYS.inHeard, { name: 'In Area Heard', location: { latitude: 0.5, longitude: 0.5 } }),
    status('SFO', KEYS.inQuiet, { name: 'In Area Quiet', location: { latitude: 0.4, longitude: 0.4 } }),
    status('XXX', KEYS.listedOut, { name: OUT_NAMES[0] }),
    status('LAX', KEYS.unlistedCode, { name: OUT_NAMES[1] }),
    status('LAX', KEYS.positionedOutside, { name: OUT_NAMES[2], location: { latitude: 5, longitude: 5 } }),
  ]);

  await page.addInitScript(() => {
    window.WebSocket = class {
      addEventListener() {}
      close() {}
    };
  });
  await page.goto('/app');
  await expect(page.locator('#session-code')).toHaveText(/^[A-Z]+-[0-9A-F]+$/, { timeout: 10000 });
  const code = (await page.locator('#session-code').innerText()).trim();

  const hash = 'B0B0000000000001';
  await ingest(request, [
    hear('SFO', KEYS.inHeard, `${code} boundary`, hash),
    hear('XXX', KEYS.listedOut, `${code} boundary`, hash),
    hear('LAX', KEYS.unlistedCode, `${code} boundary`, hash),
    hear('LAX', KEYS.positionedOutside, `${code} boundary`, hash),
  ]);

  // The in-area pair is scored: 1 of 2, and both get a marker.
  // The WebSocket is stubbed, so the page catches up on the 5 s poll.
  await expect(page.locator('#observer-map .observer-map-icon.seen')).toHaveCount(1, { timeout: 15000 });
  await expect(page.locator('#observer-map .observer-map-icon')).toHaveCount(2);

  await page.locator('#additional-info-toggle').click();
  const cards = page.locator('#receipts .receipt-card');
  await expect(cards.filter({ hasText: 'In Area Heard' })).toHaveCount(1);
  await expect(cards.filter({ hasText: 'In Area Quiet' })).toHaveCount(1);

  const filter = page.locator('#receipts-filter');
  await filter.locator('.region-btn', { hasText: /^Not heard/ }).click();
  await expect(cards).toHaveCount(1);
  await expect(cards).toContainText('In Area Quiet');
  await expect(filter.getByRole('button', { name: /^Not heard 1$/ })).toBeVisible();

  await filter.locator('.region-btn', { hasText: /^All/ }).click();
  await expect(cards).toHaveCount(2);
  const pageText = await page.locator('body').innerText();
  for (const name of OUT_NAMES) {
    expect(pageText).not.toContain(name);
  }
});

// An in-area observer that came online after the code was first heard, and did
// not hear it, is not scored (one that hears always joins the score). It keeps
// its "Not scored" card in the list but gets no marker on the map.
test('observers that are not scored are listed but not on the map', async ({ page, request }) => {
  await ingest(request, [
    status('SFO', KEYS.scoredLate, { name: 'Scored Observer', location: { latitude: 0.3, longitude: 0.3 } }),
  ]);
  await page.addInitScript(() => {
    window.WebSocket = class {
      addEventListener() {}
      close() {}
    };
  });
  await page.goto('/app');
  await expect(page.locator('#session-code')).toHaveText(/^[A-Z]+-[0-9A-F]+$/, { timeout: 10000 });
  const code = (await page.locator('#session-code').innerText()).trim();
  const markers = page.locator('#observer-map .observer-map-icon');
  await expect.poll(() => markers.count()).toBeGreaterThan(0);
  const scoredMarkers = await markers.count();

  // The target is fixed when the code is first heard, so the late observer
  // comes online after that.
  const hash = 'B0B0000000000002';
  await ingest(request, [hear('SFO', KEYS.scoredLate, `${code} late`, hash)]);
  await expect(page.locator('#observer-map .observer-map-icon.seen')).toHaveCount(1, { timeout: 15000 });
  await ingest(request, [
    status('SFO', KEYS.late, { name: 'Late Observer', location: { latitude: 0.6, longitude: 0.6 } }),
  ]);

  await page.locator('#additional-info-toggle').click();
  const cards = page.locator('#receipts .receipt-card');
  await expect(cards.filter({ hasText: 'Late Observer' })).toHaveCount(1, { timeout: 15000 });
  await expect(page.locator('#receipts .receipts-unscored-note')).toBeVisible();
  await expect(page.locator('#observer-map .observer-map-icon.seen')).toHaveCount(1);
  await expect(markers).toHaveCount(scoredMarkers);
});
