// lib/feed-health.js: which feeds were down, and when, from the relay's /health.
import test from 'node:test';
import assert from 'node:assert/strict';

import { createFeedHealth, joinNames, parseFeedLabels, relaySource } from '../lib/feed-health.js';

const T0 = Date.parse('2026-12-29T20:00:00Z');
const S = 1000;
const MIN = 60 * S;
const iso = (at) => new Date(at).toISOString();

function make() {
  return createFeedHealth({ staleMs: 15 * S, longOutageMs: 15 * MIN, settleMs: 2 * MIN });
}

function source(overrides = {}) {
  return {
    connected: true, subscribed: true, lastMessageAgeS: 1, drops24h: 0, stalls24h: 0, downForS: null, lastClose: null,
    ...overrides,
  };
}

function body(sacmesh = {}, gomesh = {}, rest = {}) {
  return {
    ok: true, startedAt: '2026-12-25T12:30:46Z', local: { connected: true },
    sources: { gomesh: source(gomesh), sacmesh: source(sacmesh) }, ...rest,
  };
}

const downAt = (health, at) => health.downDuring(at - (30 * S), at + (30 * S));

test('both feeds up: nothing is down', () => {
  const health = make();
  health.apply(body(), T0);
  assert.deepEqual(downAt(health, T0), { down: [], all: false });
  assert.equal(health.status(T0).state, 'up');
});

test('a feed that is down now is down from downForS ago', () => {
  const health = make();
  health.apply(body(), T0);
  health.apply(body({ connected: false, downForS: 4 }), T0 + (5 * S));
  assert.deepEqual(downAt(health, T0 + (5 * S)), { down: ['sacmesh'], all: false });
  assert.deepEqual(health.downDuring(T0 - MIN, T0), { down: [], all: false });
  assert.equal(health.status(T0 + (5 * S)).state, 'partial');
});

test('a drop that came and went between two reads is found from lastClose', () => {
  const health = make();
  health.apply(body(), T0);
  health.apply(body({ drops24h: 1, lastClose: { at: iso(T0 + (1 * S)), reason: 'connection closed' } }), T0 + (5 * S));
  assert.deepEqual(health.downDuring(T0 + (2 * S), T0 + (3 * S)).down, ['sacmesh']);
  // Exactly 30 seconds after the end still counts; later does not.
  assert.deepEqual(downAt(health, T0 + (35 * S)).down, ['sacmesh']);
  assert.deepEqual(downAt(health, T0 + (36 * S)).down, []);
  // The same lastClose on later reads is not a new drop.
  health.apply(body({ drops24h: 1, lastClose: { at: iso(T0 + (1 * S)), reason: 'connection closed' } }), T0 + (70 * S));
  assert.deepEqual(downAt(health, T0 + (70 * S)).down, []);
});

test('two drops between reads start from the read before', () => {
  const health = make();
  health.apply(body(), T0);
  health.apply(body({ drops24h: 2, lastClose: { at: iso(T0 + (14 * S)), reason: 'connection closed' } }), T0 + (15 * S));
  assert.deepEqual(health.downDuring(T0 + (1 * S), T0 + (2 * S)).down, ['sacmesh']);
});

test('a silent feed closed by the watchdog was down from its last message', () => {
  const health = make();
  for (let at = 0; at <= 120; at += 5) {
    health.apply(body({ lastMessageAgeS: at }), T0 + (at * S));
  }
  assert.deepEqual(downAt(health, T0 + (60 * S)).down, [], 'not known yet');
  health.apply(body({
    lastMessageAgeS: 0, drops24h: 1, stalls24h: 1, lastClose: { at: iso(T0 + (121 * S)), reason: 'stalled: no messages for 120 s' },
  }), T0 + (125 * S));
  assert.deepEqual(downAt(health, T0 + (60 * S)).down, ['sacmesh']);
  assert.deepEqual(health.downDuring(T0 - MIN, T0 - S).down, []);
});

test('a silent feed still down when the watchdog acts is backdated the same way', () => {
  const health = make();
  health.apply(body({ lastMessageAgeS: 118 }), T0 + (118 * S));
  health.apply(body({
    connected: false, lastMessageAgeS: 123, downForS: 2, drops24h: 1, lastClose: { at: iso(T0 + (121 * S)), reason: 'stalled: no messages' },
  }), T0 + (123 * S));
  assert.deepEqual(downAt(health, T0 + (60 * S)).down, ['sacmesh']);
});

