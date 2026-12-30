// One feed down on a merged relay (1.6.0): who is left out of the score, when it
// is settled, and that nothing changes without FEED_HEALTH_URL.
import './support/isolate-env.js';
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { buildGroupTextEnvelope } from './support/build-meshcore-fixture.js';

const REPO_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SECRET = 'E6D973AAC5101145AD3A3F3A0B3D52EB';
// 1-4 come through GoMesh, 5-7 through SacMesh only, 8 through both.
const KEYS = Array.from({ length: 8 }, (_, index) => `${index + 1}F`.padEnd(64, String(index + 1)));
const FEEDS = ['gomesh', 'gomesh', 'gomesh', 'gomesh', 'sacmesh', 'sacmesh', 'sacmesh', 'gomesh'];

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mesh-health-feeds-'));
const files = {
  observers: path.join(tempDir, 'observer.json'),
  activity: path.join(tempDir, 'observer-activity.json'),
  results: path.join(tempDir, 'session-results.json'),
};
fs.writeFileSync(files.observers, '{}\n', 'utf8');
fs.writeFileSync(files.activity, '{"version":1,"observers":{}}\n', 'utf8');
fs.writeFileSync(files.results, '{"version":1,"sessions":[]}\n', 'utf8');

Object.assign(process.env, {
  MESH_HEALTH_DISABLE_RUNTIME: 'true',
  TURNSTILE_ENABLED: 'false',
  LOG_LEVEL: 'error',
  OBSERVERS_FILE: files.observers,
  OBSERVER_ACTIVITY_FILE: files.activity,
  RESULTS_FILE: files.results,
  TEST_CHANNEL_NAME: 'health-check',
  TEST_CHANNEL_SECRET: SECRET,
  KNOWN_OBSERVERS: '',
  OBSERVER_TARGET_MODE: 'active',
  OBSERVER_ACTIVE_WINDOW_SECONDS: '900',
  OBSERVER_RETENTION_SECONDS: '604800',
  OBSERVER_LIVE_LIST_SETTLE_SECONDS: '120',
  SESSION_RATE_MAX: '1000',
  REGIONS_FILE: '',
  UPLINK_CODES_FILE: '',
  REGION_FALLBACK: '',
  REQUIRE_REGION_MATCH: 'false',
  FEED_HEALTH_URL: 'http://127.0.0.1:1/health',
});

const load = (tag) => import(`${pathToFileURL(path.join(REPO_DIR, 'server.js')).href}?feeds-${tag}=${Date.now()}`);
let app = await load('first');
let baseUrl = '';
const HASH = 'C3C3000000000001';

