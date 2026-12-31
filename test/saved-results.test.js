// Share links older than the app's own copy (1.8.0): the result comes from the
// results service and the page is the same one.
import './support/isolate-env.js';
import test, { after, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { createSavedResults } from '../lib/saved-results.js';
import { buildGroupTextEnvelope } from './support/build-meshcore-fixture.js';

const REPO_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SECRET = 'E6D973AAC5101145AD3A3F3A0B3D52EB';
const TOKEN = 'sessions-test-token';
const STORE_TOKEN = 'store-test-token';
const MINUTE = 60 * 1000;
const DAY = 24 * 60 * MINUTE;
const ID = '7758a5e7-6622-4342-8e14-848eb799d378';
const key = (prefix) => prefix.padEnd(64, '0');
const json = (status, body) => new Response(JSON.stringify(body), { status });

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mesh-health-saved-results-'));
const store = { record: null, status: 200, requests: [] };
const storeServer = http.createServer((request, response) => {
  store.requests.push({ url: request.url, token: request.headers['x-results-token'] });
  response.writeHead(store.status, { 'content-type': 'application/json' });
  response.end(JSON.stringify(store.status === 200 ? store.record : { error: 'result_not_found' }));
});

let app;
let blank;
let baseUrl;
const listen = (server) => new Promise((resolve) => server.listen(0, '127.0.0.1', () =>
  resolve(`http://127.0.0.1:${server.address().port}`)));
const load = (tag) => import(`${pathToFileURL(path.join(REPO_DIR, 'server.js')).href}?saved-results-${tag}=${Date.now()}`);

const NODES = [
  { key: key('2F03'), name: 'First Hop', lat: 1, lon: 0 },
  { key: key('E945'), name: 'Second Hop', lat: 1, lon: 1 },
  { key: key('EA54'), name: 'Observer', lat: 1, lon: 2 },
  { key: key('A8DB'), name: 'Quiet Observer', lat: 1, lon: 3 },
];
const place = (node) => app.ingestMqttMessage(
  `meshcore/SFO/${node.key}/status`,
  Buffer.from(JSON.stringify({ name: node.name, location: { latitude: node.lat, longitude: node.lon } })),
);

// The rows the updater stores for a check, as the results service returns them.
function storedRecord(row) {
  const flag = (value) => (value ? 1 : 0);
  const { score } = row;
  return {
    session: {
      session_id: row.id, code: row.code, created_at: row.createdAt, expires_at: row.expiresAt,
      matched_at: row.matchedAt, status: row.status, use_count: row.useCount, max_uses: row.maxUses,
      sender: row.sender, message_body: row.messageBody, channel_name: row.channelName,
      channel_hash: row.channelHash, message_hash: row.messageHash, allowlist_enabled: flag(row.allowlistEnabled),
      expected_source: row.expectedObserverSource, heard_count: score.heard, expected_count: score.expected,
      score_percent: score.percent, score_measured: flag(score.measured), score_rated: flag(score.rated),
      unrated_reason: score.unratedReason, repeater_count: row.repeaterCount,
      region_coverage: score.regionCoverage && JSON.stringify(score.regionCoverage),
      feed_outcome: row.feedOutcome ? JSON.stringify(row.feedOutcome) : null,
    },
    observers: row.observerDetails.map((observer) => ({
      key: observer.key, name: observer.name, lat: observer.lat, lon: observer.lon,
      hash_bytes: observer.hashBytes, hash_bytes_confirmed: flag(observer.hashBytesConfirmed),
      extra_reach_label: observer.extraReachLabel,
      place: row.activeObserverPlaces?.[observer.key]?.place ?? null, scored: flag(row.expectedKeys.includes(observer.key)),
    })),
    receipts: row.receipts.map((receipt) => ({
      key: receipt.observerKey, observer_name: receipt.observerName, observer_hash: receipt.observerHash,
      first_heard_at: receipt.firstSeenAt, last_heard_at: receipt.lastSeenAt, heard_count: receipt.count,
      topic: receipt.topic, message_hash: receipt.messageHash, packet_type: receipt.packetType,
      channel_name: receipt.channelName, rssi: receipt.rssi, snr: receipt.snr, duration: receipt.duration,
      path: JSON.stringify(receipt.path), meshcore_scopes: JSON.stringify(receipt.meshcoreScopes),
      via_bridge: flag(receipt.viaBridge), bridge_hop_index: receipt.bridgeHopIndex,
    })),
    hops: Object.entries(row.savedPositions.hops).map(([hop, node]) => ({
      hop, key: node, ...row.savedPositions.nodes[node],
    })),
    scopes: Object.entries(score.scopes).map(([scope, value]) => ({
      scope, heard_count: value.observedCount, expected_count: value.expectedCount,
      score_percent: value.healthPercent, measured: flag(value.healthMeasured), rated: flag(value.healthRated),
      unrated_reason: value.healthUnratedReason, label: value.healthLabel,
      coverage: value.regionCoverage && JSON.stringify(value.regionCoverage),
    })),
  };
}

// A finished check, its page, and its stored rows.
async function finishedCheck(envelope = {}) {
  const created = await (await fetch(`${baseUrl}/api/sessions`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
  })).json();
  app.ingestMqttMessage(`meshcore/SFO/${NODES[2].key}/packets`, Buffer.from(JSON.stringify(buildGroupTextEnvelope({
    secretHex: SECRET, sender: 'Tester', message: created.code, messageHash: 'AA00000000000001', timestamp: 1795413151, path: ['2F03', 'E945'], ...envelope,
  }))));
  const realNow = Date.now;
  Date.now = () => realNow() + 16 * MINUTE;
  try {
    app.pruneState();
  } finally {
    Date.now = realNow;
  }
  const page = await (await fetch(`${baseUrl}/api/sessions/${created.id}`)).json();
  const listed = await (await fetch(`${baseUrl}/api/sessions?code=${created.code}`, { headers: { 'x-sessions-token': TOKEN } })).json();
  return { page, record: storedRecord(listed.sessions[0]) };
}

