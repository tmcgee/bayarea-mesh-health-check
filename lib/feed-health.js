// Which outside feeds were down, and when (1.6.0). Fed with the relay's /health
// document every few seconds; answers "was this feed down between A and B".
// No network and no session logic in here: server.js does both.

// Relay source names are lower case. A source with no label here or in FEED_LABELS
// shows under its own name.
const BUILT_IN_LABELS = [['gomesh', 'GoMesh'], ['sacmesh', 'SacMesh']];
const FEED_NAME = /^[a-z0-9]{1,16}$/;
const KEEP_INTERVALS_MS = 2 * 60 * 60 * 1000;
// A close found on the very first read has no known end. The relay retries every
// 5 seconds, so a connection that is up again was not down for longer than this.
const UNKNOWN_END_MS = 60 * 1000;

/**
 * FEED_LABELS, such as `wcmesh=West Coast Mesh,other=Other Mesh`, on top of the
 * built-in names.
 * @returns {{ labels: Map<string, string>, invalid: string[] }}
 */
export function parseFeedLabels(value) {
  const labels = new Map(BUILT_IN_LABELS);
  const invalid = [];
  for (const entry of String(value || '').split(',').map((part) => part.trim()).filter(Boolean)) {
    const split = entry.indexOf('=');
    const name = entry.slice(0, Math.max(split, 0)).trim().toLowerCase();
    const label = entry.slice(split + 1).trim();
    if (FEED_NAME.test(name) && label) {
      labels.set(name, label);
    } else {
      invalid.push(entry);
    }
  }
  return { labels, invalid };
}

