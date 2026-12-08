// The frequency rule (1.4.0): an observer whose status reports a radio frequency a
// test cannot reach is outside radio reach and excluded everywhere, exactly as an
// out-of-area observer is: not listed, not a target, its receipts dropped. Reno runs
// two meshes, 911.0 and the Bay Area's 910.525; Sacramento runs 909.875 and reaches
// the Bay Area through a radio bridge. Only 910.525 and 909.875 are reachable.
// An observer that reports no radio stays in: unknown is not off.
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
  bay: 'AF07FC2005E04D08DDA921E64985E62201BF974AE0B0E35084B804229ED11A2B',
  sacramento: '01F0E86393494B0BE83E3D93BD528456DE39F389B9DCF802BC90B21F66EA88A6',
  renoOn: 'C689DF3FEB9A7A5EF05E9642C75ABB8C10DF13D974F196027AA7945BEA996FA4',
  renoOff: '34945E9CDD2680CD8F2B760211271A9C2E99289A70872B5B224DC616BE357048',
  // Reports its radio in Hz, under `status` (the Sacramento feed's shape).
  renoOffHz: '7A65C1C0AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
  noRadio: 'B8AE4893BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB',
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

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mesh-health-frequency-'));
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
  features: [square('Alpha', 'North', 0, 0, 1, 1), square('Reno', 'Nevada', 2, 0, 3, 1)],
})}\n`, 'utf8');
fs.writeFileSync(files.codes, `${JSON.stringify({
  codes: {
    SFO: { group: 'North', label: 'San Francisco' },
    SMF: { group: 'North', label: 'Sacramento' },
    RNO: { group: 'Nevada', label: 'Reno' },
  },
  radio: {
    reachableMHz: { '910.525': 'Bay Area', '909.875': 'Sacramento (radio bridge)', 'nonsense': 'ignored' },
    toleranceMHz: 0.01,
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
  `${pathToFileURL(path.join(REPO_DIR, 'server.js')).href}?frequency-rule=${Date.now()}`
);
const { ingestMqttMessage, resetTestState, server, flushScheduledWrites } = serverModule;

let baseUrl = '';

function status(code, key, body) {
  ingestMqttMessage(`meshcore/${code}/${key}/status`, Buffer.from(JSON.stringify(body)));
}

function seedObservers() {
  resetTestState();
  status('SFO', KEYS.bay, { name: 'Bay', radio: '910.525,62.5,7,5' });
  status('SMF', KEYS.sacramento, { name: 'Sac', radio: '909.875,62.5,9,5' });
  status('RNO', KEYS.renoOn, { name: 'Reno on', radio: '910.525,62.5,7,5', location: { latitude: 0.5, longitude: 2.5 } });
  status('RNO', KEYS.renoOff, { name: 'Reno off', radio: '911.0,62.5,7,5', location: { latitude: 0.4, longitude: 2.4 } });
  status('RNO', KEYS.renoOffHz, { status: { name: 'Reno Hz', radio: '911000000,62500,7,5' } });
  status('SFO', KEYS.noRadio, { name: 'No radio', radio: '' });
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

async function json(url, init) {
  const response = await fetch(`${baseUrl}${url}`, init);
  assert.ok(response.ok, `${url} -> ${response.status}`);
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

test('off-frequency observers are not listed or targeted; reachable and unknown radios are', async () => {
  seedObservers();
  const payload = await json('/api/bootstrap');
  const listed = new Set(payload.observerDirectory.map((observer) => observer.key));
  assert.equal(listed.has(KEYS.bay), true);
  assert.equal(listed.has(KEYS.sacramento), true, '909.875 is reachable by the Sacramento bridge');
  assert.equal(listed.has(KEYS.renoOn), true, 'a Reno observer on 910.525 is in');
  assert.equal(listed.has(KEYS.noRadio), true, 'no reported radio is unknown, not off');
  assert.equal(listed.has(KEYS.renoOff), false, '911.0 cannot hear a test');
  assert.equal(listed.has(KEYS.renoOffHz), false, 'Hz under `status` reads as 911.0 MHz');
  assert.equal(payload.observerStats.offFrequencyCount, 2);
  assert.equal(payload.observerStats.outOfAreaCount, 0, 'off frequency is counted apart from the boundary');
  assert.deepEqual(payload.observerStats.reachableMHz, [910.525, 909.875]);
  const defaults = new Set(payload.defaultObservers.map((observer) => observer.key));
  assert.equal(defaults.has(KEYS.renoOn), true, 'Reno on our frequency is scored');
  assert.equal(defaults.has(KEYS.renoOff), false);
});

test('a receipt from an off-frequency observer is dropped and never scored', async () => {
  seedObservers();
  const created = await json('/api/sessions', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
  });
  assert.equal(created.expectedObservers.some((observer) => observer.key === KEYS.renoOff), false);
  hear('RNO', KEYS.renoOn, { message: created.code, hash: 'F0F0000000000001' });
  hear('RNO', KEYS.renoOff, { message: created.code, hash: 'F0F0000000000001' });
  const session = await json(`/api/sessions/${created.id}`);
  assert.deepEqual(session.receipts.map((receipt) => receipt.observerKey), [KEYS.renoOn]);
  assert.equal(session.observedCount, 1);
  assert.equal(session.receipts[0].extraReach, false, 'Reno is in area now, not extra reach');
});

test('a later status on a reachable frequency brings the observer back', async () => {
  seedObservers();
  status('RNO', KEYS.renoOff, { name: 'Reno off', radio: '910.525,62.5,7,5' });
  const payload = await json('/api/bootstrap');
  assert.equal(payload.observerDirectory.some((observer) => observer.key === KEYS.renoOff), true);
  // An empty radio afterwards keeps the last known frequency.
  status('RNO', KEYS.renoOff, { name: 'Reno off', radio: '' });
  const again = await json('/api/bootstrap');
  assert.equal(again.observerDirectory.some((observer) => observer.key === KEYS.renoOff), true);
});
