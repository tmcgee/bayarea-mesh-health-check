import './support/isolate-env.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TOKEN = 'sessions-test-token';
const MINUTE = 60 * 1000;
const DAY = 24 * 60 * MINUTE;
const OBSERVERS = ['A', 'B', 'C', 'D'].map((letter) => letter.repeat(64));

function record(id, code, createdAt, heardBy) {
  return {
    id,
    code,
    createdAt,
    expiresAt: createdAt + 15 * MINUTE,
    status: heardBy.length ? 'active' : 'waiting',
    useCount: heardBy.length ? 1 : 0,
    maxUses: 3,
    messageHash: heardBy.length ? 'FEED0001' : '',
    matchedAt: heardBy.length ? createdAt + MINUTE : 0,
    messageBody: heardBy.length ? code : '',
    sender: heardBy.length ? 'Test Sender' : '',
    activeObserverKeys: OBSERVERS,
    expectedObserverKeys: OBSERVERS,
    receipts: heardBy.map((observerKey) => ({
      observerKey, firstSeenAt: createdAt + MINUTE, lastSeenAt: createdAt + MINUTE, count: 1, rssi: -90, snr: 5, path: ['AA'],
    })),
  };
}

async function withApp(run, { sessionsToken = TOKEN, adminToken = '' } = {}) {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mesh-health-sessions-test-'));
  const now = Date.now();
  const results = path.join(tempDir, 'session-results.json');
  fs.writeFileSync(results, JSON.stringify({
    version: 1,
    sessions: [
      record('id-expired', 'MHC-000000', now - 8 * DAY, OBSERVERS),
      record('id-old', 'MHC-AAAAAA', now - 2 * DAY, OBSERVERS.slice(0, 2)),
      // Same creation time: paging must not skip or repeat either.
      record('id-tie-1', 'MHC-BBBBBB', now - 30 * MINUTE, OBSERVERS.slice(0, 3)),
      record('id-tie-2', 'MHC-CCCCCC', now - 30 * MINUTE, OBSERVERS),
      record('id-unheard', 'MHC-DDDDDD', now - 10 * MINUTE, []),
    ],
  }), 'utf8');
  fs.writeFileSync(path.join(tempDir, 'observer.json'), '{}\n', 'utf8');
  const env = {
    MESH_HEALTH_DISABLE_RUNTIME: 'true',
    TURNSTILE_ENABLED: 'false',
    LOG_LEVEL: 'error',
    OBSERVERS_FILE: path.join(tempDir, 'observer.json'),
    OBSERVER_ACTIVITY_FILE: path.join(tempDir, 'observer-activity.json'),
    RESULTS_FILE: results,
    SESSIONS_TOKEN: sessionsToken,
    ADMIN_TOKEN: adminToken,
  };
  const previous = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  Object.assign(process.env, env);
  const serverModule = await import(
    `${pathToFileURL(path.join(REPO_DIR, 'server.js')).href}?sessions-test=${Date.now()}-${Math.random()}`
  );
  try {
    await new Promise((resolve) => serverModule.server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${serverModule.server.address().port}`;
    const get = (route, headers = { 'x-sessions-token': TOKEN }) => fetch(`${baseUrl}${route}`, { headers });
    await run({ get, now, baseUrl, results });
  } finally {
    await new Promise((resolve) => serverModule.server.close(resolve));
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

const codes = (body) => body.sessions.map((session) => session.code);

test('the session list does not exist without SESSIONS_TOKEN', async () => {
  await withApp(async ({ get }) => {
    assert.equal((await get('/api/sessions')).status, 404);
    assert.equal((await get('/api/sessions', { 'x-sessions-token': '' })).status, 404);
  }, { sessionsToken: '' });
});

test('a missing or wrong token is refused, the admin token included', async () => {
  await withApp(async ({ get, baseUrl }) => {
    const wrong = [{}, { 'x-sessions-token': 'wrong' }, { 'x-sessions-token': `${TOKEN.slice(0, -1)}X` },
      { 'x-sessions-token': `${TOKEN.slice(0, -1)}\u00e9` }, { 'x-sessions-token': 'admin-test-token' }, { 'x-admin-token': 'admin-test-token' }];
    for (const headers of wrong) {
      for (const route of ['/api/sessions', '/api/sessions?code=MHC-AAAAAA']) {
        const response = await get(route, headers);
        assert.equal(response.status, 403);
        assert.deepEqual(await response.json(), { error: 'forbidden' });
      }
    }
    assert.equal((await get(`/api/sessions?x-sessions-token=${TOKEN}`, {})).status, 403, 'never read from the URL');
    const reseed = await fetch(`${baseUrl}/api/admin/reseed`, { method: 'POST', headers: { 'x-admin-token': TOKEN } });
    assert.equal(reseed.status, 403, 'the sessions token cannot start a reseed');
  }, { adminToken: 'admin-test-token' });
});

test('the default range is the last hour and carries the result page score', async () => {
  await withApp(async ({ get, results }) => {
    // Startup drops the expired result and saves; let that finish first.
    await new Promise((resolve) => setTimeout(resolve, 350));
    const before = fs.statSync(results).mtimeMs;
    const response = await get('/api/sessions');
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    const body = await response.json();
    assert.deepEqual(codes(body), ['MHC-BBBBBB', 'MHC-CCCCCC', 'MHC-DDDDDD']);
    assert.equal(body.total, 3);
    assert.equal(body.next, null);
    const [first] = body.sessions;
    const page = await (await get('/api/sessions/id-tie-1', {})).json();
    assert.equal(first.score.percent, 75);
    assert.equal(first.score.percent, page.healthPercent);
    assert.equal(first.score.heard, page.observedCount);
    assert.equal(first.score.expected, page.expectedCount);
    assert.equal(first.score.rated, page.healthRated);
    assert.deepEqual(first.score.scopes, page.scopeScores);
    assert.equal(first.receipts.length, 3);
    assert.equal(first.receipts[0].rssi, -90);
    assert.equal(first.activeObserverKeys.length, 4);
    assert.equal(body.sessions[2].score.measured, false);
    await new Promise((resolve) => setTimeout(resolve, 350));
    assert.equal(fs.statSync(results).mtimeMs, before, 'reading must not write results');
  });
});

test('time range, heard filter and paging', async () => {
  await withApp(async ({ get, now }) => {
    const read = async (query) => (await get(`/api/sessions?${query}`)).json();
    const since = now - 9 * DAY;
    assert.deepEqual(codes(await read(`since=${since}`)), ['MHC-AAAAAA', 'MHC-BBBBBB', 'MHC-CCCCCC', 'MHC-DDDDDD'], 'expired results stay out');
    assert.deepEqual(codes(await read(`since=${new Date(since).toISOString()}&until=${new Date(now - DAY).toISOString()}`)), ['MHC-AAAAAA']);
    assert.deepEqual(codes(await read('heard=true')), ['MHC-BBBBBB', 'MHC-CCCCCC']);
    assert.deepEqual(codes(await read('heard=false')), ['MHC-DDDDDD']);

    const seen = [];
    let after = '';
    do {
      const body = await read(`since=${since}&limit=1&after=${encodeURIComponent(after)}`);
      assert.equal(body.total, 4);
      seen.push(...codes(body));
      after = body.next;
    } while (after);
    assert.deepEqual(seen, ['MHC-AAAAAA', 'MHC-BBBBBB', 'MHC-CCCCCC', 'MHC-DDDDDD']);

    for (const query of ['since=yesterday', 'since=5&until=4', 'limit=0', 'limit=101', 'limit=x', 'heard=maybe']) {
      assert.equal((await get(`/api/sessions?${query}`)).status, 400, query);
    }
  });
});

test('one result by its code, in either case', async () => {
  await withApp(async ({ get }) => {
    const read = async (query) => (await get(`/api/sessions?${query}`)).json();
    const body = await read('code=mhc-aaaaaa');
    assert.deepEqual(body.sessions.map((session) => session.id), ['id-old'], 'found outside the default hour');
    assert.equal(body.sessions[0].score.percent, 50);
    assert.deepEqual(codes(await read('code=MHC-FFFFFF')), []);
    assert.deepEqual(codes(await read('code=MHC-000000')), [], 'past retention');
    assert.equal((await get('/api/sessions/id-old', {})).status, 200, 'a result page still needs no token');
    assert.equal((await get('/api/sessions/MHC-AAAAAA', {})).status, 404, 'the public route still takes IDs only');
  });
});

test('requests are rate limited', async () => {
  await withApp(async ({ get }) => {
    let last;
    for (let count = 0; count < 121; count += 1) {
      last = await get('/api/sessions', {});
      await last.arrayBuffer();
    }
    assert.equal(last.status, 429);
  });
});
