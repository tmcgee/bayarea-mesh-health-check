// Feed connection logging. The drop that lost MHC-71B42B (2026-12-09) left no
// log line at all: mqtt.js swallowed an uncoded stream error and emitted a bare
// `close`. These tests drive a fake client through drops and reconnects.
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';

import { attachMqttStateLogging, formatDuration } from '../lib/mqtt-state-log.js';

const T0 = Date.parse('2026-12-09T14:00:00Z');

function harness({ openChecks = 0 } = {}) {
  let clock = T0;
  const lines = [];
  const timers = [];
  const client = new EventEmitter();
  client.stream = new EventEmitter();
  const logger = {
    info: (message) => lines.push(['info', message]),
    warn: (message) => lines.push(['warn', message]),
  };
  const feed = attachMqttStateLogging(client, {
    logger,
    broker: 'feed.example.org',
    now: () => clock,
    openCheckCount: () => openChecks,
    setInterval: (fn, ms) => {
      const timer = { fn, ms, next: clock + ms, live: true };
      timers.push(timer);
      return timer;
    },
    clearInterval: (timer) => {
      if (timer) timer.live = false;
    },
  });
  const advance = (ms) => {
    const end = clock + ms;
    for (;;) {
      const due = timers.filter((t) => t.live && t.next <= end).sort((a, b) => a.next - b.next)[0];
      if (!due) break;
      clock = due.next;
      due.next += due.ms;
      due.fn();
    }
    clock = end;
  };
  const newStream = () => {
    client.stream = new EventEmitter();
  };
  return { client, feed, lines, advance, newStream, text: () => lines.map(([, m]) => m) };
}

test('formatDuration reads like the brief', () => {
  assert.equal(formatDuration(400), '0s');
  assert.equal(formatDuration(42_000), '42s');
  assert.equal(formatDuration(255_000), '4m15s');
  assert.equal(formatDuration(300_000), '5m');
  assert.equal(formatDuration(4_980_000), '1h23m');
});

test('a drop with a swallowed stream error logs one close and one reconnect', () => {
  const h = harness();
  h.client.emit('connect');
  assert.deepEqual(h.lines, [], 'the first connect adds nothing to the existing startup lines');

  h.advance(60 * 60 * 1000);
  h.feed.noteMessage();
  h.advance(400);
  // mqtt.js passes uncoded stream errors to noop; only the stream sees them.
  h.client.stream.emit('error', new Error('socket hang up'));
  h.client.emit('close');
  for (let i = 0; i < 3; i += 1) {
    h.advance(5000);
    h.client.emit('reconnect');
    h.newStream();
    h.client.emit('close');
  }
  h.advance(5000);
  h.client.emit('connect');

  assert.deepEqual(h.text(), [
    '[mqtt] 2026-12-09T15:00:00Z closed feed.example.org after 1h00m up, last message 0s before, reason: socket hang up',
    '[mqtt] 2026-12-09T15:00:20Z reconnected feed.example.org after 20s down, 3 attempts',
  ]);
  assert.equal(h.feed.state().lastDownMs, 20_000);
  assert.equal(h.feed.state().lastDisconnectAt, Date.parse('2026-12-09T15:00:00.400Z'));
});

test('a bare close says no reason given', () => {
  const h = harness();
  h.client.emit('connect');
  h.advance(90_000);
  h.client.emit('close');
  assert.match(h.text()[0], /closed feed\.example\.org after 1m30s up, last message none received, reason: no reason given$/);
});

test('a coded client error becomes the reason', () => {
  const h = harness();
  h.client.emit('connect');
  h.advance(1000);
  const error = new Error('read ECONNRESET');
  error.code = 'ECONNRESET';
  h.client.emit('error', error);
  h.client.emit('close');
  assert.match(h.text()[0], /reason: read ECONNRESET$/);
});

test('a websocket close code is used when nothing else explains the drop', () => {
  const h = harness();
  h.client.emit('connect');
  h.client.stream.socket = { _closeCode: 1006, _closeMessage: '' };
  h.client.emit('close');
  assert.match(h.text()[0], /reason: websocket 1006$/);
});

test('a long outage logs a still-down line every 5 minutes, not every attempt', () => {
  const h = harness();
  h.client.emit('connect');
  h.client.emit('close');
  for (let i = 0; i < 144; i += 1) {
    h.client.emit('reconnect');
    h.client.emit('error', Object.assign(new Error('connect ETIMEDOUT'), { code: 'ETIMEDOUT' }));
    h.client.emit('close');
    h.advance(5000);
  }
  const still = h.text().filter((line) => line.includes('still down'));
  assert.deepEqual(still, [
    '[mqtt] 2026-12-09T14:05:00Z still down after 5m, 60 attempts, last error: connect ETIMEDOUT',
    '[mqtt] 2026-12-09T14:10:00Z still down after 10m, 120 attempts, last error: connect ETIMEDOUT',
  ]);
  h.client.emit('connect');
  h.advance(10 * 60 * 1000);
  assert.equal(h.text().filter((line) => line.includes('still down')).length, 2, 'stops once reconnected');
  assert.match(h.text().at(-1), /reconnected feed\.example\.org after 12m down, 144 attempts$/);
});

test('a drop while a check is open adds a warn line', () => {
  const h = harness({ openChecks: 1 });
  h.client.emit('connect');
  h.client.emit('close');
  assert.deepEqual(h.lines[1], ['warn', '[mqtt] 2026-12-09T14:00:00Z 1 check open while the feed is down']);
});

test('no open checks, no warn line', () => {
  const h = harness();
  h.client.emit('connect');
  h.client.emit('close');
  assert.equal(h.lines.filter(([level]) => level === 'warn').length, 0);
});

test('closing at shutdown is not a drop', () => {
  const h = harness();
  h.client.emit('connect');
  // mqtt.js order on end(): disconnecting set, then close, then end.
  h.client.disconnecting = true;
  h.client.emit('close');
  h.client.emit('end');
  assert.deepEqual(h.text(), ['[mqtt] 2026-12-09T14:00:00Z closed by the app']);
});

test('failed attempts before the first connect are not logged as drops', () => {
  const h = harness();
  h.client.emit('reconnect');
  h.client.emit('close');
  h.client.emit('connect');
  assert.deepEqual(h.lines, []);
});