before(async () => {
  Object.assign(process.env, {
    MESH_HEALTH_DISABLE_RUNTIME: 'true',
    TURNSTILE_ENABLED: 'false',
    LOG_LEVEL: 'error',
    OBSERVERS_FILE: path.join(tempDir, 'observer.json'),
    OBSERVER_ACTIVITY_FILE: path.join(tempDir, 'observer-activity.json'),
    RESULTS_FILE: path.join(tempDir, 'session-results.json'),
    TEST_CHANNEL_NAME: 'health-check',
    TEST_CHANNEL_SECRET: SECRET,
    SESSIONS_TOKEN: TOKEN,
    RESULTS_STORE_URL: '',
    RESULTS_STORE_TOKEN: '',
  });
  fs.writeFileSync(process.env.OBSERVERS_FILE, '{}\n', 'utf8');
  blank = await load('blank');
  process.env.RESULTS_STORE_URL = await listen(storeServer);
  process.env.RESULTS_STORE_TOKEN = STORE_TOKEN;
  process.env.FEED_HEALTH_URL = 'http://127.0.0.1:1/health';
  app = await load('store');
  baseUrl = await listen(app.server);
});
beforeEach(() => {
  app.resetTestState();
  NODES.forEach(place);
  Object.assign(store, { record: null, status: 200, requests: [] });
});
after(async () => {
  app.flushScheduledWrites();
  await Promise.all([app.server, storeServer].map((server) => new Promise((resolve) => server.close(resolve))));
  fs.rmSync(tempDir, { recursive: true, force: true });
});

test('a result the app has dropped comes back as the same page', async () => {
  const { page, record } = await finishedCheck();
  assert.ok(page.longestPacketDistance > 100);
  assert.equal(page.resultExpiresAt, page.createdAt + 365 * DAY);
  assert.equal(store.requests.length, 0, 'the app answers for the checks it still holds');

  store.record = record;
  app.resetTestState();
  // Renamed and moved since: the saved names and positions stand.
  NODES.forEach((node) => place({ ...node, name: `${node.name} Renamed`, lat: 9 }));
  const response = await fetch(`${baseUrl}/api/sessions/${page.id}`);
  assert.equal(response.status, 200);
  const { savedObservers, ...result } = await response.json();
  assert.deepEqual(result, page);
  assert.equal(page.savedObservers, undefined);
  assert.deepEqual(
    savedObservers.map(({ key: id, name, lat, lon, hasLocation }) => ({ key: id, name, lat, lon, hasLocation })),
    [...NODES].filter((node) => page.expectedObservers.some((observer) => observer.key === node.key))
      .sort((left, right) => left.key.localeCompare(right.key)).map((node) => ({ ...node, hasLocation: true })),
  );
  assert.deepEqual(store.requests, [{ url: `/results/${page.id}`, token: STORE_TOKEN }]);
  await fetch(`${baseUrl}/api/sessions/${page.id}`);
  assert.equal(store.requests.length, 1, 'a finished result is asked for once');
});

