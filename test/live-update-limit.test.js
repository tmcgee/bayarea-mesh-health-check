// Live updates to open pages are limited to one a second. A busy check is heard
// as well over a hundred packet copies in a few seconds; each used to push a full
// snapshot to every open page, and each page then asked for its checks again.
import './support/isolate-env.js';
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { WebSocket } from 'ws';

import { buildGroupTextEnvelope } from './support/build-meshcore-fixture.js';

const REPO_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SECRET = 'E6D973AAC5101145AD3A3F3A0B3D52EB';
const KEYS = Array.from({ length: 40 }, (_, index) => (index + 16).toString(16).toUpperCase().padStart(2, '0').repeat(32));

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mesh-health-live-update-'));
process.env.MESH_HEALTH_DISABLE_RUNTIME = 'true';
process.env.TURNSTILE_ENABLED = 'false';
process.env.LOG_LEVEL = 'error';
process.env.OBSERVERS_FILE = path.join(tempDir, 'observer.json');
process.env.OBSERVER_ACTIVITY_FILE = path.join(tempDir, 'observer-activity.json');
process.env.RESULTS_FILE = path.join(tempDir, 'session-results.json');
process.env.TEST_CHANNEL_NAME = 'health-check';
process.env.TEST_CHANNEL_SECRET = SECRET;
process.env.KNOWN_OBSERVERS = '';
process.env.OBSERVER_TARGET_MODE = 'active';
process.env.REGIONS_FILE = '';
process.env.UPLINK_CODES_FILE = '';
process.env.REGION_FALLBACK = '';
process.env.REQUIRE_REGION_MATCH = 'false';
fs.writeFileSync(process.env.OBSERVERS_FILE, '{}\n', 'utf8');

const { ingestMqttMessage, resetTestState, server, flushScheduledWrites } = await import(
  `${pathToFileURL(path.join(REPO_DIR, 'server.js')).href}?live-update=${Date.now()}`
);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let baseUrl = '';

function status(key, name) {
  ingestMqttMessage(`meshcore/SFO/${key}/status`, Buffer.from(JSON.stringify({ name })));
}

function hear(key, message) {
  ingestMqttMessage(`meshcore/SFO/${key}/packets`, Buffer.from(JSON.stringify(buildGroupTextEnvelope({
    secretHex: SECRET, sender: 'KO6JOT', message, messageHash: 'A1A1000000000001', timestamp: 1795500000,
  }))));
}

// An open page. Its first frame is the snapshot every new connection gets.
async function openPage(context) {
  const socket = new WebSocket(baseUrl.replace('http', 'ws'));
  const frames = [];
  const first = new Promise((resolve, reject) => {
    socket.once('error', reject);
    socket.on('message', (data) => {
      frames.push({ at: Date.now(), data: JSON.parse(data).data });
      resolve();
    });
  });
  await first;
  frames.length = 0;
  // Also after a failed check, or the open connection keeps the run from ending.
  context.after(() => new Promise((resolve) => { socket.once('close', resolve); socket.close(); }));
  return { frames };
}

const names = (frame) => frame.data.observerDirectory.map((observer) => observer.name);

before(async () => {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  flushScheduledWrites();
  await new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
  fs.rmSync(tempDir, { recursive: true, force: true });
});

test('a burst of receipts reaches an open page as two updates, and every receipt is kept', async (context) => {
  resetTestState();
  KEYS.forEach((key, index) => status(key, `Observer ${index}`));
  const session = await (await fetch(`${baseUrl}/api/sessions`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
  })).json();
  await sleep(2200); // past the update held back by the changes above
  const page = await openPage(context);

  KEYS.forEach((key) => hear(key, session.code));
  await sleep(1500);

  assert.equal(page.frames.length, 2, 'one at once, one for everything after it');
  const result = await (await fetch(`${baseUrl}/api/sessions/${session.id}`)).json();
  assert.equal(result.observedCount, KEYS.length);
});

test('the first change is sent at once and the last one is never lost', async (context) => {
  resetTestState();
  const page = await openPage(context);
  const start = Date.now();
  status(KEYS[0], 'First');
  status(KEYS[1], 'Second');
  status(KEYS[2], 'Last');
  await sleep(1500);

  assert.equal(page.frames.length, 2);
  assert.ok(page.frames[0].at - start < 500, 'no wait when nothing was sent in the last second');
  assert.deepEqual(names(page.frames[0]), ['First']);
  assert.deepEqual(names(page.frames[1]).sort(), ['First', 'Last', 'Second']);
});

test('steady changes reach an open page about once a second', async (context) => {
  resetTestState();
  const page = await openPage(context);
  for (let index = 0; index < 30; index += 1) {
    status(KEYS[index], `Steady ${index}`);
    await sleep(100);
  }
  await sleep(1200);

  assert.ok(page.frames.length >= 3 && page.frames.length <= 5, `${page.frames.length} updates in about 3 s`);
  for (let index = 1; index < page.frames.length; index += 1) {
    assert.ok(page.frames[index].at - page.frames[index - 1].at >= 900, 'at least a second apart');
  }
  assert.equal(names(page.frames.at(-1)).length, 30);
});

test('a clock set back does not hold updates up', async (context) => {
  resetTestState();
  const page = await openPage(context);
  status(KEYS[0], 'First');
  const real = Date.now;
  context.mock.method(Date, 'now', () => real() - 3600000);
  status(KEYS[1], 'Second');
  await sleep(300);
  assert.equal(page.frames.length, 2);
});
