// Feed connection logging for the MQTT client.
//
// Before this, a dropped feed connection left no trace in the log: `close` and
// `reconnect` only flipped `mqttConnected`, and mqtt.js swallows stream errors
// that carry no `.code`, so the drop that lost MHC-71B42B (2026-12-09 14:11
// UTC) showed up only as an extra "[mqtt] connected" line. This module logs
// when the connection closes, any reason that can be found, how long it was up
// and down, how many attempts the reconnect took, and whether a check was open
// while the feed was down.
//
// Logging only. It never changes how the client connects, retries,
// subscribes or ingests. Every line carries an ISO UTC timestamp because the
// app's other log lines have none and the drop time is the point.

const STILL_DOWN_EVERY_MS = 5 * 60 * 1000;

export function formatDuration(ms) {
  const total = Math.max(0, Math.round(Number(ms) / 1000));
  if (total < 60) {
    return `${total}s`;
  }
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  if (hours > 0) {
    return `${hours}h${String(minutes).padStart(2, '0')}m`;
  }
  return seconds ? `${minutes}m${String(seconds).padStart(2, '0')}s` : `${minutes}m`;
}

function isoSeconds(ms) {
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

function describeError(error) {
  if (!error) {
    return '';
  }
  const message = String(error.message || error).trim() || 'unknown error';
  const code = error.code !== undefined && error.code !== null ? String(error.code) : '';
  return code && !message.includes(code) ? `${message} (${code})` : message;
}

// WebSocket close details, when the transport exposes them. mqtt.js wraps the
// socket in a duplex stream; the shapes below are the ones seen across its
// browser and Node builds. Anything missing just means "no reason given".
function socketCloseDetail(stream) {
  const socket = stream?.socket || stream?._socket || stream?.ws || null;
  const code = Number(socket?._closeCode ?? socket?.closeCode);
  const reason = String(socket?._closeMessage ?? socket?.closeReason ?? '').trim();
  if (Number.isFinite(code) && code > 0) {
    return reason ? `websocket ${code} ${reason}` : `websocket ${code}`;
  }
  return '';
}

/**
 * Wire feed connection logging onto an mqtt.js client.
 *
 * @param {import('node:events').EventEmitter} client mqtt.js client (or a fake)
 * @param {object} options
 * @param {{info: Function, warn: Function}} options.logger
 * @param {string} options.broker host label, never with credentials
 * @param {() => number} [options.now]
 * @param {() => number} [options.openCheckCount] checks still listening
 * @param {(fn: Function, ms: number) => any} [options.setInterval]
 * @param {(handle: any) => void} [options.clearInterval]
 * @returns {{ noteMessage: () => void, state: () => object }}
 */
export function attachMqttStateLogging(client, options) {
  const logger = options.logger;
  const broker = options.broker || 'broker';
  const now = options.now || Date.now;
  const openCheckCount = options.openCheckCount || (() => 0);
  const startTimer = options.setInterval || setInterval;
  const stopTimer = options.clearInterval || clearInterval;

  let everConnected = false;
  let connectedAt = 0;
  let lastMessageAt = 0;
  let downSince = 0;
  let attempts = 0;
  let lastReason = '';
  let stillDownTimer = null;
  let lastDisconnectAt = 0;
  let lastDownMs = 0;
  let ended = false;

  const line = (text) => `[mqtt] ${isoSeconds(now())} ${text}`;

  const stopStillDown = () => {
    if (stillDownTimer !== null) {
      stopTimer(stillDownTimer);
      stillDownTimer = null;
    }
  };

  const watchStream = () => {
    const stream = client.stream;
    if (!stream || typeof stream.once !== 'function') {
      return;
    }
    // mqtt.js drops stream errors without a code on the floor; catch them here
    // so the close line can say why.
    stream.once('error', (error) => {
      lastReason = describeError(error);
    });
  };

  client.on('connect', () => {
    const at = now();
    if (downSince) {
      lastDownMs = at - downSince;
      logger.info(line(
        `reconnected ${broker} after ${formatDuration(lastDownMs)} down, `
        + `${attempts} attempt${attempts === 1 ? '' : 's'}`,
      ));
    }
    stopStillDown();
    everConnected = true;
    connectedAt = at;
    downSince = 0;
    attempts = 0;
    lastReason = '';
    watchStream();
  });

  client.on('close', () => {
    // mqtt.js sets `disconnecting` in end() and emits `close` before `end`,
    // so a shutdown must not read as a drop.
    if (ended || client.disconnecting || downSince || !everConnected) {
      return;
    }
    const at = now();
    downSince = at;
    lastDisconnectAt = at;
    // mqtt.js emits `close` from its own stream listener, which runs before
    // any listener added here, so read the socket's close code directly.
    if (!lastReason) {
      lastReason = socketCloseDetail(client.stream);
    }
    const lastMessage = lastMessageAt
      ? `${formatDuration(at - lastMessageAt)} before`
      : 'none received';
    logger.info(line(
      `closed ${broker} after ${formatDuration(at - connectedAt)} up, `
      + `last message ${lastMessage}, reason: ${lastReason || 'no reason given'}`,
    ));
    const open = Number(openCheckCount()) || 0;
    if (open > 0) {
      logger.warn(line(`${open} check${open === 1 ? '' : 's'} open while the feed is down`));
    }
    stillDownTimer = startTimer(() => {
      if (!downSince) {
        stopStillDown();
        return;
      }
      logger.info(line(
        `still down after ${formatDuration(now() - downSince)}, `
        + `${attempts} attempt${attempts === 1 ? '' : 's'}`
        + `${lastReason ? `, last error: ${lastReason}` : ''}`,
      ));
    }, STILL_DOWN_EVERY_MS);
    stillDownTimer?.unref?.();
  });

  client.on('reconnect', () => {
    attempts += 1;
  });

  client.on('error', (error) => {
    lastReason = describeError(error);
  });

  client.on('end', () => {
    ended = true;
    stopStillDown();
    logger.info(line('closed by the app'));
  });

  return {
    noteMessage() {
      lastMessageAt = now();
    },
    state() {
      return {
        connectedAt,
        downSince,
        attempts,
        lastDisconnectAt,
        lastDownMs,
        lastMessageAt,
      };
    },
  };
}
