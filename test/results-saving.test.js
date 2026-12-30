// The running server saves results in the background (1.7.0). Each background
// save has to leave exactly the file a full write gives.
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
const MINUTE = 60 * 1000;
const key = (prefix) => prefix.padEnd(64, '0');
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mesh-health-results-saving-'));
const resultsFile = path.join(tempDir, 'data', 'session-results.json');
fs.writeFileSync(path.join(tempDir, 'observer.json'), '{}\n', 'utf8');
Object.assign(process.env, {
  MESH_HEALTH_DISABLE_RUNTIME: 'true',
  TURNSTILE_ENABLED: 'false',
  LOG_LEVEL: 'error',
  OBSERVERS_FILE: path.join(tempDir, 'observer.json'),
  OBSERVER_ACTIVITY_FILE: path.join(tempDir, 'observer-activity.json'),
  RESULTS_FILE: resultsFile,
  OBSERVER_TARGET_MODE: 'active',
  TEST_CHANNEL_NAME: 'health-check',
  TEST_CHANNEL_SECRET: SECRET,
});

const realNow = Date.now;
let app;
let baseUrl;
const pause = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
const load = (tag) => import(`${pathToFileURL(path.join(REPO_DIR, 'server.js')).href}?results-saving-${tag}=${realNow()}`);
const hear = (prefix, fields) => app.ingestMqttMessage(
  `meshcore/SFO/${key(prefix)}/packets`,
  Buffer.from(JSON.stringify(buildGroupTextEnvelope({
    secretHex: SECRET, sender: 'Tester 🏡', timestamp: 1795413151, path: ['2F03'], ...fields,
  }))),
);
const online = (prefix) => app.ingestMqttMessage(
  `meshcore/SFO/${key(prefix)}/status`,
  Buffer.from(JSON.stringify({ name: `Observer ${prefix}`, location: { latitude: 38, longitude: -122 } })),
);
async function createSession() {
  const response = await fetch(`${baseUrl}/api/sessions`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
  });
  assert.equal(response.status, 201);
  return response.json();
}
const stored = () => JSON.parse(fs.readFileSync(resultsFile, 'utf8')).sessions;
// Waits for the background save, without the full write a flush would do.
async function saved(check) {
  for (let tries = 0; tries < 200; tries += 1) {
    if (check(stored())) {
      return fs.readFileSync(resultsFile, 'utf8');
    }
    await pause(25);
  }
  throw new Error('no background save');
}
function closeChecks() {
  Date.now = () => realNow() + 16 * MINUTE;
  try {
    app.pruneState();
  } finally {
    Date.now = realNow;
  }
}

before(async () => {
  app = await load('main');
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${app.server.address().port}`;
});
beforeEach(() => app.resetTestState());
after(async () => {
  Date.now = realNow;
  app.flushScheduledWrites();
  await new Promise((resolve) => app.server.close(resolve));
  fs.rmSync(tempDir, { recursive: true, force: true });
});

test('background saves match a full write, and a restart reads them back', async () => {
  ['AA01', 'AA02', 'AA03'].forEach(online);
  const [first, second] = [await createSession(), await createSession()];
  hear('AA01', { message: first.code, messageHash: 'AA00000000000001' });
  await saved((list) => list.length === 2 && list[0].receipts.length === 1);
  closeChecks();
  await saved((list) => list.every((item) => item.status === 'expired'));

  // The two finished ones are now copied; only the third is built.
  const third = await createSession();
  hear('AA02', { message: third.code, messageHash: 'AA00000000000002' });
  hear('AA03', { message: third.code, messageHash: 'AA00000000000002' });
  const background = await saved((list) => list.length === 3 && list[2].receipts.length === 2);
  assert.deepEqual(stored().map((item) => item.code), [first.code, second.code, third.code]);

  await createSession();
  const latest = await saved((list) => list.length === 4);
  app.flushScheduledWrites();
  app.resetTestState();
  fs.writeFileSync(resultsFile, latest);
  const restarted = await load('restarted');
  await new Promise((resolve) => restarted.server.listen(0, '127.0.0.1', resolve));
  try {
    const response = await fetch(`http://127.0.0.1:${restarted.server.address().port}/api/sessions/${first.id}`);
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.code, first.code);
    assert.equal(body.observedCount, 1);
    // Written as before, so an older version can read it too.
    assert.equal(latest, `${JSON.stringify(JSON.parse(latest), null, 2)}\n`);
    assert.equal(background, `${JSON.stringify(JSON.parse(background), null, 2)}\n`);
  } finally {
    restarted.flushScheduledWrites();
    await new Promise((resolve) => restarted.server.close(resolve));
  }
});

test('a list filled in after a check closed still reaches the file', async () => {
  const created = await createSession();
  hear('AA01', { message: created.code, messageHash: 'AA00000000000003' });
  await saved((list) => list[0]?.receipts.length === 1);
  assert.equal(stored()[0].liveListEmptyAtCreation, true);
  // Close it before the two-minute wait after the gap is over.
  const settleAt = stored()[0].liveListSettleAt;
  assert.ok(settleAt > realNow());
  const realExpiry = stored()[0].expiresAt;
  Date.now = () => realExpiry + 1;
  app.pruneState();
  Date.now = realNow;
  await saved((list) => list[0].status === 'expired');
  assert.deepEqual(stored()[0].activeObserverKeys, []);
  online('AA01');
  assert.equal(app.rebuildPendingLiveLists(settleAt + 1), true);
  await saved((list) => list[0].activeObserverKeys.length > 0);
});

test('a save that fails is logged, not fatal, and the checks stay available', async () => {
  const dataDir = path.dirname(resultsFile);
  await createSession();
  await saved((list) => list.length === 1);
  fs.rmSync(dataDir, { recursive: true });
  fs.writeFileSync(dataDir, 'a file where the folder should be');
  try {
    const created = await createSession();
    await pause(500);
    assert.equal((await fetch(`${baseUrl}/api/sessions/${created.id}`)).status, 200);
  } finally {
    fs.rmSync(dataDir);
    fs.mkdirSync(dataDir);
  }
  app.flushScheduledWrites();
  assert.equal(stored().length, 2);
});

test('the observer activity file is saved in the background too', async () => {
  const file = process.env.OBSERVER_ACTIVITY_FILE;
  hear('AB01', { message: 'hello', messageHash: 'AA00000000000009' });
  const observers = () => (fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')).observers : {});
  for (let tries = 0; tries < 200 && !observers()[key('AB01')]; tries += 1) {
    await pause(25);
  }
  assert.ok(observers()[key('AB01')].lastPacketAt > 0);
});