test('a feed down longer than the live window stays down two minutes after its return', () => {
  const health = make();
  health.apply(body({ connected: false, downForS: 0 }), T0);
  health.apply(body(), T0 + (16 * MIN));
  assert.deepEqual(health.downDuring(T0 + (17.5 * MIN), T0 + (18 * MIN)).down, ['sacmesh']);
  assert.deepEqual(health.downDuring(T0 + (18.5 * MIN), T0 + (19 * MIN)).down, []);
});

test('both feeds down, the relay without its broker, and a relay restart all take everything down', () => {
  const both = make();
  both.apply(body({ connected: false, downForS: 1 }, { connected: false, downForS: 1 }), T0);
  assert.deepEqual(downAt(both, T0), { down: ['gomesh', 'sacmesh'], all: true });
  assert.equal(both.status(T0).state, 'down');

  const local = make();
  local.apply(body({}, {}, { local: { connected: false } }), T0);
  assert.equal(downAt(local, T0).all, true);

  const restart = make();
  restart.apply(body(), T0);
  restart.apply(body({}, {}, { startedAt: iso(T0 + (8 * S)) }), T0 + (10 * S));
  assert.equal(restart.downDuring(T0 + (4 * S), T0 + (5 * S)).all, true);
  assert.equal(restart.downDuring(T0 + (11 * S), T0 + (12 * S)).all, false);
});

test("the app's own MQTT link going down takes every feed down", () => {
  const health = make();
  health.apply(body(), T0);
  health.link(false, T0 + (10 * S));
  assert.equal(health.downDuring(T0 + (11 * S), T0 + (12 * S)).all, true);
  health.link(true, T0 + (20 * S));
  assert.equal(health.downDuring(T0 + (15 * S), T0 + (16 * S)).all, true);
  assert.equal(health.downDuring(T0 + (21 * S), T0 + (22 * S)).all, false);
});

test('an old close on the first read is not stretched to now', () => {
  const health = make();
  health.apply(body({ drops24h: 1, lastClose: { at: iso(T0 - (3 * 60 * MIN)), reason: 'connection closed' } }), T0);
  assert.deepEqual(downAt(health, T0).down, []);
  const recent = make();
  recent.apply(body({ drops24h: 1, lastClose: { at: iso(T0 - (10 * S)), reason: 'connection closed' } }), T0);
  assert.deepEqual(downAt(recent, T0).down, ['sacmesh']);
});

test('unreadable or stale health is unknown', () => {
  const health = make();
  assert.equal(health.status(T0).state, 'unknown');
  for (const bad of [null, {}, { sources: [] }, { sources: {} }, 'nope', { sources: { sacmesh: null } }]) {
    assert.equal(health.apply(bad, T0), false);
  }
  health.apply(body(), T0);
  assert.equal(health.status(T0 + (15 * S)).state, 'up');
  const stale = health.status(T0 + (16 * S));
  assert.equal(stale.state, 'unknown');
  assert.deepEqual(stale.feeds.map((feed) => feed.up), [null, null]);
});

test('names and tags', () => {
  assert.equal(relaySource({ _relay: { source: 'SacMesh' } }), 'sacmesh');
  assert.equal(relaySource({ _relay: { source: '__proto__' } }), '');
  assert.equal(relaySource({}), '');
  assert.equal(relaySource(null), '');
});

test('public names: built in, from FEED_LABELS, or the relay name', () => {
  const plain = make();
  assert.deepEqual(['gomesh', 'sacmesh', 'wcmesh'].map(plain.feedLabel), ['GoMesh', 'SacMesh', 'wcmesh']);

  const { labels, invalid } = parseFeedLabels(' WCMesh = West Coast Mesh , gomesh=Go,, nope, =x, bad name=y, empty= ');
  assert.deepEqual(invalid, ['nope', '=x', 'bad name=y', 'empty=']);
  const named = createFeedHealth({ staleMs: 15 * S, longOutageMs: 900 * S, settleMs: 120 * S, labels });
  assert.deepEqual(['gomesh', 'sacmesh', 'wcmesh'].map(named.feedLabel), ['Go', 'SacMesh', 'West Coast Mesh']);
  named.apply({ ...body(), sources: { ...body().sources, wcmesh: body().sources.gomesh } }, T0);
  assert.deepEqual(named.status(T0).feeds.map((feed) => feed.label), ['Go', 'SacMesh', 'West Coast Mesh']);
});

test('names are listed with commas from three up', () => {
  assert.equal(joinNames([]), '');
  assert.equal(joinNames(['A']), 'A');
  assert.equal(joinNames(['A', 'B']), 'A and B');
  assert.equal(joinNames(['A', 'B', 'C']), 'A, B and C');
});