// One observer on GoMesh; the other two only on SacMesh, which one of them heard through.
async function feedOutageCheck({ down = ['sacmesh'], heard = [2, 3], listed = [1, 2, 3] } = {}) {
  app.resetTestState();
  const feeds = ['', 'gomesh', 'gomesh', 'sacmesh'];
  const send = (index, kind, body) => app.ingestMqttMessage(`meshcore/SFO/${NODES[index].key}/${kind}`,
    Buffer.from(JSON.stringify({ ...body, _relay: { source: feeds[index] } })));
  const status = (index) => send(index, 'status', {
    name: NODES[index].name, location: { latitude: NODES[index].lat, longitude: NODES[index].lon },
  });
  listed.forEach(status);
  const created = await (await fetch(`${baseUrl}/api/sessions`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
  })).json();
  [1, 2, 3].filter((index) => !listed.includes(index)).forEach(status);
  heard.forEach((index) => send(index, 'packets', buildGroupTextEnvelope({
    secretHex: SECRET, sender: 'Tester', message: created.code, messageHash: 'AA00000000000002', timestamp: 1795413152,
  })));
  const source = (name) => ({
    connected: !down.includes(name), subscribed: true, lastMessageAgeS: 1, drops24h: 0,
    downForS: down.includes(name) ? 40 : null, lastClose: null,
  });
  app.applyFeedHealth({
    startedAt: '2026-12-25T12:30:46Z', local: { connected: true },
    sources: { gomesh: source('gomesh'), sacmesh: source('sacmesh') },
  }, Date.now() + 31 * 1000);
  const realNow = Date.now;
  Date.now = () => realNow() + 16 * MINUTE;
  try {
    app.pruneState();
  } finally {
    Date.now = realNow;
  }
  const page = await (await fetch(`${baseUrl}/api/sessions/${created.id}`)).json();
  const listing = await (await fetch(`${baseUrl}/api/sessions?code=${created.code}`, { headers: { 'x-sessions-token': TOKEN } })).json();
  const record = storedRecord(listing.sessions[0]);
  store.record = record;
  app.resetTestState();
  const { savedObservers, ...saved } = await (await fetch(`${baseUrl}/api/sessions/${created.id}`)).json();
  return { page, saved, record };
}

test('a check sent while one feed was down keeps its note and its unscored observers', async () => {
  const { page, saved } = await feedOutageCheck();
  assert.deepEqual(page.feedOutage.down, ['SacMesh']);
  assert.deepEqual(page.feedOutage.observers, [{ key: NODES[3].key, label: 'Quiet Observer', heard: true }]);
  assert.equal(page.receipts.filter((receipt) => receipt.feedDown).length, 1);
  assert.deepEqual(saved, page);

  const quiet = await feedOutageCheck({ heard: [2] });
  assert.deepEqual(quiet.page.feedOutage.observers.map((observer) => observer.heard), [false]);
  assert.deepEqual(quiet.saved, quiet.page);
});

test('a feed gone so long that its observers were off the list, and every feed down, are kept too', async () => {
  const absent = await feedOutageCheck({ heard: [2], listed: [1, 2] });
  assert.equal(absent.page.feedOutage.absent, true);
  assert.deepEqual(absent.saved, absent.page);

  const all = await feedOutageCheck({ down: ['gomesh', 'sacmesh'] });
  assert.equal(all.page.feedOutage.all, true);
  assert.equal(all.page.healthPercent, null);
  assert.equal(all.page.healthUnratedReason, 'feeds-down');
  assert.deepEqual(all.saved, all.page);
});

test('no outage, and a copy made before outages were kept, show no note', async () => {
  const { page, saved, record } = await feedOutageCheck({ down: [] });
  assert.deepEqual(JSON.parse(record.session.feed_outcome).down, []);
  assert.equal('feedOutage' in page, false);
  assert.deepEqual(saved, page);

  const before = await feedOutageCheck({ heard: [2] });
  // A new ID, since the app keeps the answers it has read.
  delete before.record.session.feed_outcome;
  before.record.session.session_id = ID.replace('7758', '775a');
  store.record = before.record;
  const older = await (await fetch(`${baseUrl}/api/sessions/${before.record.session.session_id}`)).json();
  assert.equal('feedOutage' in older, false);
  assert.equal(older.expectedCount, before.page.expectedCount);
});

test('readings the observer did not send stay missing', async () => {
  const readings = ({ rssi, snr, duration }) => ({ rssi, snr, duration });
  const missing = { rssi: null, snr: null, duration: null };
  const zeros = { rssi: 0, snr: 0, duration: 0 };
  const { page, record } = await finishedCheck(missing);
  assert.deepEqual(readings(page.receipts[0]), missing);
  assert.deepEqual(readings(record.receipts[0]), missing);

  // Kept across a restart, also from a file written before 1.8.0, which has 0.
  app.flushScheduledWrites();
  const file = JSON.parse(fs.readFileSync(process.env.RESULTS_FILE, 'utf8'));
  const kept = file.sessions.find((session) => session.id === page.id);
  assert.deepEqual(readings(kept.receipts[0]), missing);
  Object.assign(kept.receipts[0], zeros);
  fs.writeFileSync(process.env.RESULTS_FILE, JSON.stringify(file));
  const restarted = await load('restarted');
  const url = await listen(restarted.server);
  try {
    const again = await (await fetch(`${url}/api/sessions/${page.id}`)).json();
    assert.equal(store.requests.length, 0);
    assert.deepEqual(readings(again.receipts[0]), missing);
  } finally {
    await new Promise((resolve) => restarted.server.close(resolve));
  }

  // Copies made before 1.8.0 have 0 too.
  Object.assign(record.receipts[0], zeros);
  store.record = record;
  app.resetTestState();
  const saved = await (await fetch(`${baseUrl}/api/sessions/${page.id}`)).json();
  assert.deepEqual(readings(saved.receipts[0]), missing);
});