/** "A", "A and B", "A, B and C". public/app.js has the same for the page. */
export function joinNames(names) {
  return names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names.at(-1)}` : names.join('');
}

/** The `_relay.source` tag of a relayed message, or '' when there is none. */
export function relaySource(object) {
  const name = String(object?._relay?.source || '').trim().toLowerCase();
  return FEED_NAME.test(name) ? name : '';
}

/**
 * @param {object} options
 * @param {number} options.staleMs no good read for this long means "unknown"
 * @param {number} options.longOutageMs down longer than this empties the live list
 * @param {number} options.settleMs a feed back from a long outage stays "down" this long
 * @param {Map<string, string>} [options.labels] public names, from parseFeedLabels
 */
export function createFeedHealth({ staleMs, longOutageMs, settleMs, labels = parseFeedLabels('').labels }) {
  const feedLabel = (name) => labels.get(name) || name;
  // name -> { up, downSince, lastCloseAt, lastMessageAt, drops, intervals: [{ from, to }] }
  const feeds = new Map();
  // Outages that hit every feed: our own MQTT link, or the relay restarting.
  const allDown = [];
  let linkDownSince = 0;
  let lastGoodAt = 0;
  let relayStartedAt = '';

  const closed = (from, to) => ({ from, to: to - from > longOutageMs ? to + settleMs : to });

  function prune(now) {
    const keep = (interval) => interval.to > now - KEEP_INTERVALS_MS;
    for (const feed of feeds.values()) {
      feed.intervals = feed.intervals.filter(keep);
    }
    allDown.splice(0, allDown.length, ...allDown.filter(keep));
  }

  /** @returns {boolean} false when the document is not a usable /health body */
  function apply(body, now) {
    const sources = body?.sources;
    if (!sources || typeof sources !== 'object' || Array.isArray(sources)) {
      return false;
    }
    const entries = Object.entries(sources)
      .filter(([name, source]) => FEED_NAME.test(name) && source && typeof source === 'object');
    if (entries.length === 0) {
      return false;
    }
    const startedAt = String(body.startedAt || '');
    // The relay restarted since the last read: nothing was forwarded in between.
    if (relayStartedAt && startedAt && startedAt !== relayStartedAt) {
      allDown.push(closed(lastGoodAt, now));
    }
    relayStartedAt = startedAt || relayStartedAt;
    // The relay cannot publish without its local broker, so no feed gets through.
    const localDown = body.local?.connected === false;

    for (const name of [...feeds.keys()]) {
      if (!entries.some(([known]) => known === name)) {
        feeds.delete(name);
      }
    }
    for (const [name, source] of entries) {
      const first = !feeds.has(name);
      const feed = feeds.get(name)
        || { up: null, downSince: 0, lastCloseAt: 0, lastMessageAt: 0, drops: 0, intervals: [] };
      const up = Boolean(source.connected) && source.subscribed !== false && !localDown;
      const closeAt = Date.parse(source.lastClose?.at || '') || 0;
      const age = source.lastMessageAgeS;
      const messageAt = Number.isFinite(age) && age !== null ? now - (age * 1000) : 0;
      const drops = Number(source.drops24h) || 0;
      const newClose = closeAt > 0 && closeAt !== feed.lastCloseAt;
      let downFrom = 0;
      if (newClose) {
        downFrom = closeAt;
        // A silent feed was down from its last message, not from when the watchdog
        // closed it. Before the reconnect that is the last read's figure.
        const lastMessage = up ? feed.lastMessageAt : (messageAt || feed.lastMessageAt);
        if (/^stalled/i.test(String(source.lastClose?.reason || '')) && lastMessage > 0) {
          downFrom = Math.min(downFrom, lastMessage);
        }
        // More than one drop between two reads: only the last has a time.
        if (!first && drops - feed.drops > 1) {
          downFrom = Math.min(downFrom, lastGoodAt);
        }
      }
      if (up) {
        if (feed.downSince) {
          feed.intervals.push(closed(downFrom ? Math.min(feed.downSince, downFrom) : feed.downSince, now));
        } else if (newClose) {
          feed.intervals.push(closed(downFrom, first ? Math.min(now, closeAt + UNKNOWN_END_MS) : now));
        }
        feed.downSince = 0;
      } else if (!feed.downSince) {
        feed.downSince = downFrom || now - ((Number(source.downForS) || 0) * 1000);
      } else if (downFrom) {
        feed.downSince = Math.min(feed.downSince, downFrom);
      }
      feed.up = up;
      feed.lastCloseAt = closeAt || feed.lastCloseAt;
      feed.lastMessageAt = messageAt || feed.lastMessageAt;
      feed.drops = drops;
      feeds.set(name, feed);
    }
    lastGoodAt = now;
    prune(now);
    return true;
  }

  /** The app's own MQTT connection: with it down, no feed gets through. */
  function link(up, now) {
    if (!up && !linkDownSince) {
      linkDownSince = now;
    } else if (up && linkDownSince) {
      allDown.push(closed(linkDownSince, now));
      linkDownSince = 0;
    }
  }

  /** Feeds down at any time from `from` to `to`. `all` when none was up throughout. */
  function downDuring(from, to) {
    const overlaps = (interval) => interval.from <= to && interval.to >= from;
    if (allDown.some(overlaps) || (linkDownSince && linkDownSince <= to)) {
      return { down: [...feeds.keys()].sort(), all: true };
    }
    const down = [...feeds.entries()]
      .filter(([, feed]) => feed.intervals.some(overlaps) || (feed.downSince && feed.downSince <= to))
      .map(([name]) => name)
      .sort();
    return { down, all: feeds.size > 0 && down.length === feeds.size };
  }

  /** For the page and /api/bootstrap. */
  function status(now) {
    const known = lastGoodAt > 0 && now - lastGoodAt <= staleMs;
    const list = [...feeds.entries()]
      .map(([name, feed]) => ({ name, label: feedLabel(name), up: known ? feed.up : null }))
      .sort((left, right) => left.name.localeCompare(right.name));
    if (!known) {
      return { state: 'unknown', feeds: list };
    }
    const downCount = list.filter((feed) => !feed.up).length;
    return { state: downCount === 0 ? 'up' : (downCount === list.length ? 'down' : 'partial'), feeds: list };
  }

  function reset() {
    feeds.clear();
    allDown.length = 0;
    linkDownSince = 0;
    lastGoodAt = 0;
    relayStartedAt = '';
  }

  return { apply, link, downDuring, status, reset, feedLabel, lastGoodAt: () => lastGoodAt };
}
