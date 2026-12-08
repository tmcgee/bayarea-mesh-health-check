// Extra reach: metros a test can reach by radio, but too rarely to expect.
//
// Las Vegas observers run the Bay Area's radio settings, and Las Vegas codes
// have been heard on the radio in Sonoma by way of Reno. The link is real but
// rare, so scoring those observers as expected would pull every Bay Area score
// down. An extraReach uplink code lists them and shows their receipts, and
// keeps them out of the score entirely. These tests pin that contract.
import './support/isolate-env.js';
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { buildGroupTextEnvelope } from './support/build-meshcore-fixture.js';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_DIR = path.resolve(TEST_DIR, '..');
const SECRET = 'E6D973AAC5101145AD3A3F3A0B3D52EB';

const KEYS = {
  bayA: 'AF07FC2005E04D08DDA921E64985E62201BF974AE0B0E35084B804229ED11A2B',
  bayB: '01F0E86393494B0BE83E3D93BD528456DE39F389B9DCF802BC90B21F66EA88A6',
  bayC: 'C689DF3FEB9A7A5EF05E9642C75ABB8C10DF13D974F196027AA7945BEA996FA4',
  vegas: '34945E9CDD2680CD8F2B760211271A9C2E99289A70872B5B224DC616BE357048',
  // Uplinks through LAS but publishes a position inside the covered area.
  vegasCodeLocatedHere: '7A65C1C0AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
  // Listed in both extraReach and outOfArea: out of area wins.
  both: 'B8AE4893BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB',
  // Uplinks through LAX, which no block lists: out of area.
  socal: 'D0D0D0D0DDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDD',
};

function square(label, macro, west, south, east, north) {
  return {
    type: 'Feature',
    properties: { label, macro },
    geometry: {
      type: 'Polygon',
      coordinates: [[[west, south], [east, south], [east, north], [west, north], [west, south]]],
    },
  };
}

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mesh-health-extra-reach-'));
const files = {
  observers: path.join(tempDir, 'observer.json'),
  activity: path.join(tempDir, 'observer-activity.json'),
  results: path.join(tempDir, 'session-results.json'),
  regions: path.join(tempDir, 'regions.geojson'),
  codes: path.join(tempDir, 'uplink-codes.json'),
};
fs.writeFileSync(files.observers, '{}\n', 'utf8');
fs.writeFileSync(files.activity, '{\n  "version": 1,\n  "observers": {}\n}\n', 'utf8');
fs.writeFileSync(files.results, '{\n  "version": 1,\n  "sessions": []\n}\n', 'utf8');
fs.writeFileSync(files.regions, `${JSON.stringify({
  type: 'FeatureCollection',
  features: [square('Alpha', 'North', 0, 0, 1, 1)],
})}\n`, 'utf8');
fs.writeFileSync(files.codes, `${JSON.stringify({
  codes: {
    SFO: { group: 'North', label: 'San Francisco' },
    // Also in extraReach below: extra reach wins over codes.
    LAS: { group: 'North', label: 'Wrongly in area' },
  },
  outOfArea: { XXX: 'Somewhere else' },
  extraReach: {
    $comment: 'ignored',
    LAS: { label: 'Las Vegas', evidence: 'test' },
    XXX: { label: 'Never shown' },
  },
})}\n`, 'utf8');

process.env.MESH_HEALTH_DISABLE_RUNTIME = 'true';
process.env.TURNSTILE_ENABLED = 'false';
process.env.LOG_LEVEL = 'error';
process.env.OBSERVERS_FILE = files.observers;
process.env.OBSERVER_ACTIVITY_FILE = files.activity;
process.env.RESULTS_FILE = files.results;
process.env.REGIONS_FILE = files.regions;
process.env.REGION_NAME_PROPERTY = 'label';
process.env.REGION_GROUP_PROPERTY = 'macro';
process.env.UPLINK_CODES_FILE = files.codes;
process.env.REGION_FALLBACK = 'uplink-code';
process.env.TEST_CHANNEL_NAME = 'health-check';
process.env.TEST_CHANNEL_SECRET = SECRET;
process.env.OBSERVER_RETENTION_SECONDS = '14400';
process.env.OBSERVER_TARGET_MODE = 'active';
process.env.OBSERVER_MIN_SCORING_SET = '1';
process.env.REQUIRE_REGION_MATCH = 'false';
delete process.env.SITE_URL;

