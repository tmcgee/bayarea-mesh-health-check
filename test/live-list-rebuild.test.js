// A code made while no observer is live (after a restart, a broker outage or
// a sleeping host) must not be scored against the 7-day top-N stand-in for its
// whole life. MHC-A0EEDE showed 58 of 58 that way. The live list is taken once
// packets have been flowing for the settle time; until then the code reports
// who heard it and no percentage.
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
const KEYS = [
  'AF07FC2005E04D08DDA921E64985E62201BF974AE0B0E35084B804229ED11A2B',
  '01F0E86393494B0BE83E3D93BD528456DE39F389B9DCF802BC90B21F66EA88A6',
  'C689DF3FEB9A7A5EF05E9642C75ABB8C10DF13D974F196027AA7945BEA996FA4',
  '34945E9CDD2680CD8F2B760211271A9C2E99289A70872B5B224DC616BE357048',
];

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mesh-health-live-list-'));
const files = {
  observers: path.join(tempDir, 'observer.json'),
  activity: path.join(tempDir, 'observer-activity.json'),
  results: path.join(tempDir, 'session-results.json'),
};
const today = new Date().toISOString().slice(0, 10);
fs.writeFileSync(files.observers, `${JSON.stringify(Object.fromEntries(
  KEYS.map((key, index) => [key, { name: `Observer ${index + 1}` }]),
))}\n`, 'utf8');
// All four were busy today but went quiet an hour ago: inside the 7-day
// ranking and retention, outside the 15-minute live window. Two of them are
// the stand-in a code would otherwise be scored against.
fs.writeFileSync(files.activity, `${JSON.stringify({
  version: 1,
  observers: Object.fromEntries(KEYS.map((key, index) => [key, {
    days: { [today]: 100 - index },
    lastPacketAt: Date.now() - 3600000,
  }])),
})}\n`, 'utf8');
fs.writeFileSync(files.results, '{\n  "version": 1,\n  "sessions": []\n}\n', 'utf8');

process.env.MESH_HEALTH_DISABLE_RUNTIME = 'true';
process.env.TURNSTILE_ENABLED = 'false';
process.env.LOG_LEVEL = 'error';
process.env.OBSERVERS_FILE = files.observers;
process.env.OBSERVER_ACTIVITY_FILE = files.activity;
process.env.RESULTS_FILE = files.results;
process.env.TEST_CHANNEL_NAME = 'health-check';
process.env.TEST_CHANNEL_SECRET = SECRET;
process.env.KNOWN_OBSERVERS = '';
process.env.OBSERVER_TARGET_MODE = 'active';
process.env.OBSERVER_TOP_COUNT = '2';
process.env.OBSERVER_TOP_WINDOW_DAYS = '7';
process.env.OBSERVER_ACTIVE_WINDOW_SECONDS = '900';
process.env.OBSERVER_RETENTION_SECONDS = '14400';
process.env.OBSERVER_LIVE_LIST_SETTLE_SECONDS = '120';
process.env.REGIONS_FILE = '';
process.env.UPLINK_CODES_FILE = '';
process.env.REGION_FALLBACK = '';
process.env.REQUIRE_REGION_MATCH = 'false';

const serverModule = await import(
  `${pathToFileURL(path.join(REPO_DIR, 'server.js')).href}?live-list=${Date.now()}`
);
const { ingestMqttMessage, rebuildPendingLiveLists, resetTestState, server, flushScheduledWrites } = serverModule;

let baseUrl = '';

function status(key, index) {
  ingestMqttMessage(`meshcore/SFO/${key}/status`, Buffer.from(JSON.stringify({ name: `Observer ${index + 1}` })));
}

function hear(key, message, hash) {
  const envelope = buildGroupTextEnvelope({
    secretHex: SECRET,
    sender: 'KO6JOT',
    message,
    messageHash: hash,
    timestamp: 1795500000,
  });
  ingestMqttMessage(`meshcore/SFO/${key}/packets`, Buffer.from(JSON.stringify(envelope)));
}

async function createSession() {
  const response = await fetch(`${baseUrl}/api/sessions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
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

test('a code made while nobody is live waits for the live list instead of scoring against the stand-in', async () => {
  resetTestState();
  const created = await createSession();
  assert.equal(created.expectedObserverSource, 'top-window', 'the stand-in exists, so this is the case that misled');

  // Packets resume; all four report, then two hear the code.
  KEYS.forEach(status);
  hear(KEYS[0], created.code, 'A1A1000000000001');
  hear(KEYS[1], created.code, 'A1A1000000000001');

  const loading = await getSession(created.id);
  assert.equal(loading.healthMeasured, true);
  assert.equal(loading.healthRated, false);
  assert.equal(loading.healthUnratedReason, 'live-list-loading');
  assert.equal(loading.observedCount, 2);
  assert.equal(loading.regionCoverage, null, 'Regions Reached would be a fraction of itself');
  assert.equal(rebuildPendingLiveLists(Date.now()), false, 'not before the settle time');

  // The prune loop takes the list once the settle time has passed.
  assert.equal(rebuildPendingLiveLists(Date.now() + 121000), true);
  const scored = await getSession(created.id);
  assert.equal(scored.expectedObserverSource, 'active-at-match');
  assert.equal(scored.expectedCount, 4);
  assert.equal(scored.observedCount, 2);
  assert.equal(scored.healthPercent, 50);
  assert.equal(scored.healthRated, true);
  assert.equal(scored.healthUnratedReason, null);
  assert.equal(rebuildPendingLiveLists(Date.now() + 240000), false, 'taken once, then frozen');
});

test('a code made while observers are live keeps the list from its creation', async () => {
  resetTestState();
  KEYS.slice(0, 3).forEach(status);
  const created = await createSession();
  assert.equal(created.expectedObserverSource, 'active-window');
  status(KEYS[3], 3);
  hear(KEYS[0], created.code, 'B2B2000000000002');
  assert.equal(rebuildPendingLiveLists(Date.now() + 121000), false);
  const session = await getSession(created.id);
  assert.equal(session.expectedObserverSource, 'active-window');
  assert.equal(session.expectedCount, 3, 'the observer that woke later does not join the denominator');
  assert.equal(session.healthRated, true);
});