const listen = async (module) => {
  await new Promise((resolve) => module.server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${module.server.address().port}`;
};
const stop = async (module) => {
  module.flushScheduledWrites();
  await new Promise((resolve) => module.server.close(resolve));
};

before(() => listen(app));
after(async () => {
  await stop(app);
  fs.rmSync(tempDir, { recursive: true, force: true });
});

const tag = (source) => (source ? { _relay: { source } } : {});

function status(index, source = FEEDS[index], packet = undefined, extra = {}) {
  app.ingestMqttMessage(
    `meshcore/SFO/${KEYS[index]}/status`,
    Buffer.from(JSON.stringify({ name: `Observer ${index + 1}`, ...extra, ...tag(source) })),
    packet,
  );
}

function hear(index, code, { source = FEEDS[index], hash = HASH, packet = undefined } = {}) {
  const envelope = buildGroupTextEnvelope({
    secretHex: SECRET, sender: 'KO6JOT', message: code, messageHash: hash, timestamp: 1795500000,
  });
  app.ingestMqttMessage(
    `meshcore/SFO/${KEYS[index]}/packets`,
    Buffer.from(JSON.stringify({ ...envelope, ...tag(source) })),
    packet,
  );
}

function source(overrides = {}) {
  return { connected: true, subscribed: true, lastMessageAgeS: 1, drops24h: 0, downForS: null, lastClose: null, ...overrides };
}

function health(sacmesh = {}, gomesh = {}, rest = {}) {
  return {
    startedAt: '2026-12-25T12:30:46Z', local: { connected: true },
    sources: { gomesh: source(gomesh), sacmesh: source(sacmesh) }, ...rest,
  };
}
const DOWN = { connected: false, downForS: 2 };

async function request(url, options) {
  const response = await fetch(`${baseUrl}${url}`, options);
  assert.ok(response.ok, `${url} ${response.status}`);
  return response.json();
}
const create = (body = {}) => request('/api/sessions', {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
});
const get = (id) => request(`/api/sessions/${id}`);

function begin() {
  app.resetTestState();
  KEYS.forEach((key, index) => status(index));
  status(7, 'sacmesh');
}

test('one feed down: its own observers are left out, heard or not', async () => {
  begin();
  app.applyFeedHealth(health(DOWN));
  const { id, code } = await create();
  [0, 1, 4].forEach((index) => hear(index, code));
  const now = Date.now();
  app.applyFeedHealth(health({ connected: false, downForS: 3 }), now + 5000);
  const early = await get(id);
  assert.equal(early.expectedCount, 5, 'the four GoMesh observers and the one on both feeds');
  assert.equal(early.observedCount, 2);
  assert.equal(early.healthPercent, 40);
  assert.equal(early.healthRated, true);
  assert.deepEqual(early.feedOutage.down, ['SacMesh']);
  assert.equal(early.feedOutage.all, false);
  assert.deepEqual(early.feedOutage.observers.map(({ key, heard }) => [KEYS.indexOf(key) + 1, heard]).sort(),
    [[5, true], [6, false], [7, false]]);
  assert.equal(early.receipts.length, 3, 'a left-out observer that heard stays in the receipts');
  assert.deepEqual(early.receipts.filter((receipt) => receipt.feedDown).map((receipt) => receipt.observerKey), [KEYS[4]]);
  assert.ok(!early.expectedObservers.some((observer) => KEYS.slice(4, 7).includes(observer.key)));

  // The feed returning later does not change the check.
  app.applyFeedHealth(health(), now + 35000);
  app.applyFeedHealth(health(), now + 60000);
  assert.deepEqual(await get(id).then(({ expectedCount, observedCount }) => [expectedCount, observedCount]), [5, 2]);
});

test('a 5-second drop near the message counts, and one a minute later does not', async () => {
  begin();
  app.applyFeedHealth(health());
  const { id, code } = await create();
  hear(0, code);
  const now = Date.now();
  app.applyFeedHealth(health({ drops24h: 1, lastClose: { at: new Date(now + 20000).toISOString(), reason: 'connection closed' } }), now + 25000);
  app.applyFeedHealth(health({ drops24h: 1, lastClose: { at: new Date(now + 20000).toISOString(), reason: 'connection closed' } }), now + 31000);
  assert.equal((await get(id)).expectedCount, 5);

  begin();
  app.applyFeedHealth(health());
  const later = await create();
  hear(0, later.code);
  const then = Date.now();
  app.applyFeedHealth(health(), then + 31000);
  app.applyFeedHealth(health(DOWN), then + 90000);
  const session = await get(later.id);
  assert.equal(session.expectedCount, 8);
  assert.equal('feedOutage' in session, false);
});

test('a silent feed corrects the check once, and only once', async () => {
  begin();
  const start = Date.now();
  app.applyFeedHealth(health({ lastMessageAgeS: 1 }), start);
  const { id, code } = await create();
  hear(0, code);
  const now = Date.now();
  app.applyFeedHealth(health({ lastMessageAgeS: 32 }), now + 31000);
  assert.equal((await get(id)).expectedCount, 8, 'nobody knows yet');
  const stalled = { drops24h: 1, lastClose: { at: new Date(now + 121000).toISOString(), reason: 'stalled: no messages for 120 s' } };
  app.applyFeedHealth(health({ ...stalled, lastMessageAgeS: 121, connected: false, downForS: 1 }), now + 122000);
  assert.equal((await get(id)).expectedCount, 5);
  // GoMesh turning out silent too would make it unrated, but it has been corrected already.
  app.applyFeedHealth(health(stalled, {
    lastMessageAgeS: 0, drops24h: 1, lastClose: { at: new Date(now + 1000).toISOString(), reason: 'stalled: no messages' },
  }), now + 130000);
  const session = await get(id);
  assert.equal(session.expectedCount, 5);
  assert.equal(session.healthRated, true);
});

test('every feed down: no percentage, only who heard it', async () => {
  begin();
  const { id, code } = await create();
  hear(0, code);
  hear(4, code);
  app.applyFeedHealth(health(DOWN, DOWN), Date.now() + 1000);
  const session = await get(id);
  assert.equal(session.healthRated, false);
  assert.equal(session.healthUnratedReason, 'feeds-down');
  assert.equal(session.healthPercent, null);
  assert.equal(session.observedCount, 2);
  assert.equal(session.regionCoverage, null);
  assert.equal(session.feedOutage.all, true);
});

test("the app losing its own link is every feed down, even with health unreadable", async () => {
  begin();
  const { id, code } = await create();
  hear(0, code);
  const now = Date.now();
  app.feedHealth.link(false, now + 3000);
  app.applyFeedHealth(null, now + 5000);
  assert.equal((await get(id)).healthUnratedReason, 'feeds-down');
});

test('unreadable health scores as before and says unknown', async () => {
  begin();
  app.applyFeedHealth(null);
  const { id, code } = await create();
  hear(0, code);
  app.applyFeedHealth(null, Date.now() + 31000);
  const session = await get(id);
  assert.equal(session.expectedCount, 8);
  assert.equal('feedOutage' in session, false);
  assert.equal((await request('/api/bootstrap')).mqtt.feedStatus.state, 'unknown');
});

test('bootstrap names the feeds and says which are up', async () => {
  begin();
  app.applyFeedHealth(health(DOWN));
  const { mqtt } = await request('/api/bootstrap');
  assert.deepEqual(mqtt.feedStatus, {
    state: 'partial',
    feeds: [{ name: 'gomesh', label: 'GoMesh', up: true }, { name: 'sacmesh', label: 'SacMesh', up: false }],
  });
});

test('hand-picked observers are scored as picked', async () => {
  begin();
  app.applyFeedHealth(health(DOWN));
  const { id, code } = await create({ expectedObserverKeys: [KEYS[0], KEYS[4], KEYS[5]] });
  hear(0, code);
  app.applyFeedHealth(health(DOWN), Date.now() + 31000);
  const session = await get(id);
  assert.equal(session.expectedCount, 3);
  assert.equal(session.observedCount, 1);
  assert.equal('feedOutage' in session, false);
});

test('an observer with no tag, and one tagged by another feed in the last day, stay in', async () => {
  app.resetTestState();
  KEYS.slice(0, 4).forEach((key, index) => status(index, ''));
  status(4, 'sacmesh');
  app.applyFeedHealth(health(DOWN));
  const { id, code } = await create();
  hear(0, code, { source: '' });
  app.applyFeedHealth(health(DOWN), Date.now() + 31000);
  const session = await get(id);
  assert.equal(session.expectedCount, 4);
  assert.equal(session.feedOutage.observers.length, 1);
});

test('a late report from an unlisted observer of the lost feed is left out too', async () => {
  app.resetTestState();
  [0, 1, 2, 3].forEach((index) => status(index));
  const { id, code } = await create();
  hear(0, code);
  app.applyFeedHealth(health(DOWN), Date.now() + 31000);
  hear(4, code);
  const session = await get(id);
  assert.equal(session.receipts.length, 2);
  assert.equal(session.expectedCount, 4);
  assert.equal(session.observedCount, 1);
  assert.deepEqual(session.feedOutage.observers.map((observer) => observer.heard), [true]);
});

test('a feed gone so long that its observers are off the live list is still named', async () => {
  begin();
  // The live list as it stands once the feed has been gone for over 15 minutes.
  app.resetTestState();
  [0, 1, 2, 3].forEach((index) => status(index));
  app.applyFeedHealth(health({ connected: false, downForS: 1200 }));
  const { id, code } = await create();
  hear(0, code);
  status(4, 'sacmesh');
  app.applyFeedHealth(health({ connected: false, downForS: 1200 }), Date.now() + 31000);
  const session = await get(id);
  assert.equal(session.expectedCount, 4);
  assert.equal(session.feedOutage.observers.length, 0);
  assert.equal(session.feedOutage.absent, true);
});

test('a stored status describes an observer without making it live', async () => {
  app.resetTestState();
  [0, 1, 2].forEach((index) => status(index));
  status(4, 'sacmesh', { retain: true });
  hear(5, 'MHC-000000', { packet: { retain: true } });
  const boot = await request('/api/bootstrap');
  assert.deepEqual(boot.activeObservers.map((observer) => observer.key).sort(), KEYS.slice(0, 3));
  assert.ok(!boot.observerDirectory.some((observer) => observer.key === KEYS[4]), 'never heard live, so not listed');
  status(0, 'gomesh', { retain: true }, { name: 'Stored Name' });
  const renamed = (await request('/api/bootstrap')).observerDirectory.find((observer) => observer.key === KEYS[0]);
  assert.equal(renamed.label, 'Stored Name');
  const { expectedCount } = await create();
  assert.equal(expectedCount, 3);
});

test('a packet with no message ID gets the 16-character one, the same over every path', async () => {
  begin();
  const { id, code } = await create();
  const packet = (hops) => buildGroupTextEnvelope({
    secretHex: SECRET, sender: 'KO6JOT', message: code, timestamp: 1795500000, path: hops,
  });
  const { raw } = packet([]);
  // Header and an empty path are the first two bytes; 5 is the channel message type.
  const expected = createHash('sha256').update(Buffer.from([5])).update(Buffer.from(raw, 'hex').subarray(2))
    .digest('hex').slice(0, 16).toUpperCase();
  const send = (index, envelope) => app.ingestMqttMessage(
    `meshcore/SFO/${KEYS[index]}/packets`, Buffer.from(JSON.stringify({ ...envelope, ...tag(FEEDS[index]) })),
  );
  send(4, { raw });
  send(5, { raw: packet(['AB', 'CD']).raw });
  send(0, { raw, hash: expected.toLowerCase() });
  // The whole SHA-256, as some observers send it.
  const full = createHash('sha256').update(Buffer.from([5])).update(Buffer.from(raw, 'hex').subarray(2)).digest('hex');
  send(1, { raw, hash: full });
  const session = await get(id);
  assert.equal(session.messageHash, expected);
  assert.deepEqual(session.receipts.map((receipt) => receipt.messageHash), [expected, expected, expected, expected]);
  assert.deepEqual([session.useCount, session.observedCount], [1, 4]);
});

test('a 64-character ID is cut to 16 when it is first, and in results saved before', async () => {
  begin();
  const { id, code } = await create();
  const full = 'a4dcb82386fa0ca5'.padEnd(64, 'b7');
  hear(0, code, { hash: full });
  hear(1, code, { hash: full.slice(0, 16) });
  const session = await get(id);
  assert.equal(session.messageHash, 'A4DCB82386FA0CA5');
  assert.deepEqual([session.useCount, session.observedCount], [1, 2]);
  await stop(app);
  const saved = fs.readFileSync(files.results, 'utf8');
  assert.ok(saved.includes('A4DCB82386FA0CA5'));
  fs.writeFileSync(files.results, saved.replaceAll('A4DCB82386FA0CA5', full.toUpperCase()), 'utf8');
  app = await load('long-id');
  await listen(app);
  const restored = await get(id);
  assert.equal(restored.messageHash, 'A4DCB82386FA0CA5');
  assert.deepEqual(restored.receipts.map((receipt) => receipt.messageHash), ['A4DCB82386FA0CA5', 'A4DCB82386FA0CA5']);
  assert.deepEqual([restored.useCount, restored.observedCount], [1, 2]);
});

test('the outcome and the feed memory survive a restart', async () => {
  begin();
  const { id, code } = await create();
  [0, 1, 4].forEach((index) => hear(index, code));
  app.applyFeedHealth(health(DOWN), Date.now() + 2000);
  const before = await get(id);
  assert.equal(before.expectedCount, 5);
  await stop(app);
  process.env.FEED_LABELS = 'sacmesh=Sacramento';
  app = await load('restart');
  await listen(app);
  const after = await get(id);
  // Test mode does not write the names file, so labels are left out of this.
  const outcome = ({ expectedCount, observedCount, feedOutage }) => [
    expectedCount, observedCount, feedOutage.down, feedOutage.observers.map(({ key, heard }) => [key, heard]),
  ];
  assert.deepEqual(before.feedOutage.down, ['SacMesh']);
  // FEED_LABELS applies to results saved before it was set.
  assert.deepEqual(after.feedOutage.down, ['Sacramento']);
  assert.deepEqual(outcome(after), outcome({ ...before, feedOutage: { ...before.feedOutage, down: ['Sacramento'] } }));
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(files.activity, 'utf8')).observers[KEYS[7]].feeds).sort(),
    ['gomesh', 'sacmesh']);
});

test('with FEED_HEALTH_URL blank nothing is tracked, stored or left out', async () => {
  await stop(app);
  fs.writeFileSync(files.activity, '{"version":1,"observers":{}}\n', 'utf8');
  fs.writeFileSync(files.results, '{"version":1,"sessions":[]}\n', 'utf8');
  process.env.FEED_HEALTH_URL = '';
  process.env.FEED_LABELS = '';
  app = await load('blank');
  await listen(app);
  KEYS.forEach((key, index) => status(index));
  app.applyFeedHealth(health(DOWN));
  const { id, code } = await create();
  [0, 1, 4].forEach((index) => hear(index, code));
  app.applyFeedHealth(health(DOWN), Date.now() + 31000);
  const session = await get(id);
  assert.deepEqual([session.expectedCount, session.observedCount], [8, 3]);
  assert.equal('feedOutage' in session, false);
  assert.ok(!session.receipts.some((receipt) => 'feedDown' in receipt));
  assert.equal((await request('/api/bootstrap')).mqtt.feedStatus, null);
  app.flushScheduledWrites();
  assert.ok(!fs.readFileSync(files.results, 'utf8').includes('feedOutcome'));
  assert.ok(!fs.readFileSync(files.activity, 'utf8').includes('"feeds"'));
});