const serverModule = await import(
  `${pathToFileURL(path.join(REPO_DIR, 'server.js')).href}?extra-reach=${Date.now()}`
);
const { ingestMqttMessage, resetTestState, server, flushScheduledWrites } = serverModule;

let baseUrl = '';

function status(code, key, body) {
  ingestMqttMessage(`meshcore/${code}/${key}/status`, Buffer.from(JSON.stringify(body)));
}

function seedObservers() {
  resetTestState();
  status('SFO', KEYS.bayA, { name: 'Bay A', location: { latitude: 0.5, longitude: 0.5 } });
  status('SFO', KEYS.bayB, { name: 'Bay B', location: { latitude: 0.4, longitude: 0.4 } });
  status('SFO', KEYS.bayC, { name: 'Bay C' });
  status('LAS', KEYS.vegas, { name: 'Pahrump obs' });
  status('LAS', KEYS.vegasCodeLocatedHere, { name: 'Moved In', location: { latitude: 0.6, longitude: 0.6 } });
  status('XXX', KEYS.both, { name: 'Both Lists' });
}

function hear(code, observerKey, { message, hash }) {
  const envelope = buildGroupTextEnvelope({
    secretHex: SECRET,
    sender: 'KO6JOT',
    message,
    messageHash: hash,
    timestamp: 1795500000,
  });
  ingestMqttMessage(`meshcore/${code}/${observerKey}/packets`, Buffer.from(JSON.stringify(envelope)));
}

async function bootstrap() {
  const response = await fetch(`${baseUrl}/api/bootstrap`);
  assert.equal(response.status, 200);
  return response.json();
}