test('an SNR of 0 with an RSSI, and any other SNR without one, are real readings', async () => {
  const { page, record } = await finishedCheck({ rssi: -92, snr: 0 });
  assert.equal(page.receipts[0].snr, 0);
  assert.equal(record.receipts[0].snr, 0);
  Object.assign(record.receipts[0], { rssi: 0, snr: 11.5 });
  store.record = record;
  app.resetTestState();
  const saved = await (await fetch(`${baseUrl}/api/sessions/${page.id}`)).json();
  assert.equal(saved.receipts[0].rssi, null);
  assert.equal(saved.receipts[0].snr, 11.5);
});

test('past the year, and when the store has nothing, the link is gone', async () => {
  const { page, record } = await finishedCheck();
  store.record = { ...record, session: { ...record.session, created_at: page.createdAt - 365 * DAY } };
  app.resetTestState();
  assert.equal((await fetch(`${baseUrl}/api/sessions/${page.id}`)).status, 404);
  store.status = 404;
  assert.equal((await fetch(`${baseUrl}/api/sessions/${ID}`)).status, 404);
});

test('a service that fails is not reported as a missing result', async () => {
  store.status = 500;
  const id = ID.replace('7758', '7759');
  const response = await fetch(`${baseUrl}/api/sessions/${id}`);
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { error: 'result_unavailable' });
});

test('a code nobody heard keeps the 7 days, and blank settings keep them for all', async () => {
  const create = async (base) => (await fetch(`${base}/api/sessions`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
  })).json();
  const waiting = await create(baseUrl);
  assert.equal(waiting.resultExpiresAt, waiting.createdAt + 7 * DAY);
  const blankUrl = await listen(blank.server);
  try {
    const days = async (base) => (await (await fetch(`${base}/api/bootstrap`)).json()).results.retentionSeconds / 86400;
    assert.equal(await days(blankUrl), 7);
    assert.equal(await days(baseUrl), 365);
    assert.equal((await fetch(`${blankUrl}/api/sessions/${ID}`)).status, 404);
    assert.equal(store.requests.length, 0);
  } finally {
    await new Promise((resolve) => blank.server.close(resolve));
  }
});

test('the client asks once at a time, only for real IDs, and waits before retrying', async () => {
  let time = 0;
  const calls = [];
  let answer = () => json(500, {});
  const saved = createSavedResults({
    url: 'https://store.test/', token: 't', now: () => time, maxPerMinute: 5,
    fetchImpl: async (url, options) => {
      calls.push([url, options.redirect]);
      return answer();
    },
  });
  assert.deepEqual(await saved.get('../secrets'), { missing: true });
  assert.equal(calls.length, 0);

  assert.deepEqual(await Promise.all([saved.get(ID), saved.get(ID)]), [{ unavailable: true }, { unavailable: true }]);
  assert.deepEqual(calls, [[`https://store.test/results/${ID}`, 'manual']]);
  answer = () => json(200, { session: { session_id: ID } });
  await saved.get(ID);
  assert.equal(calls.length, 1, 'no new request within 30 s');
  time += 31 * 1000;
  assert.ok((await saved.get(ID)).record);

  // Somebody else's 404, such as a wrong address, says nothing about the result.
  answer = () => json(404, { error: 'nope' });
  assert.deepEqual(await saved.get(ID.replace('7758', '0001')), { unavailable: true });
  answer = () => json(404, { error: 'result_not_found' });
  for (let index = 2; index < 9; index += 1) {
    await saved.get(ID.replace('7758', `000${index}`));
  }
  assert.equal(calls.length, 5, 'no more than the limit in a minute');
});

test('the client gives up on a slow service', async () => {
  const saved = createSavedResults({
    url: 'https://store.test', token: 't', timeoutMs: 20,
    fetchImpl: (url, { signal }) => new Promise((resolve, reject) => {
      const keepAlive = setTimeout(resolve, 5000);
      signal.addEventListener('abort', () => {
        clearTimeout(keepAlive);
        reject(signal.reason);
      });
    }),
  });
  assert.deepEqual(await saved.get(ID), { unavailable: true });
});
