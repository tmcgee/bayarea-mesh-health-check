// A finished check keeps the distance it closed with (MHC-F4E451 read 652 mi on
// the day and 635 mi two days later).
import './support/isolate-env.js';
import test, { after, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { buildGroupTextEnvelope } from './support/build-meshcore-fixture.js';

const REPO_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SECRET = 'E6D973AAC5101145AD3A3F3A0B3D52EB';
const TOKEN = 'sessions-test-token';
const MINUTE = 60 * 1000;
const key = (prefix) => prefix.padEnd(64, '0');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mesh-health-saved-distance-'));
const observerFile = path.join(tempDir, 'observer.json');
const resultsFile = path.join(tempDir, 'session-results.json');
fs.writeFileSync(observerFile, '{}\n', 'utf8');
Object.assign(process.env, {
  MESH_HEALTH_DISABLE_RUNTIME: 'true',
  TURNSTILE_ENABLED: 'false',
  LOG_LEVEL: 'error',
  OBSERVERS_FILE: observerFile,
  OBSERVER_ACTIVITY_FILE: path.join(tempDir, 'observer-activity.json'),
  RESULTS_FILE: resultsFile,
  TEST_CHANNEL_NAME: 'health-check',
  TEST_CHANNEL_SECRET: SECRET,
  SESSIONS_TOKEN: TOKEN,
});

const load = (tag) => import(`${pathToFileURL(path.join(REPO_DIR, 'server.js')).href}?saved-distance-${tag}=${Date.now()}`);
const listen = async (app) => {
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${app.server.address().port}`;
};
const close = (app) => new Promise((resolve) => app.server.close(resolve));

// One degree of longitude apart near the equator: about 69 mi a leg.
const FIRST = { key: key('2F03'), name: 'First Hop', lat: 1, lon: 0 };
const SECOND = { key: key('E945'), name: 'Second Hop', lat: 1, lon: 1 };
const OBSERVER = { key: key('EA54'), name: 'Observer', lat: 1, lon: 2 };
const FAR = { key: key('A8DB'), name: 'Far Observer', lat: 1, lon: 3 };

const realNow = Date.now;
let app;
let baseUrl;

const place = (target, node) => target.ingestMqttMessage(
  `meshcore/SFO/${node.key}/status`,
  Buffer.from(JSON.stringify({ name: node.name, location: { latitude: node.lat, longitude: node.lon } })),
);
const hear = (observer, fields) => app.ingestMqttMessage(
  `meshcore/SFO/${observer.key}/packets`,
  Buffer.from(JSON.stringify(buildGroupTextEnvelope({ secretHex: SECRET, sender: 'Tester', ...fields }))),
);
const get = async (id, base = baseUrl) => (await fetch(`${base}/api/sessions/${id}`)).json();
const listed = async (code, base = baseUrl) =>
  (await (await fetch(`${base}/api/sessions?code=${code}`, { headers: { 'x-sessions-token': TOKEN } })).json()).sessions[0];
async function createSession() {
  const response = await fetch(`${baseUrl}/api/sessions`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
  });
  assert.equal(response.status, 201);
  return response.json();
}
function closeChecks() {
  Date.now = () => realNow() + 16 * MINUTE;
  try {
    app.pruneState();
  } finally {
    Date.now = realNow;
  }
}
// What the page draws: headline, each leg, and each hop's node and position.
const drawn = (session) => ({
  longest: session.longestPacketDistance,
  text: session.longestPacketDistanceText,
  receipts: session.receipts.map((receipt) => [
    receipt.pathDistance, receipt.pathCrowFlies, receipt.pathDistanceSegments,
    receipt.pathHops.map((hop) => [hop.hash, hop.key, hop.lat, hop.lon]),
  ]),
});
const moveEverything = (target) => {
  place(target, { ...SECOND, lon: 1.8, lat: 4 });
  place(target, { ...OBSERVER, lon: 9 });
  // Shares the first hop's 2-byte ID, so a live match would refuse to guess.
  place(target, { key: key('2F03FF'), name: 'Newcomer', lat: 1, lon: 0.5 });
};

before(async () => {
  app = await load('main');
  baseUrl = await listen(app);
});
beforeEach(() => {
  app.resetTestState();
  [FIRST, SECOND, OBSERVER, FAR].forEach((node) => place(app, node));
});
after(async () => {
  Date.now = realNow;
  app.flushScheduledWrites();
  await close(app);
  fs.rmSync(tempDir, { recursive: true, force: true });
});

test('the distance is live while a check is open and fixed once it closes', async () => {
  const created = await createSession();
  hear(OBSERVER, { message: created.code, messageHash: 'AA00000000000001', timestamp: 1795413151, path: ['2F03', 'E945'] });
  const early = await get(created.id);
  hear(FAR, { message: created.code, messageHash: 'AA00000000000001', timestamp: 1795413151, path: ['2F03', 'E945', 'EA54'] });
  const open = await get(created.id);
  assert.ok(open.longestPacketDistance > early.longestPacketDistance + 60, 'a later report still raises it');

  closeChecks();
  const closed = await get(created.id);
  assert.equal(closed.status, 'expired');
  assert.deepEqual(drawn(closed), drawn(open), 'closing changes nothing');

  moveEverything(app);
  const later = await get(created.id);
  assert.deepEqual(drawn(later), drawn(closed));
  const row = await listed(created.code);
  assert.equal(row.longestPacketDistance, closed.longestPacketDistance, 'the sessions route agrees with the page');
  assert.deepEqual(row.savedPositions.hops, { '2F03': FIRST.key, E945: SECOND.key, EA54: OBSERVER.key, A8DB: FAR.key });
  const at = ({ lat, lon }) => [lat, lon];
  assert.deepEqual(at(row.savedPositions.nodes[SECOND.key]), at(SECOND), 'where it was at close, not where it moved');
  assert.deepEqual(at(row.observerDetails.find((observer) => observer.key === OBSERVER.key)), at(OBSERVER));
});

test('the sessions route describes every observer the page lists', async () => {
  const created = await createSession();
  hear(OBSERVER, { message: created.code, messageHash: 'AA00000000000007', timestamp: 1795413157, path: ['2F03', 'EA54'] });
  assert.equal((await listed(created.code)).savedPositions, null, 'nothing is saved while the check is open');
  closeChecks();
  place(app, { ...OBSERVER, name: 'Observer Renamed', lon: 9 });
  const page = await get(created.id);
  const row = await listed(created.code);
  assert.deepEqual(row.score.regionCoverage, page.regionCoverage);
  assert.deepEqual(row.observerDetails.map((observer) => observer.key), page.expectedObservers.map((observer) => observer.key));
  assert.ok(page.expectedObservers.some((observer) => !observer.seen), 'the page lists an observer that missed it');
  for (const observer of page.expectedObservers) {
    const details = row.observerDetails.find((entry) => entry.key === observer.key);
    assert.deepEqual([details.hashBytes, details.hashBytesConfirmed], [observer.hashBytes, observer.hashBytesConfirmed]);
    assert.equal(details.extraReachLabel, null);
  }
  const details = (node) => row.observerDetails.find((entry) => entry.key === node.key);
  assert.deepEqual([details(OBSERVER).name, details(OBSERVER).lon], ['Observer', 2], 'heard it: as saved at close');
  assert.deepEqual([details(FAR).name, details(FAR).lon], ['Far Observer', 3], 'missed it: as it is now');
});

test('an open check still follows live positions', async () => {
  const created = await createSession();
  hear(OBSERVER, { message: created.code, messageHash: 'AA00000000000002', timestamp: 1795413152, path: ['2F03', 'E945'] });
  const before = await get(created.id);
  moveEverything(app);
  assert.notEqual((await get(created.id)).longestPacketDistance, before.longestPacketDistance);
});

test('a hop with no match at close stays unmatched, and names follow renames', async () => {
  const created = await createSession();
  hear(OBSERVER, { message: created.code, messageHash: 'AA00000000000003', timestamp: 1795413153, path: ['A8DB', 'BEEF', 'E945'] });
  closeChecks();
  const closed = await get(created.id);
  place(app, { key: key('BEEF'), name: 'Late Repeater', lat: 3, lon: 0.5 });
  place(app, { ...SECOND, name: 'Second Renamed' });
  const [receipt] = (await get(created.id)).receipts;
  assert.equal(receipt.pathDistance, closed.receipts[0].pathDistance);
  const labels = receipt.pathHops.map((hop) => hop.label);
  assert.deepEqual(labels, ['Far Observer', 'BEEF', 'Second Renamed', 'Observer']);
  assert.equal(receipt.pathHops[1].resolved, false);
});

test('an ID shared by the receiving observer and another repeater is matched per receipt', async () => {
  // 2F03 is the first hop on one path and the receiving observer on the other.
  const twin = { key: key('2F03AA'), name: 'Twin Observer', lat: 1, lon: 5 };
  place(app, twin);
  const created = await createSession();
  hear(OBSERVER, { message: created.code, messageHash: 'AA00000000000004', timestamp: 1795413154, path: ['2F03', 'E945'] });
  hear(twin, { message: created.code, messageHash: 'AA00000000000004', timestamp: 1795413154, path: ['E945'] });
  const open = await get(created.id);
  closeChecks();
  assert.deepEqual(drawn(await get(created.id)), drawn(open));
});

test('Farthest Observers is fixed too when no path can be measured', async () => {
  const created = await createSession();
  hear(OBSERVER, { message: created.code, messageHash: 'AA00000000000005', timestamp: 1795413155, path: [] });
  hear(FAR, { message: created.code, messageHash: 'AA00000000000005', timestamp: 1795413155, path: [] });
  closeChecks();
  const closed = await get(created.id);
  assert.equal(closed.longestPacketDistanceSource, 'observer-span');
  place(app, { ...FAR, lon: 8 });
  assert.equal((await get(created.id)).longestPacketDistance, closed.longestPacketDistance);
});

test('saved positions survive a restart, and older results are saved at the first start', async () => {
  const created = await createSession();
  hear(OBSERVER, { message: created.code, messageHash: 'AA00000000000006', timestamp: 1795413156, path: ['A8DB', 'E945'] });
  const silent = await createSession();
  closeChecks();
  const closed = await get(created.id);
  moveEverything(app);
  app.flushScheduledWrites();

  const stored = JSON.parse(fs.readFileSync(resultsFile, 'utf8'));
  const saved = stored.sessions.find((session) => session.id === created.id);
  assert.ok(saved.savedPositions);
  assert.equal(stored.sessions.find((session) => session.id === silent.id).savedPositions, null, 'nothing to save when unheard');
  // The same result as 1.5.0 wrote it, already closed.
  const old = { ...saved, id: 'from-1-5-0', code: 'MHC-0150AA', status: 'expired' };
  delete old.savedPositions;
  // Closed while the app was down: still marked active on disk.
  const down = { ...old, id: 'closed-while-down', code: 'MHC-0150BB', status: 'active', expiresAt: realNow() - MINUTE };
  // Damaged data falls back to saving afresh, never to a crash.
  const damaged = { ...old, id: 'damaged', code: 'MHC-0150CC', savedPositions: 'x' };
  fs.writeFileSync(resultsFile, JSON.stringify({ ...stored, sessions: [...stored.sessions, old, down, damaged] }), 'utf8');

  const second = await load('restart');
  try {
    const base = await listen(second);
    assert.deepEqual(drawn(await get(created.id, base)), drawn(closed));
    for (const id of [old.id, down.id, damaged.id]) {
      const first = await get(id, base);
      place(second, { ...SECOND, lon: 1.2 + Math.random(), lat: 2 });
      assert.deepEqual(drawn(await get(id, base)), drawn(first), id);
    }
    second.flushScheduledWrites();
    const rewritten = JSON.parse(fs.readFileSync(resultsFile, 'utf8')).sessions;
    assert.ok(rewritten.find((session) => session.id === old.id).savedPositions);
  } finally {
    second.flushScheduledWrites();
    await close(second);
  }
});