async function createSession(body = {}) {
  const response = await fetch(`${baseUrl}/api/sessions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  assert.equal(response.status, 201);
  return response.json();
}

async function getSession(id) {
  const response = await fetch(`${baseUrl}/api/sessions/${id}`);
  assert.equal(response.status, 200);
  return response.json();
}

before(async () => {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  flushScheduledWrites();
  await new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
  fs.rmSync(tempDir, { recursive: true, force: true });
});

test('an extra-reach observer is listed, labelled, and never a default target', async () => {
  seedObservers();
  const payload = await bootstrap();
  const directory = new Map(payload.observerDirectory.map((observer) => [observer.key, observer]));
  const vegas = directory.get(KEYS.vegas);
  assert.ok(vegas, 'extra reach is listed, unlike out of area');
  assert.equal(vegas.extraReach, true);
  assert.equal(vegas.extraReachLabel, 'Las Vegas');
  assert.equal(vegas.place, null, 'an extraReach code never places the observer, even when also in codes');
  assert.equal(payload.observerStats.extraReachCount, 1);
  const defaults = payload.defaultObservers.map((observer) => observer.key);
  assert.equal(defaults.includes(KEYS.vegas), false);
  assert.equal(defaults.includes(KEYS.bayC), true, 'an unlocated in-area observer is still a target');
});

test('own coordinates inside the area win over an extraReach code', async () => {
  seedObservers();
  const payload = await bootstrap();
  const movedIn = payload.observerDirectory.find((observer) => observer.key === KEYS.vegasCodeLocatedHere);
  assert.equal(movedIn.extraReach, false);
  assert.equal(movedIn.place, 'alpha');
  assert.equal(payload.defaultObservers.some((observer) => observer.key === KEYS.vegasCodeLocatedHere), true);
});

test('out of area wins over extra reach', async () => {
  seedObservers();
  const payload = await bootstrap();
  assert.equal(payload.observerDirectory.some((observer) => observer.key === KEYS.both), false);
  assert.equal(payload.observerStats.outOfAreaCount, 1);
});

test('an extra-reach receipt is shown but adds nothing to the score', async () => {
  seedObservers();
  const created = await createSession();
  const expectedAtStart = created.expectedObservers.map((observer) => observer.key);
  assert.equal(expectedAtStart.includes(KEYS.vegas), false);

  hear('SFO', KEYS.bayA, { message: created.code, hash: 'E0E0000000000001' });
  hear('LAS', KEYS.vegas, { message: created.code, hash: 'E0E0000000000001' });
  const session = await getSession(created.id);

  assert.equal(session.receipts.length, 2, 'both receipts are reported');
  const vegasReceipt = session.receipts.find((receipt) => receipt.observerKey === KEYS.vegas);
  assert.equal(vegasReceipt.extraReach, true);
  assert.equal(vegasReceipt.extraReachLabel, 'Las Vegas');
  const bayReceipt = session.receipts.find((receipt) => receipt.observerKey === KEYS.bayA);
  assert.equal(bayReceipt.extraReach, false);

  const scored = session.expectedObservers.map((observer) => observer.key);
  assert.equal(scored.includes(KEYS.vegas), false, 'never joins the denominator');
  assert.equal(session.observedCount, 1);
  assert.equal(session.expectedCount, scored.length);
  assert.equal(session.healthPercent, Math.round((1 / scored.length) * 100));
  assert.deepEqual(session.extraReach, {
    count: 1,
    observers: [{ key: KEYS.vegas, label: 'Pahrump obs', area: 'Las Vegas' }],
  });
  for (const entry of Object.values(session.scopeScores || {})) {
    assert.ok(entry.observedCount <= 1, 'no scope score counts the extra-reach receipt');
  }
});

test('a code heard only by extra reach is measured, at zero', async () => {
  seedObservers();
  const created = await createSession();
  hear('LAS', KEYS.vegas, { message: created.code, hash: 'E0E0000000000002' });
  const session = await getSession(created.id);
  assert.equal(session.observedCount, 0);
  assert.equal(session.healthMeasured, true);
  assert.equal(session.healthPercent, 0);
  assert.equal(session.extraReach.count, 1);
});

test('an explicit allowlist scores an extra-reach observer verbatim', async () => {
  seedObservers();
  const created = await createSession({
    expectedObserverKeys: [KEYS.vegas, KEYS.bayA],
    allowlistEnabled: true,
  });
  hear('LAS', KEYS.vegas, { message: created.code, hash: 'E0E0000000000003' });
  const session = await getSession(created.id);
  assert.deepEqual(session.expectedObservers.map((observer) => observer.key).sort(), [KEYS.bayA, KEYS.vegas].sort());
  assert.equal(session.observedCount, 1);
  assert.equal(session.expectedCount, 2);
  assert.equal(session.extraReach.count, 0, 'picked by the user, so scored, not extra');
  assert.equal(session.receipts[0].extraReach, false);
});

test('a receipt from an observer on an unlisted code is dropped and never scored', async () => {
  seedObservers();
  status('LAX', KEYS.socal, { name: 'Los Angeles obs' });
  const payload = await bootstrap();
  assert.equal(payload.observerDirectory.some((observer) => observer.key === KEYS.socal), false);
  assert.deepEqual(payload.observerStats.unknownUplinkCodes, { LAX: 1 });

  const created = await createSession();
  hear('SFO', KEYS.bayA, { message: created.code, hash: 'E0E0000000000009' });
  hear('LAX', KEYS.socal, { message: created.code, hash: 'E0E0000000000009' });
  const session = await getSession(created.id);
  assert.deepEqual(session.receipts.map((receipt) => receipt.observerKey), [KEYS.bayA]);
  assert.equal(session.observedCount, 1);
  assert.equal(session.expectedObservers.some((observer) => observer.key === KEYS.socal), false);
  assert.equal(session.extraReach.count, 0);
});
