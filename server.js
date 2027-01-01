import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import {
  createDecipheriv,
  createHash,
  createHmac,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from 'node:crypto';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

import {
  loadMeshcoreScopes, scopeFilePaths, recognizeMeshcoreScope, recordedMeshcoreScopes, scopeForSubregion,
} from './lib/meshcore-scopes.js';
import { createScopeEvidence, advertRoleName } from './lib/scope-evidence.js';
import { simplifySharedOutlines } from './lib/outline-simplify.js';
import { createSavedResults } from './lib/saved-results.js';
import {
  assignPlace, comparePlaces, currentCode, loadOverrides, loadShapeLibrary, placeOutlinePolygons, placeTree,
  resolveFlatBoundaries, resolvePlaces,
} from './lib/region-places.js';
import { buildRegionalChannels, compareIntendedScope } from './lib/regional-test-channels.js';
import { attachMqttStateLogging } from './lib/mqtt-state-log.js';
import { createFeedHealth, joinNames, parseFeedLabels, relaySource } from './lib/feed-health.js';
import { createJsonFileWriter, createResultsWriter } from './lib/results-writer.js';
import express from 'express';
import qrcode from 'qrcode-generator';
import mqtt from 'mqtt';
import { WebSocketServer } from 'ws';
import {
  calculateChannelHash,
  decodePathLenByte,
  normalizeHex,
  normalizeKey,
  normalizeLogLevel,
  normalizePathHop,
  packetMessageHash,
  shortKey,
  shouldDecodeChannel,
} from './lib/mesh-health-core.js';

const APP_DIR = path.dirname(fileURLToPath(import.meta.url));
const APP_DATA_DIR = path.join(APP_DIR, 'data');
const require = createRequire(import.meta.url);
const {
  MeshCorePacketDecoder,
  PayloadType: MeshCorePayloadType,
} = require('@michaelhart/meshcore-decoder');
const APP_VERSION = String(require('./package.json').version || '').trim() || '0.0.0';
const IS_MAIN_MODULE = process.argv[1]
  ? path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
  : false;

function parseEnvFileLoose(filePath) {
  if (!fs.existsSync(filePath)) {
    return {};
  }
  const out = {};
  const lines = fs.readFileSync(filePath, 'utf8').split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) {
      continue;
    }
    const equalsIndex = trimmed.indexOf('=');
    if (equalsIndex <= 0) {
      continue;
    }
    const key = trimmed.slice(0, equalsIndex).trim();
    let value = trimmed.slice(equalsIndex + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (key) {
      out[key] = value;
    }
  }
  return out;
}

const localEnvPath = path.join(APP_DIR, '.env');
// Tests set MESH_HEALTH_SKIP_ENV_FILE so a developer's real .env cannot leak
// into the app under test. Unset in normal operation.
const skipEnvFile = process.env.MESH_HEALTH_SKIP_ENV_FILE === 'true';
const localEnv = skipEnvFile ? {} : parseEnvFileLoose(localEnvPath);
for (const [key, value] of Object.entries(localEnv)) {
  if (process.env[key] === undefined) {
    process.env[key] = value;
  }
}

function envValue(name, fallback = '') {
  const localValue = process.env[name];
  if (typeof localValue === 'string' && localValue.trim() !== '') {
    return localValue.trim();
  }
  return fallback;
}

function envNumber(name, fallback) {
  const raw = envValue(name, '');
  if (!raw) {
    return fallback;
  }
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function envBool(name, fallback = false) {
  const raw = envValue(name, '').toLowerCase();
  if (!raw) {
    return fallback;
  }
  return ['1', 'true', 'yes', 'on'].includes(raw);
}

function normalizeTrustProxy(value) {
  const raw = String(value || '').trim();
  const normalized = raw.toLowerCase();
  if (['false', 'no', 'off'].includes(normalized)) {
    return false;
  }
  if (['true', 'yes', 'on'].includes(normalized)) {
    return true;
  }
  if (/^\d+$/.test(raw)) {
    return Number(raw);
  }
  return raw;
}

function envList(name) {
  const raw = envValue(name, '');
  if (!raw) {
    return [];
  }
  return raw
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}

function normalizeSiteUrl(value) {
  const raw = String(value || '').trim();
  if (!raw) {
    return '';
  }
  try {
    const parsed = new URL(raw);
    if (!['http:', 'https:'].includes(parsed.protocol)) {
      return '';
    }
    parsed.search = '';
    parsed.hash = '';
    return parsed.toString().replace(/\/+$/, '');
  } catch {
    return '';
  }
}

// Like normalizeSiteUrl, but keeps the query and fragment: a YouTube watch
// link carries its video id in ?v= and a start time in &t=.
function normalizeLinkUrl(value) {
  const raw = String(value || '').trim();
  if (!raw) {
    return '';
  }
  try {
    const parsed = new URL(raw);
    if (!['http:', 'https:'].includes(parsed.protocol)) {
      return '';
    }
    return parsed.toString();
  } catch {
    return '';
  }
}

function normalizeDistanceUnit(value) {
  const normalized = String(value || '').trim().toLowerCase();
  return ['km', 'kilometer', 'kilometers'].includes(normalized) ? 'km' : 'mi';
}

function createLogger(levelName) {
  const LOG_LEVELS = {
    debug: 10,
    info: 20,
  };
  const threshold = LOG_LEVELS[levelName] || LOG_LEVELS.info;
  const write = (level, method, message) => {
    if ((LOG_LEVELS[level] || LOG_LEVELS.info) < threshold) {
      return;
    }
    method(message);
  };
  return {
    level: levelName,
    debug(message) {
      write('debug', console.log, message);
    },
    info(message) {
      write('info', console.log, message);
    },
    warn(message) {
      console.warn(message);
    },
  };
}

function ensureLeadingSlash(value) {
  if (!value) {
    return '/';
  }
  return value.startsWith('/') ? value : `/${value}`;
}

function buildMqttUrl() {
  const directUrl = envValue('MQTT_URL', '');
  if (directUrl) {
    return directUrl;
  }

  const host = envValue('MQTT_HOST', 'localhost');
  const port = envValue('MQTT_PORT', '1883');
  const transport = envValue('MQTT_TRANSPORT', 'tcp').toLowerCase();
  const tls = envBool('MQTT_TLS', false);
  const protocol = transport === 'websockets'
    ? (tls ? 'wss' : 'ws')
    : (tls ? 'mqtts' : 'mqtt');
  const wsPath = transport === 'websockets'
    ? ensureLeadingSlash(envValue('MQTT_WS_PATH', '/'))
    : '';

  return `${protocol}://${host}:${port}${wsPath}`;
}

function brokerLabel(urlString) {
  try {
    const parsed = new URL(urlString);
    return parsed.host;
  } catch {
    return urlString;
  }
}

function hashFromKeyPrefix(value, byteSize = OBSERVER_HASH_DISPLAY_BYTES) {
  const normalized = normalizeKey(value);
  const width = Number.isInteger(byteSize) && byteSize >= 1 && byteSize <= 3
    ? byteSize
    : OBSERVER_HASH_DISPLAY_BYTES;
  const displayLength = width * 2;
  if (normalized.length < displayLength) {
    return '';
  }
  return normalized.slice(0, displayLength);
}

// A node's path hash width is a per-node firmware setting (`set path.hash.mode`)
// that sizes only the packets that node originates. It is therefore only
// knowable from that node's own adverts - a prefix seen inside somebody else's
// forwarded path says nothing about the node's own config, because a 1.14+
// repeater relays every width regardless of its setting. We only persist a
// width when the profile source confirmed it from an advert; anything else
// falls back to the global display default.
function observerHashBytes(observerKey) {
  const profile = observerProfiles.get(normalizeKey(observerKey));
  const declared = Number(profile?.hashBytes);
  if (Number.isInteger(declared) && declared >= 1 && declared <= 3) {
    return declared;
  }
  return OBSERVER_HASH_DISPLAY_BYTES;
}

function observerHashBytesConfirmed(observerKey) {
  const profile = observerProfiles.get(normalizeKey(observerKey));
  const declared = Number(profile?.hashBytes);
  return Number.isInteger(declared) && declared >= 1 && declared <= 3;
}

function observerPathHop(observerKey, hashSize = 1) {
  const normalized = normalizeKey(observerKey);
  const byteSize = Number(hashSize);
  if (!normalized || !Number.isInteger(byteSize) || byteSize < 1 || byteSize > 3) {
    return '';
  }
  const hopLength = byteSize * 2;
  if (normalized.length < hopLength) {
    return '';
  }
  return normalized.slice(0, hopLength);
}

function dedupe(items) {
  return [...new Set(items.filter(Boolean))];
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function readStructuredFile(filePath) {
  if (!filePath) {
    return null;
  }
  const resolved = path.isAbsolute(filePath)
    ? filePath
    : path.resolve(APP_DIR, filePath);
  if (!fs.existsSync(resolved)) {
    return null;
  }
  try {
    return JSON.parse(fs.readFileSync(resolved, 'utf8'));
  } catch (error) {
    logger.warn(`[config] failed to parse ${resolved}: ${error.message}`);
    return null;
  }
}

function resolveAppPath(filePath) {
  return path.isAbsolute(filePath)
    ? filePath
    : path.resolve(APP_DIR, filePath);
}

// A status payload's `radio` is "freq,bw,sf,cr" (GoMesh: "910.525,62.5,7,5"; some
// clients report Hz: "910525000,62500,..."). Returns the frequency in MHz, rounded to
// kHz, or null when there is none: an empty or missing radio is unknown, never off.
function parseRadioMhz(value) {
  if (value == null || value === '') return null;
  const first = typeof value === 'number' ? value : Number(String(value).split(',')[0].trim());
  if (!Number.isFinite(first) || first <= 0) return null;
  const mhz = first > 1e5 ? first / 1e6 : first;
  return mhz >= 100 && mhz <= 3000 ? Math.round(mhz * 1000) / 1000 : null;
}

function parseObserversJson(filePath) {
  const resolved = resolveAppPath(filePath);
  if (!fs.existsSync(resolved)) {
    return new Map();
  }

  try {
    const parsed = JSON.parse(fs.readFileSync(resolved, 'utf8'));
    const profiles = new Map();
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return profiles;
    }
    for (const [rawKey, rawValue] of Object.entries(parsed)) {
      const key = normalizeKey(rawKey);
      if (!key) {
        continue;
      }
      if (typeof rawValue === 'string') {
        const name = String(rawValue || '').trim();
        if (name) {
          profiles.set(key, { name, uplink: '', lat: null, lon: null, hashBytes: null, locationUpdatedAt: null });
        }
        continue;
      }
      if (!rawValue || typeof rawValue !== 'object' || Array.isArray(rawValue)) {
        continue;
      }
      const name = String(rawValue.name || rawValue.label || '').trim();
      const uplink = String(rawValue.uplink || rawValue.uplinkCode || '').trim().toUpperCase();
      const lat = normalizeCoordinate(rawValue.lat ?? rawValue.latitude ?? null, 'lat');
      const lon = normalizeCoordinate(
        rawValue.lon ?? rawValue.lng ?? rawValue.longitude ?? null,
        'lon',
      );
      const hasValidLocation = lat != null && lon != null && !(lat === 0 && lon === 0);
      const rawHashBytes = Number(rawValue.hashBytes ?? rawValue.hash_size ?? null);
      const hashBytes = Number.isInteger(rawHashBytes) && rawHashBytes >= 1 && rawHashBytes <= 3
        ? rawHashBytes
        : null;
      // Legacy files predate this field entirely, so a missing/invalid value
      // means "unknown", not "just updated" - never default it to now().
      const rawLocationUpdatedAt = Number(rawValue.locationUpdatedAt ?? null);
      const locationUpdatedAt = hasValidLocation && Number.isFinite(rawLocationUpdatedAt) && rawLocationUpdatedAt > 0
        ? rawLocationUpdatedAt
        : null;
      // 1.4.0: the radio frequency last reported in a status payload, for the
      // frequency rule before this run has heard the observer's status.
      const radioMhz = parseRadioMhz(rawValue.radioMhz);
      if (name || uplink || hasValidLocation || hashBytes != null || radioMhz != null) {
        profiles.set(key, {
          name: name || '',
          uplink: uplink || '',
          lat: hasValidLocation ? lat : null,
          lon: hasValidLocation ? lon : null,
          hashBytes,
          locationUpdatedAt,
          ...(radioMhz != null ? { radioMhz } : {}),
        });
      }
    }
    return profiles;
  } catch (error) {
    logger.warn(`[config] failed to parse ${resolved}: ${error.message}`);
    return new Map();
  }
}

const LOG_LEVEL = normalizeLogLevel(envValue('LOG_LEVEL', 'info'));
const logger = createLogger(LOG_LEVEL);
const DISABLE_RUNTIME = envBool('MESH_HEALTH_DISABLE_RUNTIME', false);
const DISABLE_OBSERVER_FILE_WRITES = DISABLE_RUNTIME || envBool('DISABLE_OBSERVER_FILE_WRITES', false);
const DISABLE_RESULTS_FILE_WRITES = envBool('DISABLE_RESULTS_FILE_WRITES', false);
const PORT = envNumber('PORT', 3090);
const MQTT_URL = buildMqttUrl();
const MQTT_TOPICS = dedupe(envList('MQTT_TOPIC').length > 0
  ? envList('MQTT_TOPIC')
  : ['meshcore/BOS/#']);
const OBSERVERS_FILE = envValue('OBSERVERS_FILE', path.join('data', 'observer.json'));
const OBSERVERS_FILE_PATH = resolveAppPath(OBSERVERS_FILE);
const OBSERVER_ACTIVITY_FILE = envValue('OBSERVER_ACTIVITY_FILE', path.join('data', 'observer-activity.json'));
const OBSERVER_ACTIVITY_FILE_PATH = resolveAppPath(OBSERVER_ACTIVITY_FILE);
const REGIONS_FILE = envValue('REGIONS_FILE', '');
// 1.2.0: places come from the scope tree (MESHCORE_REGION_SCOPES_FILE) plus the shape
// library in this directory, narrowed by the overrides file. Set, it replaces
// REGIONS_FILE; blank keeps the flat boundary file (docs/design-scalable-regions.md).
const REGION_SHAPES_DIR = envValue('REGION_SHAPES_DIR', '');
const REGION_OVERRIDES_FILE = envValue('REGION_OVERRIDES_FILE', '');
// Self-refresh: the CoreScope seeding pass used to be driven from outside the
// process, which meant stopping the app so the external write was not clobbered
// by writeObserverNamesFile(). Running it here removes both the outage and the
// race - the script writes the file, then this process reloads it into the same
// Map it would otherwise have overwritten.
const OBSERVER_RESEED_ENABLED = envBool('OBSERVER_RESEED_ENABLED', false);
const OBSERVER_RESEED_HOUR = Math.min(23, Math.max(0, Math.round(envNumber('OBSERVER_RESEED_HOUR', 4))));
const OBSERVER_RESEED_SCRIPT = resolveAppPath(envValue('OBSERVER_RESEED_SCRIPT', 'seed-observers.py'));
const OBSERVER_RESEED_PYTHON = envValue('OBSERVER_RESEED_PYTHON', 'python3');
const OBSERVER_RESEED_LOG_PATH = resolveAppPath(envValue('OBSERVER_RESEED_LOG', path.join('data', 'reseed-log.jsonl')));
const OBSERVER_RESEED_TIMEOUT_MS = Math.max(30000, envNumber('OBSERVER_RESEED_TIMEOUT_MS', 240000));
// A boundary edit only reaches observer positions through a seeding pass, so a
// deploy that widens the map used to wait up to a day for the next scheduled
// run. The boot pass closes that gap: it fires once, when the region inputs no
// longer match the ones the last successful pass recorded. Delayed rather than
// immediate so the port bind, the MQTT connect and the first learned profiles
// are not competing with a subprocess that may run for minutes.
const OBSERVER_RESEED_BOOT_DELAY_MS = Math.max(0, envNumber('OBSERVER_RESEED_BOOT_DELAY_MS', 60000));
const ADMIN_TOKEN = envValue('ADMIN_TOKEN', '');
// Read-only access to stored sessions. Separate from ADMIN_TOKEN, which can start
// a reseed, so either can be revoked alone.
const SESSIONS_TOKEN = envValue('SESSIONS_TOKEN', '');
const SESSIONS_DEFAULT_WINDOW_MS = 60 * 60 * 1000;
const SESSIONS_PAGE_DEFAULT = 50;
// Scoring a page holds up the app while it runs, so pages stay small.
const SESSIONS_PAGE_MAX = 100;
const SESSIONS_READ_RATE_MAX = 120;
const SESSIONS_READ_RATE_WINDOW_MS = 60 * 1000;
const UPLINK_CODES_FILE = envValue('UPLINK_CODES_FILE', '');
// Optional list of public MeshCore routing-scope names (ported from upstream v1.4.0, JSON
// here). Blank disables name matching; a configured file that is missing or invalid fails
// startup. Display only: recognition never changes scoring, observer selection or the map.
const MESHCORE_REGION_SCOPES_FILE = envValue('MESHCORE_REGION_SCOPES_FILE', '');
// 1.4.0: a comma-separated list of trees (California, then Nevada), each relative to the app.
const meshcoreScopes = loadMeshcoreScopes(scopeFilePaths(MESHCORE_REGION_SCOPES_FILE).map(resolveAppPath));
// Passive per-repeater scope evidence (bayarea.18, lib/scope-evidence.js): advert default
// scopes and repeaters in scoped flood paths. Defaults to a file beside the activity file.
const MESHCORE_SCOPE_EVIDENCE_FILE_PATH = resolveAppPath(envValue(
  'MESHCORE_SCOPE_EVIDENCE_FILE',
  path.join(path.dirname(OBSERVER_ACTIVITY_FILE_PATH), 'meshcore-scope-evidence.json'),
));
const scopeEvidence = createScopeEvidence();
function loadScopeEvidenceFile() {
  try {
    if (fs.existsSync(MESHCORE_SCOPE_EVIDENCE_FILE_PATH)) {
      scopeEvidence.restore(JSON.parse(fs.readFileSync(MESHCORE_SCOPE_EVIDENCE_FILE_PATH, 'utf8')));
      return;
    }
  } catch (error) {
    console.warn(`[scopes] ignoring unreadable ${MESHCORE_SCOPE_EVIDENCE_FILE_PATH}: ${error.message}`);
  }
  scopeEvidence.restore(null);
}
loadScopeEvidenceFile();
const REGION_FALLBACK = envValue('REGION_FALLBACK', '').trim().toLowerCase();
const REGION_NAME_PROPERTY = envValue('REGION_NAME_PROPERTY', 'name');
const REGION_GROUP_PROPERTY = envValue('REGION_GROUP_PROPERTY', 'group');
// Optional level above the group (bayarea.21): "Bay Area" over San Francisco,
// Peninsula, South Bay, East Bay and North Bay. Not `parent`, which the group
// lookup below already accepts as a fallback name for the group itself.
const REGION_PARENT_PROPERTY = envValue('REGION_PARENT_PROPERTY', 'parentRegion');
const RESULTS_FILE = envValue('RESULTS_FILE', path.join('data', 'session-results.json'));
const RESULTS_FILE_PATH = resolveAppPath(RESULTS_FILE);
const RESULTS_WRITE_DELAY_MS = 250;
const SNAPSHOT_MIN_INTERVAL_MS = 1000;
const FILE_WRITE_RETRY_MS = 10 * 1000;
const APP_TITLE = envValue('APP_TITLE', 'Mesh Health Check');
const APP_EYEBROW = envValue('APP_EYEBROW', 'MeshCore Observer Coverage');
const APP_HEADLINE = envValue('APP_HEADLINE', 'Check your mesh reach.');
const APP_DESCRIPTION = envValue(
  'APP_DESCRIPTION',
  'Generate a test code, send it to the configured channel, and watch observer coverage build in real time.',
);
const SITE_URL = normalizeSiteUrl(envValue('SITE_URL', ''));
const CORESCOPE_URL = normalizeSiteUrl(envValue('CORESCOPE_URL', ''));
const DISTANCE_UNIT = normalizeDistanceUnit(envValue('DISTANCE_UNIT', 'mi'));
// The installed app's name, on the home screen and in the app switcher.
const PWA_APP_NAME = 'Bay Area Mesh Health Check';
// Footer links. Source and changes point at this fork; Based on credits upstream
// (MIT, yellowcooln and contributors), which this fork branched from at v1.3.7.
// Public face is the GitHub mirror; changes are made on GitLab and pushed there.
const REPO_URL = 'https://github.com/tmcgee/bayarea-mesh-health-check';
const CHANGES_URL = `${REPO_URL}/blob/main/CHANGES.md`;
// 'expected' plots only the scoring target set (upstream default); 'directory'
// plots every observer that has coordinates, which is what the coverage map is
// usually read as meaning.
const MAP_OBSERVER_SCOPE = envValue('MAP_OBSERVER_SCOPE', 'expected').trim().toLowerCase() === 'directory'
  ? 'directory'
  : 'expected';
// Upstream v1.3.8 named this CARTO_BASEMAP_KEY. CARTO_API_KEY was the name this
// fork shipped first and is still accepted so existing .env files keep working.
const CARTO_BASEMAP_KEY = envValue('CARTO_BASEMAP_KEY', '') || envValue('CARTO_API_KEY', '');
const MAP_TILE_DARK_URL = envValue('MAP_TILE_DARK_URL', '');
const MAP_TILE_LIGHT_URL = envValue('MAP_TILE_LIGHT_URL', '');
const OSM_TILE_URL = 'https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png';

// CARTO raster basemaps require a free API key; keyless tiles are served but
// stamped with an "API KEY REQUIRED" watermark. https://carto.com/basemaps/apikey/
function cartoTileUrl(style) {
  const base = `https://{s}.basemaps.cartocdn.com/rastertiles/${style}/{z}/{x}/{y}{r}.png`;
  return CARTO_BASEMAP_KEY ? `${base}?key=${encodeURIComponent(CARTO_BASEMAP_KEY)}` : base;
}

const OSM_ATTRIBUTION = '&copy; OpenStreetMap contributors';
const CARTO_ATTRIBUTION = '&copy; OpenStreetMap contributors &copy; CARTO';

function mapTileConfig() {
  // Without a key CARTO serves a watermarked tile, so fall back to OSM in both
  // themes rather than requesting one (upstream v1.3.8 behaviour).
  const darkTileUrl = MAP_TILE_DARK_URL
    || (CARTO_BASEMAP_KEY ? cartoTileUrl('dark_all') : OSM_TILE_URL);
  const lightTileUrl = MAP_TILE_LIGHT_URL
    || (CARTO_BASEMAP_KEY ? cartoTileUrl('light_all') : OSM_TILE_URL);
  const attributionFor = (url) => (url.includes('cartocdn.com') ? CARTO_ATTRIBUTION : OSM_ATTRIBUTION);
  return {
    darkTileUrl,
    lightTileUrl,
    darkAttribution: attributionFor(darkTileUrl),
    lightAttribution: attributionFor(lightTileUrl),
    cartoBasemapKey: CARTO_BASEMAP_KEY,
    darkBasemapAvailable: Boolean(CARTO_BASEMAP_KEY),
    cartoKeyConfigured: Boolean(CARTO_BASEMAP_KEY),
  };
}

const EXTERNAL_LINK_URL = normalizeSiteUrl(envValue('EXTERNAL_LINK_URL', ''));
const EXTERNAL_LINK_LABEL = envValue('EXTERNAL_LINK_LABEL', '');
// Explainer video: a text link in Three Easy Steps on the app page and under
// the header on the share page, opening the video in a new tab. Hidden when
// blank. The wording is in the HTML, so each page can word it differently.
const EXPLAINER_VIDEO_URL = normalizeLinkUrl(envValue('EXPLAINER_VIDEO_URL', ''));
const DASH_BROKER_HOST = envValue('DASH_BROKER_HOST', '');
// The relay's /health address (1.6.0). Blank: no feed tracking at all, and every
// score is worked out as in 1.5.2.
const FEED_HEALTH_URL = normalizeLinkUrl(envValue('FEED_HEALTH_URL', ''));
// Public names for the feeds, on top of the built-in GoMesh and SacMesh.
const FEED_LABELS = parseFeedLabels(envValue('FEED_LABELS', ''));
const FEED_HEALTH_POLL_MS = 5000;
const FEED_HEALTH_TIMEOUT_MS = 4000;
// A feed down at any time this close to the first receipt was down for the check.
const FEED_WINDOW_MS = 30 * 1000;
// How long an observer counts as carried by a feed after that feed last delivered it.
const FEED_MEMORY_MS = 24 * 60 * 60 * 1000;
const APP_TITLE_OVERRIDE = envValue('APP_TITLE', '');
const TRUST_PROXY = normalizeTrustProxy(envValue('TRUST_PROXY', '1'));
const TURNSTILE_SITE_KEY = envValue('TURNSTILE_SITE_KEY', '');
const TURNSTILE_SECRET_KEY = envValue('TURNSTILE_SECRET_KEY', '');
const TURNSTILE_ENABLED = envBool(
  'TURNSTILE_ENABLED',
  Boolean(TURNSTILE_SITE_KEY && TURNSTILE_SECRET_KEY),
);
const TURNSTILE_API_URL = envValue(
  'TURNSTILE_API_URL',
  'https://challenges.cloudflare.com/turnstile/v0/siteverify',
);
const TURNSTILE_COOKIE_NAME = envValue(
  'TURNSTILE_COOKIE_NAME',
  'mesh_health_turnstile',
);
const TURNSTILE_TOKEN_TTL_SECONDS = Math.max(
  300,
  envNumber('TURNSTILE_TOKEN_TTL_SECONDS', 86400),
);
const TURNSTILE_BOT_BYPASS = envBool('TURNSTILE_BOT_BYPASS', true);
const TURNSTILE_BOT_ALLOWLIST = dedupe(
  (
    envValue(
      'TURNSTILE_BOT_ALLOWLIST',
      'discordbot,twitterbot,slackbot,facebookexternalhit,linkedinbot,telegrambot,whatsapp',
    )
  )
    .split(',')
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean),
);
const TURNSTILE_VERIFY_RATE_WINDOW_MS = Math.max(
  60,
  envNumber('TURNSTILE_VERIFY_RATE_WINDOW_SECONDS', 600),
) * 1000;
const TURNSTILE_VERIFY_RATE_MAX = Math.max(
  1,
  envNumber('TURNSTILE_VERIFY_RATE_MAX', 10),
);
const SESSION_RATE_WINDOW_MS = Math.max(
  60,
  envNumber('SESSION_RATE_WINDOW_SECONDS', 600),
) * 1000;
const SESSION_RATE_MAX = Math.max(
  1,
  envNumber('SESSION_RATE_MAX', 30),
);
const OBSERVER_ACTIVE_WINDOW_MS = Math.max(
  60,
  envNumber('OBSERVER_ACTIVE_WINDOW_SECONDS', 900),
) * 1000;
const OBSERVER_TOP_WINDOW_DAYS = Math.max(
  1,
  Math.round(envNumber('OBSERVER_TOP_WINDOW_DAYS', 7)),
);
const OBSERVER_TOP_COUNT = Math.max(
  1,
  Math.round(envNumber('OBSERVER_TOP_COUNT', 10)),
);
// 'top-window' is the upstream behaviour: the default scoring target is the
// busiest OBSERVER_TOP_COUNT observers over OBSERVER_TOP_WINDOW_DAYS. 'active'
// makes it every scoring-eligible observer that reported inside the active
// window instead, which is the honest reachable audience once the eligible pool
// is comfortably larger than OBSERVER_TOP_COUNT.
const OBSERVER_TARGET_MODE = envValue('OBSERVER_TARGET_MODE', 'top-window')
  .trim()
  .toLowerCase() === 'active'
  ? 'active'
  : 'top-window';
// A percentage over a denominator of one or two is not a health score, it is a
// coin flip wearing a grade. Below this many observers in the scoring set the
// raw count is still reported but the percentage and the label are withheld.
// After a gap with no packets at all (a restart, a broker outage, a sleeping
// host) the live list refills as observers report again. Measured on the
// SacMesh feed: about 60% back after 15s, 90% after 60s, 95% after 120s. A
// code made during the gap is scored against the list taken this long after
// packets resumed.
const OBSERVER_LIVE_LIST_SETTLE_MS = Math.max(
  0,
  envNumber('OBSERVER_LIVE_LIST_SETTLE_SECONDS', 120),
) * 1000;
const OBSERVER_MIN_SCORING_SET = Math.max(
  1,
  Math.round(envNumber('OBSERVER_MIN_SCORING_SET', 3)),
);
const OBSERVER_HASH_DISPLAY_BYTES = Math.max(
  1,
  Math.min(3, Math.round(envNumber('OBSERVER_HASH_DISPLAY_BYTES', 1))),
);
const OBSERVER_RETENTION_SECONDS = envNumber('OBSERVER_RETENTION_SECONDS', 14400);
const OBSERVER_RETENTION_MS = OBSERVER_RETENTION_SECONDS <= 0
  ? 0
  : Math.max(300, OBSERVER_RETENTION_SECONDS) * 1000;
const SESSION_TTL_MS = Math.max(60, envNumber('SESSION_TTL_SECONDS', 600)) * 1000;
const RESULT_RETENTION_MS = Math.max(
  SESSION_TTL_MS / 1000,
  envNumber('RESULT_RETENTION_SECONDS', 604800),
) * 1000;
// Share links that outlast RESULT_RETENTION_SECONDS. Blank URL or token: they don't.
const RESULTS_STORE_URL = envValue('RESULTS_STORE_URL', '');
const RESULTS_STORE_TOKEN = envValue('RESULTS_STORE_TOKEN', '');
const SAVED_RESULTS_MS = Math.max(
  RESULT_RETENTION_MS / 86400000,
  envNumber('SAVED_RESULTS_DAYS', 365),
) * 86400000;
const savedResults = createSavedResults({
  url: RESULTS_STORE_URL,
  token: RESULTS_STORE_TOKEN,
  onError: (error) => logger.warn(`Saved results: could not read a result (${error.message})`),
});
const SESSION_HASH_ALIAS_WINDOW_MS = Math.max(
  5,
  envNumber('SESSION_HASH_ALIAS_WINDOW_SECONDS', 180),
) * 1000;
const MAX_USES_PER_CODE = Math.max(1, envNumber('MAX_USES_PER_CODE', 3));
// A bridge re-sends a channel message under a marked sender name ("↔ name"),
// which gives the copy a new packet hash. These markers are stripped before
// senders are compared, so the copy counts as the same send.
const BRIDGE_SENDER_MARKERS = (envValue('BRIDGE_SENDER_MARKERS', '') ? envList('BRIDGE_SENDER_MARKERS') : ['↔'])
  .filter(Boolean);
// Copies of one send are few; this only bounds a misbehaving bridge loop.
const MAX_HASHES_PER_SEND = 16;
// Path hops (hex prefixes) of known bridge nodes: the far-side node that re-sends
// the copy (BD6E, 💧Bridge-sacmesh.org, for the Sacramento bridge). A bridged copy
// keeps the original path and continues it on the far side, so the leg arriving
// at the bridge node, from whichever repeater the near side heard last, is the
// bridge, not a radio hop. Empty: bridged receipts are still labelled, but their
// distance is not estimated because the bridge leg cannot be found.
const BRIDGE_NODE_PREFIXES = envList('BRIDGE_NODE_PREFIXES')
  .map((value) => normalizeHex(value).toUpperCase())
  .filter((value) => value.length >= 2);
// Distinct deliveries remembered per receipt, keyed by the raw packet bytes, so an
// exact repeat (the same packet reported twice, by a relay or by two brokers)
// changes nothing. A copy over another path or under another scope differs in its
// bytes and is still a separate hearing.
const MAX_DELIVERIES_PER_RECEIPT = 32;
const KNOWN_OBSERVERS = dedupe(envList('KNOWN_OBSERVERS').map(normalizeKey));

const channelsConfig = readStructuredFile(
  envValue('CHANNELS_FILE', ''),
);
const channelHashToInfo = new Map();

if (channelsConfig && Array.isArray(channelsConfig.channels)) {
  for (const entry of channelsConfig.channels) {
    if (!entry || typeof entry !== 'object') {
      continue;
    }
    const secret = normalizeHex(entry.secret);
    const hashOverride = normalizeHex(entry.hash);
    const name = String(entry.name || entry.label || '').trim();
    let channelHash = '';
    if (secret) {
      channelHash = calculateChannelHash(secret);
    } else if (hashOverride) {
      channelHash = hashOverride;
    }
    if (!channelHash) {
      continue;
    }
    channelHashToInfo.set(channelHash, {
      hash: channelHash,
      name,
      secret,
    });
  }
}

const envTestChannelSecret = normalizeHex(envValue('TEST_CHANNEL_SECRET', ''));
const testChannelName = envValue('TEST_CHANNEL_NAME', 'health-check').toLowerCase();

// The companion app imports a channel from meshcore://channel/add?name=&secret=
// (docs.meshcore.io/qr_codes). A hashtag channel's key is not random - it is
// sha256("#name") truncated to 16 bytes - so when TEST_CHANNEL_SECRET is left
// blank, as it should be for a hashtag channel, derive the same key the app
// would rather than shipping a QR that cannot be scanned.
const testChannelLabel = `#${testChannelName}`;
const testChannelInviteSecret = envTestChannelSecret
  || createHash('sha256').update(testChannelLabel).digest('hex').slice(0, 32);
const testChannelInviteUri =
  `meshcore://channel/add?name=${encodeURIComponent(testChannelLabel)}`
  + `&secret=${testChannelInviteSecret}`;
const testChannelQrSvg = (() => {
  try {
    const qr = qrcode(0, 'M');
    qr.addData(testChannelInviteUri);
    qr.make();
    // The generated tag carries its own white background rect, so it stays
    // scannable on the dark theme without a wrapper.
    return qr.createSvgTag({ cellSize: 4, margin: 2, scalable: true });
  } catch (error) {
    log('warn', `[qr] could not encode channel invite: ${error.message}`);
    return '';
  }
})();
let testChannelHash = envValue('TEST_CHANNEL_HASH', '').toLowerCase();
if (envTestChannelSecret) {
  const derivedHash = calculateChannelHash(envTestChannelSecret);
  if (derivedHash) {
    testChannelHash = testChannelHash || derivedHash;
    channelHashToInfo.set(derivedHash, {
      hash: derivedHash,
      name: testChannelName,
      secret: envTestChannelSecret,
    });
  }
}
if (!testChannelHash) {
  for (const info of channelHashToInfo.values()) {
    if (String(info.name || '').trim().toLowerCase() === testChannelName) {
      testChannelHash = info.hash;
      break;
    }
  }
}

// Regional test channels (bayarea.19, lib/regional-test-channels.js): #<region>-<name>
// for every scope name, e.g. #slo-healthcheck. #healthcheck stays the promoted channel.
// Off with REGIONAL_TEST_CHANNELS=false, and off whenever scope names are not loaded.
const REGIONAL_TEST_CHANNELS = envBool('REGIONAL_TEST_CHANNELS', true);
const regionalChannels = buildRegionalChannels(
  REGIONAL_TEST_CHANNELS && meshcoreScopes.enabled ? meshcoreScopes.regions : [],
  testChannelName,
);
// Kept out of channelHashToInfo: a shared hash byte must never hand the primary
// channel's fallback decoder a regional key. The channel name comes from the decode.

function isPrimaryTestChannel(channelHash) {
  return shouldDecodeChannel(testChannelHash, channelHash);
}

function isAcceptedTestChannel(channelHash) {
  return isPrimaryTestChannel(channelHash)
    || regionalChannels.byHash.has(String(channelHash || '').toLowerCase());
}

function intendedScopeForChannel(channelName) {
  return regionalChannels.byName.get(String(channelName || '').toLowerCase())?.scope || null;
}

// MAC first: it is cheap, and it is what settles names that share a hash byte.
function decodeRegionalGroupText(packetBytes) {
  const group = parseGroupTextPayload(packetBytes);
  if (!group) return null;
  for (const entry of regionalChannels.byHash.get(group.channelHash) || []) {
    if (!hasValidGroupTextMac(entry.hmacKey, group.macBytes, group.encryptedBytes)) continue;
    const decoded = evaluateDecodedGroupText(decryptAesEcbTruncated(entry.aesKey, group.encryptedBytes));
    if (decoded) {
      return {
        channelHash: group.channelHash,
        channelName: entry.name,
        sender: decoded.sender,
        message: decoded.message,
        timestamp: decoded.timestamp,
        macValid: true,
      };
    }
  }
  return null;
}

function buildDecoderKeyCandidate(secretHex, channelHash = '') {
  const normalizedSecret = normalizeHex(secretHex);
  if (!normalizedSecret) {
    return null;
  }
  const secretBytes = Buffer.from(normalizedSecret, 'hex');
  if (secretBytes.length < 16) {
    return null;
  }
  const aesKey = secretBytes.subarray(0, 16);
  const hmacKey = Buffer.alloc(32);
  secretBytes.copy(hmacKey, 0, 0, Math.min(secretBytes.length, 32));
  return {
    secretHex: normalizedSecret,
    channelHash: String(channelHash || '').trim().toLowerCase(),
    aesKey,
    hmacKey,
  };
}

const decoderKeyCandidates = (() => {
  if (envTestChannelSecret) {
    const candidate = buildDecoderKeyCandidate(envTestChannelSecret, testChannelHash);
    if (candidate) {
      return [candidate];
    }
  }
  const fallback = testChannelHash ? channelHashToInfo.get(testChannelHash) : null;
  if (fallback?.secret) {
    const candidate = buildDecoderKeyCandidate(fallback.secret, testChannelHash);
    if (candidate) {
      return [candidate];
    }
  }
  return [];
})();

const meshPacketDecoderKeyStore = envTestChannelSecret
  ? MeshCorePacketDecoder.createKeyStore({
      channelSecrets: [envTestChannelSecret],
    })
  : null;

// ─── Region detection ─────────────────────────────────────────────────────────

function pointInRing(px, py, ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i];
    const [xj, yj] = ring[j];
    if ((yi > py) !== (yj > py) && px < ((xj - xi) * (py - yi)) / (yj - yi) + xi) {
      inside = !inside;
    }
  }
  return inside;
}

function pointInPolygonCoords(lon, lat, rings) {
  if (!pointInRing(lon, lat, rings[0])) return false;
  for (let i = 1; i < rings.length; i++) {
    if (pointInRing(lon, lat, rings[i])) return false; // inside a hole
  }
  return true;
}

function pointInFeature(lon, lat, geometry) {
  if (geometry.type === 'Polygon') {
    return pointInPolygonCoords(lon, lat, geometry.coordinates);
  }
  if (geometry.type === 'MultiPolygon') {
    return geometry.coordinates.some((poly) => pointInPolygonCoords(lon, lat, poly));
  }
  return false;
}

function expandBounds(bounds, coordinate) {
  if (!Array.isArray(coordinate) || coordinate.length < 2) {
    return bounds;
  }
  const [lon, lat] = coordinate;
  if (!Number.isFinite(lon) || !Number.isFinite(lat)) {
    return bounds;
  }
  if (!bounds) {
    return [lon, lat, lon, lat];
  }
  bounds[0] = Math.min(bounds[0], lon);
  bounds[1] = Math.min(bounds[1], lat);
  bounds[2] = Math.max(bounds[2], lon);
  bounds[3] = Math.max(bounds[3], lat);
  return bounds;
}

function geometryBounds(geometry) {
  if (!geometry) {
    return null;
  }
  let bounds = null;
  if (geometry.type === 'Polygon') {
    for (const ring of geometry.coordinates || []) {
      for (const coordinate of ring || []) {
        bounds = expandBounds(bounds, coordinate);
      }
    }
  } else if (geometry.type === 'MultiPolygon') {
    for (const polygon of geometry.coordinates || []) {
      for (const ring of polygon || []) {
        for (const coordinate of ring || []) {
          bounds = expandBounds(bounds, coordinate);
        }
      }
    }
  }
  return bounds;
}

function pointInBounds(lon, lat, bounds) {
  return Array.isArray(bounds)
    && lon >= bounds[0]
    && lat >= bounds[1]
    && lon <= bounds[2]
    && lat <= bounds[3];
}

function regionProperty(properties, names = []) {
  for (const name of names) {
    const value = properties?.[name];
    if (typeof value === 'string' && value.trim()) {
      return value.trim();
    }
  }
  return '';
}

function loadRegionBoundaries() {
  if (!REGIONS_FILE) return [];
  const filePath = resolveAppPath(REGIONS_FILE);
  let raw;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch {
    logger.warn(`[regions] could not read ${filePath} — region detection disabled`);
    return [];
  }
  let geojson;
  try {
    geojson = JSON.parse(raw);
  } catch {
    logger.warn('[regions] regions file contains invalid JSON — region detection disabled');
    return [];
  }
  if (geojson.type !== 'FeatureCollection' || !Array.isArray(geojson.features)) {
    logger.warn('[regions] regions file is not a GeoJSON FeatureCollection — region detection disabled');
    return [];
  }
  const boundaries = geojson.features.map((feature) => {
    const properties = feature?.properties || {};
    const type = feature?.geometry?.type;
    const name = regionProperty(properties, [
      REGION_NAME_PROPERTY,
      'name',
      'NAME',
      'name_en',
      'NAME_2',
      'NAME_1',
      'region',
      'subregion',
    ]);
    const group = regionProperty(properties, [
      REGION_GROUP_PROPERTY,
      'group',
      'parent',
      'regionGroup',
      'region_group',
    ]);
    const parentRegion = REGION_PARENT_PROPERTY
      ? regionProperty(properties, [REGION_PARENT_PROPERTY])
      : '';
    return {
      name,
      group,
      parentRegion: group && parentRegion && parentRegion !== group ? parentRegion : '',
      geometry: feature?.geometry || null,
      type,
      bounds: geometryBounds(feature?.geometry || null),
    };
  }).filter((entry) => entry.name && (entry.type === 'Polygon' || entry.type === 'MultiPolygon'));
  logger.info(`[regions] loaded ${boundaries.length} region boundaries from ${REGIONS_FILE}`);
  return boundaries;
}

// One model for both inputs: places with codes, parents, paths and geometry
// (lib/region-places.js). A tree setup that fails to load disables region detection
// with a warning, as a bad REGIONS_FILE always has (design §5.9); the check scripts
// catch it before release.
function loadRegionModel() {
  if (REGION_SHAPES_DIR) {
    if (REGIONS_FILE) {
      logger.warn('[regions] REGION_SHAPES_DIR is set, so REGIONS_FILE is ignored');
    }
    if (!meshcoreScopes.enabled) {
      logger.warn('[regions] REGION_SHAPES_DIR needs MESHCORE_REGION_SCOPES_FILE - region detection disabled');
      return null;
    }
    try {
      const library = loadShapeLibrary(resolveAppPath(REGION_SHAPES_DIR));
      const { overrides, sha256 } = loadOverrides(REGION_OVERRIDES_FILE ? resolveAppPath(REGION_OVERRIDES_FILE) : '');
      const resolved = resolvePlaces(meshcoreScopes.trees, library, overrides);
      logger.info(`[regions] shapes ${REGION_SHAPES_DIR} (manifest sha256 ${library.manifestSha256.slice(0, 12)}, ${library.shapes.size} shapes)`);
      if (REGION_OVERRIDES_FILE) {
        logger.info(`[regions] overrides ${REGION_OVERRIDES_FILE} (sha256 ${sha256 ? sha256.slice(0, 12) : 'none'})`);
      }
      if (overrides.coverage.length) logger.info(`[regions] override coverage: ${overrides.coverage.join(', ')}`);
      if (overrides.exclude.length) logger.info(`[regions] override exclude: ${overrides.exclude.join(', ')}`);
      for (const [code, ids] of Object.entries(overrides.shapes)) logger.info(`[regions] override shapes ${code}: ${ids.join(', ')}`);
      for (const [code, name] of Object.entries(overrides.names)) logger.info(`[regions] override name ${code}: ${name}`);
      if (overrides.order.length) logger.info(`[regions] override order: ${overrides.order.join(', ')}`);
      if (overrides.expand.length) logger.info(`[regions] override expand: ${overrides.expand.join(', ')}`);
      for (const [from, to] of Object.entries(overrides.renamed)) logger.info(`[regions] override renamed ${from} -> ${to}`);
      for (const problem of resolved.problems) logger.warn(`[regions] ${problem}`);
      logger.info(`[regions] ${resolved.summary}; ${resolved.candidates.length} covered`);
      return { ...resolved, mode: 'tree' };
    } catch (error) {
      logger.warn(`[regions] ${error.message} - region detection disabled`);
      return null;
    }
  }
  const boundaries = loadRegionBoundaries();
  return boundaries.length ? { ...resolveFlatBoundaries(boundaries), mode: 'file' } : null;
}

const regionModel = loadRegionModel();
const REGIONS_ENABLED = Boolean(regionModel?.candidates.length);

function placeEntry(code) {
  return regionModel?.byCode.get(code) || null;
}

function placePathFor(code) {
  return placeEntry(code)?.path || [];
}

// Place -> MeshCore routing scope, for the regional channel suggestion after the
// browser picks a place (1.1.0). From a tree, the code is the scope. From a flat file,
// the scope file's own county outlines (scopeForSubregion). Display only.
function loadPlaceScopes() {
  const scopes = new Map();
  if (!regionModel || !meshcoreScopes.enabled) return scopes;
  const known = new Set(meshcoreScopes.regions);
  for (const entry of regionModel.places) {
    const scope = regionModel.mode === 'tree'
      ? (known.has(`#${entry.code}`) ? `#${entry.code}` : null)
      : (entry.children.length ? null : scopeForSubregion(meshcoreScopes, entry.name));
    if (scope) scopes.set(entry.code, scope.replace(/^#/, ''));
  }
  logger.info(`[regions] ${scopes.size} of ${regionModel.places.length} places have a MeshCore scope`);
  return scopes;
}

const placeScopes = loadPlaceScopes();

// Outline geometry served to the map and the locator (1.2.0): one outline per
// place with observers, plus its observer-less children (regionOutlineCollection).
// Coordinates are rounded to four decimals (~11 m), as the 1.1.0 locator was:
// finer than the 50 m simplification, so rounding adds nothing visible. This
// copy is for drawing and the client-side locator only - deriveRegionInfo()
// keeps using the unrounded library geometry.
const REGION_GEOMETRY_DECIMALS = 4;

// A dissolved ring smaller than this fraction of its group's total ring area is
// discarded as an artifact. Adjacent subregions in a group share a border, but
// the shared vertices only cancel where both files agree exactly; along water
// boundaries they often disagree slightly and leave a tiny closed sliver. In
// the bundled Bay Area file the real rings are 235 km^2 and up while every
// sliver is under 0.12 km^2, so the gap this has to straddle is four orders of
// magnitude wide. The test is relative, not absolute, so it holds for a file
// whose groups are towns rather than counties.
const REGION_SLIVER_AREA_FRACTION = 1e-4;

function roundCoordinates(value) {
  if (Array.isArray(value)) {
    return value.map(roundCoordinates);
  }
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return value;
  }
  return Number(value.toFixed(REGION_GEOMETRY_DECIMALS));
}

function boundaryRings(geometry) {
  if (!geometry) {
    return [];
  }
  if (geometry.type === 'Polygon') {
    return geometry.coordinates.filter(Array.isArray);
  }
  if (geometry.type === 'MultiPolygon') {
    return geometry.coordinates.flat().filter(Array.isArray);
  }
  return [];
}

// Shoelace area in square degrees. Only ever compared against other rings from
// the same group, so leaving it unprojected is fine.
function ringArea(ring) {
  let sum = 0;
  for (let i = 0; i < ring.length - 1; i += 1) {
    sum += (ring[i][0] * ring[i + 1][1]) - (ring[i + 1][0] * ring[i][1]);
  }
  return Math.abs(sum) / 2;
}

// Merges several subregion polygons into the outline of the region they form, by
// dropping every border segment that two of them walk in opposite directions
// and stitching what is left back into closed rings. This is a topological
// dissolve: it only ever deletes and reconnects existing vertices, so it needs
// no geometry library and cannot invent coordinates. It relies on neighbours
// sharing exact vertices and winding the same way, which the bundled county
// file does (17,524 of its 22,996 segments cancel this way);
// test/region-outline.test.js fails if a boundary edit breaks that.
function dissolveRings(rings) {
  const pointKey = (point) => `${point[0]},${point[1]}`;
  const counts = new Map();
  const points = new Map();
  rings.forEach((ring) => {
    for (let i = 0; i < ring.length - 1; i += 1) {
      const from = pointKey(ring[i]);
      const to = pointKey(ring[i + 1]);
      if (from === to) {
        continue;
      }
      points.set(from, ring[i]);
      points.set(to, ring[i + 1]);
      const edge = `${from}>${to}`;
      counts.set(edge, (counts.get(edge) || 0) + 1);
    }
  });
  const outgoing = new Map();
  counts.forEach((count, edge) => {
    const [from, to] = edge.split('>');
    if (counts.has(`${to}>${from}`)) {
      return;
    }
    if (!outgoing.has(from)) {
      outgoing.set(from, []);
    }
    const targets = outgoing.get(from);
    for (let i = 0; i < count; i += 1) {
      targets.push(to);
    }
  });
  const stitched = [];
  outgoing.forEach((_targets, start) => {
    while (outgoing.get(start)?.length) {
      const ring = [points.get(start)];
      let cursor = start;
      for (;;) {
        const targets = outgoing.get(cursor);
        if (!targets?.length) {
          break;
        }
        cursor = targets.pop();
        ring.push(points.get(cursor));
        if (cursor === start) {
          break;
        }
      }
      // An unclosed chain means the inputs did not share vertices cleanly.
      // Dropping it would silently lose part of the outline, so the caller
      // falls back to the undissolved geometry instead.
      if (ring.length < 4 || pointKey(ring[0]) !== pointKey(ring[ring.length - 1])) {
        stitched.length = 0;
        return;
      }
      stitched.push(ring);
    }
  });
  if (!stitched.length) {
    return null;
  }
  const total = stitched.reduce((sum, ring) => sum + ringArea(ring), 0);
  const kept = stitched.filter((ring) => ringArea(ring) >= total * REGION_SLIVER_AREA_FRACTION);
  return kept.length ? kept : null;
}

// The map layer never fills these shapes, so a ring that was a hole in the input
// draws the same whether it is nested or promoted to its own polygon. That lets the
// dissolved output (placeOutlineGeometry) skip ring classification entirely.

// Outlines for the map and for the browser's location opt-in (1.1.0), one per place
// that holds observers, at every depth: the client draws the level below the current
// selection and locates a point in the deepest place it falls in, so the coordinates
// never reach the server. A place qualifies as soon as anything under it has an
// observer, and then the whole place is outlined, including parts with none, because
// the outline describes the place, not the coverage inside it.
//
// Each place is dissolved first (dissolveRings needs the exact shared vertices),
// then every outline is thinned together (lib/outline-simplify.js), so a border
// two outlines share - two neighbours, or a parent and its child - is the same
// thinned line in both, at either detail level.
//
// Two detail levels (1.2.0). Full, ~50 m as the 1.1.0 locator, is what the
// locator and zoomed-in map use. Coarse, ~400 m, is what the map loads first:
// at the zooms that show a whole region a screen pixel is 500 m or more, so it
// draws the same and is about a quarter of the size.
const REGION_OUTLINE_TOLERANCE = 0.0005; // degrees, ~50 m
const REGION_OUTLINE_COARSE_TOLERANCE = 0.004; // degrees, ~350-450 m

let regionOutlineCache = { key: '', payload: null };

function placeOutlineGeometry(code) {
  const polygons = placeOutlinePolygons(regionModel, code);
  const rings = polygons.flatMap((rings) => rings);
  if (polygons.length <= 1 || rings.length <= 1) {
    return polygons;
  }
  const dissolved = dissolveRings(rings);
  if (!dissolved) {
    logger.warn(`[regions] could not dissolve ${code} into one outline; drawing its parts separately`);
    return rings.map((ring) => [ring]);
  }
  return dissolved.map((ring) => [ring]);
}

function regionOutlineCollection(tree) {
  const nodes = Array.isArray(tree) ? tree : [];
  const key = nodes.map((node) => node.code).join('|');
  if (regionOutlineCache.key === key && regionOutlineCache.payload) {
    return regionOutlineCache.payload;
  }
  // Children of a place with observers are sent even when they have none
  // (empty: true): the map outlines them in gray under a selected parent, and
  // the locator can say "No observers in Lake County yet" instead of only naming
  // the parent. Nothing deeper and nothing at the top level, as in 1.1.0.
  const inTree = new Set(nodes.map((node) => node.code));
  const empties = [];
  for (const node of nodes) {
    for (const code of regionModel?.byCode.get(node.code)?.children || []) {
      const entry = regionModel.byCode.get(code);
      if (inTree.has(code) || !entry?.covered || !entry.polygons.length) continue;
      inTree.add(code);
      empties.push({ code, name: entry.name, parent: node.code, depth: node.depth + 1, empty: true });
    }
  }
  const places = [...nodes, ...empties];
  const dissolved = places.map((node) => placeOutlineGeometry(node.code));
  const level = (tolerance) => {
    const thinned = simplifySharedOutlines(dissolved, tolerance);
    const features = places.map((node, index) => {
      const scope = placeScopes.get(node.code);
      return {
        type: 'Feature',
        properties: {
          code: node.code,
          name: node.name,
          parent: node.parent,
          depth: node.depth,
          ...(node.empty ? { empty: true } : {}),
          ...(scope ? { scope } : {}),
        },
        geometry: { type: 'MultiPolygon', coordinates: roundCoordinates(thinned[index]) },
      };
    }).filter((feature) => feature.geometry.coordinates.length > 0);
    return { type: 'FeatureCollection', features };
  };
  const payload = level(REGION_OUTLINE_TOLERANCE);
  Object.defineProperty(payload, 'coarse', { value: level(REGION_OUTLINE_COARSE_TOLERANCE), enumerable: false });
  regionOutlineCache = { key, payload };
  return payload;
}

// When true, a coordinate that falls outside every region boundary is ignored.
// mqtt.gomesh.dev carries observers well outside the Bay Area (an Orlando
// cluster, a Philadelphia repeater), and their adverts otherwise stretch the
// coverage map and its bounds across the continent.
const REQUIRE_REGION_MATCH = envBool('REQUIRE_REGION_MATCH', false);

// The deepest covered place containing the point (lib/region-places.js assignPlace).
function deriveRegionInfo(lat, lon) {
  if (lat == null || lon == null || !REGIONS_ENABLED) {
    return { place: null };
  }
  return { place: assignPlace(regionModel, lon, lat)?.code || null };
}

// ---------- Uplink-code region classification ----------
// GoMesh publishes on meshcore/<CODE>/<pubkey>/<stream>, where <CODE> is the
// airport identifier of the uplink gateway's metro - not the node's own position.
// UPLINK_CODES_FILE lists the codes that belong here: "codes" are in-area and
// "extraReach" codes are shown but never scored. Once the file is loaded the
// list is the boundary for observers without a position: an observer is in
// area if its own coordinates fall inside the covered area, or if it has no such
// coordinates and uplinks through a listed code. An observer on any other code
// is out of area and excluded outright: no directory entry, no region
// hierarchy, no count, no receipt, no score. A record with no code yet (a
// repeater known from adverts) is not judged by code. The "outOfArea"
// block is an override that excludes a code even when the observer's own
// coordinates are inside. Unknown codes are logged once each and reported in
// observerStats.unknownUplinkCodes, so a new in-area metro surfaces and gets
// listed deliberately. Setting
// REGION_FALLBACK=uplink-code additionally lets a listed code stand in for the
// region *group* of an observer that never publishes coordinates. Those
// observers are ordinary scoring targets; the inferred group is used for
// grouping and filtering and for Regions Reached at region level, never for the map.
// Without a mapping file nothing is classified and behaviour matches upstream.

function normalizeUplinkCode(value) {
  const code = String(value || '').trim().toUpperCase();
  return /^[A-Z0-9]{3,4}$/.test(code) ? code : '';
}

function loadUplinkCodes() {
  const codes = new Map();
  const excluded = new Set();
  const extraReach = new Map();
  // Every code in the "codes" block belongs here, even one whose place does not
  // resolve: a bad place name loses the region hint, never the observers.
  const inArea = new Set();
  const radio = { reachableMHz: new Map(), toleranceMHz: 0.01 };
  if (!UPLINK_CODES_FILE) {
    return { codes, excluded, extraReach, inArea, radio };
  }
  const filePath = resolveAppPath(UPLINK_CODES_FILE);
  if (!fs.existsSync(filePath)) {
    logger.warn(`[regions] uplink code file not found: ${filePath}`);
    return { codes, excluded, extraReach, inArea, radio };
  }
  let parsed = null;
  try {
    parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (error) {
    logger.warn(`[regions] failed to parse ${filePath}: ${error.message}`);
    return { codes, excluded, extraReach, inArea, radio };
  }
  // The frequency rule (1.4.0): the radio frequencies a test can reach. An observer
  // reporting any other is outside radio reach (observerIsOffFrequency).
  if (parsed?.radio && typeof parsed.radio === 'object' && !Array.isArray(parsed.radio)) {
    const tolerance = Number(parsed.radio.toleranceMHz);
    if (Number.isFinite(tolerance) && tolerance >= 0 && tolerance <= 1) radio.toleranceMHz = tolerance;
    const table = parsed.radio.reachableMHz;
    if (table && typeof table === 'object' && !Array.isArray(table)) {
      for (const [rawMhz, label] of Object.entries(table)) {
        const mhz = parseRadioMhz(rawMhz);
        if (mhz == null) {
          logger.warn(`[regions] radio.reachableMHz entry ${rawMhz} is not a frequency; ignored`);
          continue;
        }
        radio.reachableMHz.set(mhz, String(label || '').trim());
      }
    }
  }
  if (parsed?.outOfArea && typeof parsed.outOfArea === 'object' && !Array.isArray(parsed.outOfArea)) {
    for (const rawCode of Object.keys(parsed.outOfArea)) {
      const code = normalizeUplinkCode(rawCode);
      if (code) {
        excluded.add(code);
      }
    }
  }
  // Extra reach: metros a test can reach by radio, but too rarely to expect.
  // Their observers are listed and their receipts shown, but they are never in
  // the scoring set. outOfArea wins over extraReach, and extraReach over codes.
  if (parsed?.extraReach && typeof parsed.extraReach === 'object' && !Array.isArray(parsed.extraReach)) {
    for (const [rawCode, rawValue] of Object.entries(parsed.extraReach)) {
      const code = normalizeUplinkCode(rawCode);
      if (!code) {
        continue;
      }
      if (excluded.has(code)) {
        logger.warn(`[regions] uplink code ${code} is in both outOfArea and extraReach; stays out of area`);
        continue;
      }
      const isObject = rawValue && typeof rawValue === 'object' && !Array.isArray(rawValue);
      const label = String((isObject ? rawValue.label : rawValue) || code).trim() || code;
      extraReach.set(code, { label });
    }
  }
  const table = parsed?.codes && typeof parsed.codes === 'object' ? parsed.codes : parsed;
  if (!table || typeof table !== 'object' || Array.isArray(table)) {
    return { codes, excluded, extraReach, inArea, radio };
  }
  // Version 2 names a place by code (`"place": "northbay"`); version 1 named a group
  // by display name (`"group": "North Bay"`), still read so an older file keeps working.
  const placeByName = new Map();
  for (const entry of regionModel?.places || []) {
    if (!placeByName.has(entry.name)) placeByName.set(entry.name, entry.code);
  }
  for (const [rawCode, rawValue] of Object.entries(table)) {
    const code = normalizeUplinkCode(rawCode);
    if (!code || excluded.has(code)) {
      continue;
    }
    if (extraReach.has(code)) {
      logger.warn(`[regions] uplink code ${code} is in both codes and extraReach; treated as extra reach`);
      continue;
    }
    inArea.add(code);
    const isObject = rawValue && typeof rawValue === 'object' && !Array.isArray(rawValue);
    const named = String((isObject ? rawValue.place : '') || '').trim();
    const group = String((typeof rawValue === 'string' ? rawValue : isObject ? rawValue.group : '') || '').trim();
    if (!named && !group) {
      continue;
    }
    // A code pointing at a place the regions do not define would create a phantom
    // chip that no located observer can ever join.
    const place = regionModel
      ? (named ? currentCode(regionModel, named) : placeByName.get(group) || '')
      : '';
    if (!place) {
      logger.warn(`[regions] uplink code ${code} maps to unknown place "${named || group}"; in area, no region hint`);
      continue;
    }
    codes.set(code, {
      place,
      label: String((isObject && rawValue.label) || code).trim() || code,
      confidence: String((isObject && rawValue.confidence) || 'observed').trim().toLowerCase(),
    });
  }
  return { codes, excluded, extraReach, inArea, radio };
}

const {
  codes: uplinkCodes,
  excluded: uplinkCodesOutOfArea,
  extraReach: uplinkCodesExtraReach,
  inArea: uplinkCodesInArea,
  radio: radioRule,
} = loadUplinkCodes();
const FREQUENCY_RULE_ENABLED = radioRule.reachableMHz.size > 0;
const UPLINK_CODES_LOADED = uplinkCodesInArea.size > 0 || uplinkCodesOutOfArea.size > 0 || uplinkCodesExtraReach.size > 0;
const REGION_FALLBACK_UPLINK = REGION_FALLBACK === 'uplink-code' && uplinkCodes.size > 0;
if (UPLINK_CODES_LOADED) {
  logger.info(
    `[regions] loaded ${uplinkCodesInArea.size} in-area, ${uplinkCodesExtraReach.size} extra-reach`
    + ` and ${uplinkCodesOutOfArea.size} out-of-area uplink codes from ${UPLINK_CODES_FILE}; region fallback ${REGION_FALLBACK_UPLINK ? 'on' : 'off'}`,
  );
} else if (REGION_FALLBACK === 'uplink-code') {
  logger.warn('[regions] REGION_FALLBACK=uplink-code needs UPLINK_CODES_FILE; fallback disabled');
}
if (FREQUENCY_RULE_ENABLED) {
  logger.info(`[regions] frequency rule: reachable ${[...radioRule.reachableMHz.keys()].map((mhz) => mhz.toFixed(3)).join(', ')} MHz (±${radioRule.toleranceMHz})`);
}

function uplinkCodeIsOutOfArea(value) {
  const code = normalizeUplinkCode(value);
  return Boolean(code && uplinkCodesOutOfArea.has(code));
}

// Unknown codes are logged once each, so a new metro shows up in the log
// instead of being excluded unnoticed. observerStats.unknownUplinkCodes counts
// the retained observers behind each one.
const unclassifiedUplinkCodes = new Set();
function noteUplinkCode(value) {
  const code = normalizeUplinkCode(value);
  if (!UPLINK_CODES_LOADED || !code || unclassifiedUplinkCodes.has(code)) {
    return;
  }
  if (uplinkCodesInArea.has(code) || uplinkCodesOutOfArea.has(code) || uplinkCodesExtraReach.has(code)) {
    return;
  }
  unclassifiedUplinkCodes.add(code);
  logger.warn(`[regions] uplink code ${code} is not listed in codes or extraReach; its observers are out of area unless located inside`);
}

function uplinkCodeIsListed(value) {
  const code = normalizeUplinkCode(value);
  return Boolean(code && (uplinkCodesInArea.has(code) || uplinkCodesExtraReach.has(code)));
}

// Off frequency (1.4.0): the observer's status reports a radio frequency outside
// radio.reachableMHz, so it cannot hear a test (Reno observers on 911.0). An observer
// with no reported radio is never off frequency. Applies whatever the code or position.
function observerIsOffFrequency(observer) {
  if (!FREQUENCY_RULE_ENABLED || !observer) {
    return false;
  }
  const mhz = parseRadioMhz(observer.radioMhz);
  if (mhz == null) {
    return false;
  }
  for (const reachable of radioRule.reachableMHz.keys()) {
    if (Math.abs(reachable - mhz) <= radioRule.toleranceMHz + 1e-9) return false;
  }
  return true;
}

// Out of area: excluded from everything (see loadUplinkCodes). Without a codes
// file nothing is classified and behaviour matches upstream. 1.4.0: an observer off
// frequency is excluded the same way, so every caller of this function (directory,
// receipts, scoring, scope evidence) treats it as outside: never shown or scored.
function observerIsOutOfArea(observer) {
  return observerIsOutsideBoundary(observer) || observerIsOffFrequency(observer);
}

// The boundary alone: an outOfArea code, or a code in neither list and no position inside.
function observerIsOutsideBoundary(observer) {
  if (!UPLINK_CODES_LOADED || !observer) {
    return false;
  }
  if (uplinkCodeIsOutOfArea(observer.uplinkCode)) {
    return true;
  }
  if (observer.regionSource === 'coordinates') {
    return false;
  }
  // No code at all is not evidence of being elsewhere: repeaters learned from
  // adverts, and profiles not yet heard on a topic, carry none. Every observer
  // that uplinks gets its code from the topic before anything else is handled.
  const code = normalizeUplinkCode(observer.uplinkCode);
  return Boolean(code) && !uplinkCodeIsListed(code);
}

// Unknown codes behind retained observers, for observerStats: { CODE: count }.
function unknownUplinkCodeCounts(now = Date.now()) {
  const counts = {};
  for (const observer of observerState.values()) {
    if (!observerIsRetained(observer, now) || observer.regionSource === 'coordinates') {
      continue;
    }
    if (uplinkCodeIsOutOfArea(observer.uplinkCode) || uplinkCodeIsListed(observer.uplinkCode)) {
      continue;
    }
    const code = normalizeUplinkCode(observer.uplinkCode);
    if (code) {
      counts[code] = (counts[code] || 0) + 1;
    }
  }
  return Object.fromEntries(Object.entries(counts).sort(([a], [b]) => a.localeCompare(b)));
}

// Extra reach (see loadUplinkCodes): an extraReach uplink code, unless the
// observer's own coordinates place it inside the covered area. Coordinates win
// here exactly as they do for region placement.
function observerExtraReach(observer) {
  if (!observer || observerIsOutOfArea(observer) || observer.regionSource === 'coordinates') {
    return null;
  }
  return uplinkCodesExtraReach.get(normalizeUplinkCode(observer.uplinkCode)) || null;
}

function observerKeyIsExtraReach(observerKey) {
  return Boolean(observerExtraReach(observerState.get(normalizeKey(observerKey))));
}

// Coordinates always win. The uplink code is a coarse hint only: it places the
// observer at the place its code names (a region such as `northbay`, never a
// county), and the observer can never gain a map marker; it earns Regions Reached
// credit at region level only (scopeRegionCoverage).
function resolveObserverRegion(observer) {
  const fromCoordinates = deriveRegionInfo(observer?.lat ?? null, observer?.lon ?? null);
  if (fromCoordinates.place) {
    return { place: fromCoordinates.place, regionSource: 'coordinates' };
  }
  if (REGION_FALLBACK_UPLINK) {
    const info = uplinkCodes.get(normalizeUplinkCode(observer?.uplinkCode));
    if (info) {
      return { place: info.place, regionSource: 'uplink-code' };
    }
  }
  return { place: null, regionSource: null };
}

function observerRegionIsInferred(observer) {
  return Boolean(REGION_FALLBACK_UPLINK && observer?.regionSource === 'uplink-code');
}

// Only being out of area (an unlisted or excluded uplink code and no position
// inside) disqualifies an observer from scoring. A
// missing position does NOT: an observer that publishes no coordinates still
// hears the channel and still publishes a receipt, and that receipt is the only
// thing scoring actually measures. Excluding those nodes threw away 13 of 35
// live Bay Area observers - several of them among the busiest on the network -
// and made the health score a report on who happens to broadcast GPS.
//
// The two properties that a missing position DOES govern are handled elsewhere
// and stay strict: the coverage map plots lat/lon so an unlocated observer never
// gets a marker, and scopeRegionCoverage() counts an uplink-inferred place at
// region level only, never below it.
//
// Extra-reach observers are not eligible either: they are shown, never expected.
function observerIsScoringEligible(observerKey) {
  const observer = observerState.get(normalizeKey(observerKey));
  if (!observer) {
    return true;
  }
  return !observerIsOutOfArea(observer) && !observerExtraReach(observer);
}

function utcDayKey(timestamp = Date.now()) {
  return new Date(timestamp).toISOString().slice(0, 10);
}

function recentUtcDayKeys(days, now = Date.now()) {
  const safeDays = Math.max(1, Math.round(Number(days) || 1));
  const keys = [];
  for (let index = 0; index < safeDays; index += 1) {
    keys.push(utcDayKey(now - (index * 86400000)));
  }
  return keys;
}

// ─────────────────────────────────────────────────────────────────────────────

const feedHealth = createFeedHealth({
  staleMs: FEED_HEALTH_POLL_MS * 3,
  longOutageMs: OBSERVER_ACTIVE_WINDOW_MS,
  settleMs: OBSERVER_LIVE_LIST_SETTLE_MS,
  labels: FEED_LABELS.labels,
});
let feedHealthTimer = null;
let feedHealthState = '';

// { <feed name>: <last delivered at> }, dropping anything older than the memory.
function recentFeeds(raw, now = Date.now()) {
  const out = {};
  for (const [name, at] of Object.entries(raw && typeof raw === 'object' ? raw : {})) {
    if (relaySource({ _relay: { source: name } }) === name && Number(at) > now - FEED_MEMORY_MS) {
      out[name] = Number(at);
    }
  }
  return out;
}

const observerProfiles = parseObserversJson(OBSERVERS_FILE_PATH);
const pinnedObserverNameKeys = new Set(
  [...observerProfiles.entries()]
    .filter(([, profile]) => String(profile?.name || '').trim())
    .map(([key]) => key),
);
const appHtmlTemplate = fs.readFileSync(path.join(APP_DIR, 'public/index.html'), 'utf8');
const landingHtmlTemplate = fs.readFileSync(path.join(APP_DIR, 'public/landing.html'), 'utf8');
const shareHtmlTemplate = fs.readFileSync(path.join(APP_DIR, 'public/share.html'), 'utf8');
const observerState = new Map();
const observerActivityHistory = parseObserverActivityJson(OBSERVER_ACTIVITY_FILE_PATH);
const sessions = new Map();
const messageToSession = new Map();
const rateLimitBuckets = new Map();
const turnstileAuthTokens = new Map();
let observerNamesWriteTimer = null;
let reseedInFlight = false;
let reseedLastDayKey = null;
let reseedLastResult = null;
let reseedInterval = null;
let reseedBootTimer = null;
// Public status cache (GET /api/reseed-status). undefined = not loaded yet.
let reseedBootFingerprint;
let reseedLastSeededFingerprint;
let reseedLastLoggedPass;
let observerActivityWriteTimer = null;
let resultsWriteTimer = null;
let scopeEvidenceWriteTimer = null;

function writeJsonFileAtomic(filePath, payload) {
  const body = `${JSON.stringify(payload, null, 2)}\n`;
  const tempPath = `${filePath}.tmp`;
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(tempPath, body, 'utf8');
    fs.renameSync(tempPath, filePath);
  } catch (error) {
    if (error?.code === 'EBUSY' || error?.code === 'EXDEV') {
      fs.writeFileSync(filePath, body, 'utf8');
      try {
        fs.unlinkSync(tempPath);
      } catch {
        // ignore cleanup failure
      }
      return;
    }
    throw error;
  }
}

function parseObserverActivityJson(filePath) {
  const resolved = resolveAppPath(filePath);
  if (!fs.existsSync(resolved)) {
    return new Map();
  }

  try {
    const parsed = JSON.parse(fs.readFileSync(resolved, 'utf8'));
    const rawObservers = parsed?.observers && typeof parsed.observers === 'object'
      ? parsed.observers
      : parsed;
    const history = new Map();
    if (!rawObservers || typeof rawObservers !== 'object' || Array.isArray(rawObservers)) {
      return history;
    }

    for (const [rawKey, rawEntry] of Object.entries(rawObservers)) {
      const key = normalizeKey(rawKey);
      if (!key || !rawEntry || typeof rawEntry !== 'object' || Array.isArray(rawEntry)) {
        continue;
      }
      const days = {};
      const rawDays = rawEntry.days && typeof rawEntry.days === 'object' ? rawEntry.days : {};
      for (const [dayKey, rawCount] of Object.entries(rawDays)) {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(dayKey)) {
          continue;
        }
        const count = Math.max(0, Math.floor(Number(rawCount) || 0));
        if (count > 0) {
          days[dayKey] = count;
        }
      }
      const lastPacketAt = Number(rawEntry.lastPacketAt || 0);
      const feeds = recentFeeds(rawEntry.feeds);
      const hasFeeds = Object.keys(feeds).length > 0;
      if (Object.keys(days).length > 0 || hasFeeds || (Number.isFinite(lastPacketAt) && lastPacketAt > 0)) {
        history.set(key, {
          days,
          lastPacketAt: Number.isFinite(lastPacketAt) && lastPacketAt > 0 ? lastPacketAt : 0,
          ...(hasFeeds ? { feeds } : {}),
        });
      }
    }
    return history;
  } catch (error) {
    logger.warn(`[config] failed to parse ${resolved}: ${error.message}`);
    return new Map();
  }
}

function cloneObserverActivityHistory(source) {
  const out = new Map();
  for (const [key, entry] of source.entries()) {
    out.set(key, {
      days: { ...(entry?.days || {}) },
      lastPacketAt: Number(entry?.lastPacketAt || 0),
      ...(entry?.feeds ? { feeds: { ...entry.feeds } } : {}),
    });
  }
  return out;
}

const baselineObserverActivityHistory = cloneObserverActivityHistory(observerActivityHistory);

function sessionRetentionDeadline(session) {
  const createdAt = Number(session?.createdAt || 0);
  return createdAt + RESULT_RETENTION_MS;
}

function isRetainedSession(session, now = Date.now()) {
  if (!session?.id || !Number.isFinite(Number(session.createdAt))) {
    return false;
  }
  return now < sessionRetentionDeadline(session);
}

// When the share link stops working. A check nobody heard is not in the store.
function shareDeadline(session) {
  return savedResults.enabled && session.matchedAt
    ? session.createdAt + SAVED_RESULTS_MS
    : sessionRetentionDeadline(session);
}

function serializeSessionRecord(session) {
  return {
    id: session.id,
    code: session.code,
    createdAt: session.createdAt,
    expiresAt: session.expiresAt,
    status: session.status,
    useCount: session.useCount,
    maxUses: session.maxUses,
    messageHash: session.messageHash,
    messageHashes: Array.isArray(session.messageHashes)
      ? session.messageHashes.map(normalizeMessageHash).filter(Boolean)
      : [],
    sends: (Array.isArray(session.sends) ? session.sends : []).map(sanitizeSend).filter(Boolean),
    matchedAt: session.matchedAt,
    messageBody: session.messageBody,
    sender: session.sender,
    channelHash: session.channelHash,
    channelName: session.channelName,
    allowlistEnabled: Boolean(session.allowlistEnabled),
    activeObserverKeys: Array.isArray(session.activeObserverKeys)
      ? session.activeObserverKeys.map(normalizeKey).filter(Boolean)
      : [],
    activeObserverPlaces: sanitizeObserverPlaces(session.activeObserverPlaces),
    expectedObserverKeys: Array.isArray(session.expectedObserverKeys)
      ? session.expectedObserverKeys.map(normalizeKey).filter(Boolean)
      : [],
    expectedObserverSource: String(session.expectedObserverSource || ''),
    liveListEmptyAtCreation: Boolean(session.liveListEmptyAtCreation),
    liveListSettleAt: Number(session.liveListSettleAt) || 0,
    savedPositions: sanitizeSavedPositions(session.savedPositions),
    ...(session.feedOutcome ? { feedOutcome: sanitizeFeedOutcome(session.feedOutcome) } : {}),
    receipts: [...(session.receipts?.values() || [])].map((receipt) => ({
      observerKey: normalizeKey(receipt.observerKey),
      observerHash: String(receipt.observerHash || '').trim().toUpperCase(),
      observerLabel: String(receipt.observerLabel || '').trim(),
      observerName: String(receipt.observerName || '').trim(),
      firstSeenAt: Number(receipt.firstSeenAt || 0),
      lastSeenAt: Number(receipt.lastSeenAt || 0),
      count: Math.max(1, Number(receipt.count || 1)),
      topic: String(receipt.topic || ''),
      messageHash: normalizeMessageHash(receipt.messageHash),
      meshcoreScopes: recordedMeshcoreScopes(receipt.meshcoreScopes),
      packetType: receipt.packetType,
      channelName: String(receipt.channelName || ''),
      ...signalReadings(receipt),
      duration: airtimeOrNull(receipt.duration),
      path: Array.isArray(receipt.path)
        ? receipt.path.map(normalizePathHop).filter(Boolean)
        : [],
      viaBridge: Boolean(receipt.viaBridge),
      bridgeHopIndex: sanitizeBridgeHopIndex(receipt.bridgeHopIndex, receipt.path),
      deliveries: (Array.isArray(receipt.deliveries) ? receipt.deliveries : [])
        .map((key) => String(key || ''))
        .filter(Boolean)
        .slice(0, MAX_DELIVERIES_PER_RECEIPT),
    })).filter((receipt) => receipt.observerKey),
  };
}

function restoreSessionRecord(rawSession) {
  if (!rawSession || typeof rawSession !== 'object' || Array.isArray(rawSession)) {
    return null;
  }
  const id = String(rawSession.id || '').trim();
  const code = String(rawSession.code || '').trim().toUpperCase();
  const createdAt = Number(rawSession.createdAt || 0);
  if (!id || !code || !Number.isFinite(createdAt) || createdAt <= 0) {
    return null;
  }
  const expectedObserverKeys = Array.isArray(rawSession.expectedObserverKeys)
    ? rawSession.expectedObserverKeys.map(normalizeKey).filter(Boolean)
    : [];
  const receipts = new Map();
  for (const rawReceipt of Array.isArray(rawSession.receipts) ? rawSession.receipts : []) {
    const observerKey = normalizeKey(rawReceipt?.observerKey);
    if (!observerKey) {
      continue;
    }
    ensureObserverRecord(observerKey);
    const restoredPath = Array.isArray(rawReceipt?.path)
      ? rawReceipt.path.map(normalizePathHop).filter(Boolean)
      : [];
    const restoredDeliveries = (Array.isArray(rawReceipt?.deliveries) ? rawReceipt.deliveries : [])
      .map((key) => String(key || ''))
      .filter(Boolean)
      .slice(0, MAX_DELIVERIES_PER_RECEIPT);
    receipts.set(observerKey, {
      observerKey,
      observerHash: String(rawReceipt?.observerHash || '').trim().toUpperCase(),
      observerLabel: String(rawReceipt?.observerLabel || '').trim(),
      observerName: String(rawReceipt?.observerName || '').trim() || null,
      firstSeenAt: Number(rawReceipt?.firstSeenAt || createdAt),
      lastSeenAt: Number(rawReceipt?.lastSeenAt || rawReceipt?.firstSeenAt || createdAt),
      count: Math.max(1, Number(rawReceipt?.count || 1)),
      topic: String(rawReceipt?.topic || ''),
      messageHash: normalizeMessageHash(rawReceipt?.messageHash || rawSession.messageHash || ''),
      meshcoreScopes: recordedMeshcoreScopes(rawReceipt?.meshcoreScopes),
      packetType: rawReceipt?.packetType ?? null,
      channelName: String(rawReceipt?.channelName || rawSession.channelName || ''),
      ...signalReadings(rawReceipt),
      duration: airtimeOrNull(rawReceipt?.duration),
      path: restoredPath,
      viaBridge: Boolean(rawReceipt?.viaBridge),
      bridgeHopIndex: sanitizeBridgeHopIndex(rawReceipt?.bridgeHopIndex, restoredPath),
      // Receipts written before deliveries were stored have none: their packet bytes
      // were not kept, so a repeat of the stored reading counts once more.
      deliveries: restoredDeliveries,
    });
  }
  for (const observerKey of expectedObserverKeys) {
    ensureObserverRecord(observerKey);
  }
  const restoredHashes = dedupe(
    (Array.isArray(rawSession.messageHashes) ? rawSession.messageHashes : [])
      .map(normalizeMessageHash)
      .filter(Boolean),
  );
  let sends = (Array.isArray(rawSession.sends) ? rawSession.sends : []).map(sanitizeSend).filter(Boolean);
  if (sends.length === 0 && restoredHashes.length > 0) {
    // Results written before sends were stored: the linked hashes are the current send,
    // with no timestamp, so only the sender-and-text window can group later copies.
    sends = [sanitizeSend({
      hashes: restoredHashes,
      sendTimestamp: 0,
      displaySender: rawSession.sender || '',
      startedAt: Number(rawSession.matchedAt || 0),
    })].filter(Boolean);
  }
  return {
    id,
    code,
    createdAt,
    expiresAt: Number(rawSession.expiresAt || (createdAt + SESSION_TTL_MS)),
    status: String(rawSession.status || 'waiting'),
    useCount: Math.max(0, Number(rawSession.useCount || 0)),
    maxUses: Math.max(1, Number(rawSession.maxUses || MAX_USES_PER_CODE)),
    messageHash: normalizeMessageHash(rawSession.messageHash || ''),
    messageHashes: dedupe([...restoredHashes, ...sends.flatMap((send) => send.hashes)]),
    sends,
    matchedAt: Number(rawSession.matchedAt || 0),
    messageBody: String(rawSession.messageBody || ''),
    sender: String(rawSession.sender || ''),
    channelHash: String(rawSession.channelHash || '').trim().toLowerCase(),
    channelName: String(rawSession.channelName || ''),
    allowlistEnabled: Boolean(rawSession.allowlistEnabled),
    activeObserverKeys: Array.isArray(rawSession.activeObserverKeys)
      ? rawSession.activeObserverKeys.map(normalizeKey).filter(Boolean)
      : [],
    activeObserverPlaces: sanitizeObserverPlaces(rawSession.activeObserverPlaces),
    expectedObserverKeys,
    expectedObserverSource: String(rawSession.expectedObserverSource || ''),
    liveListEmptyAtCreation: Boolean(rawSession.liveListEmptyAtCreation),
    liveListSettleAt: Number(rawSession.liveListSettleAt) || 0,
    savedPositions: sanitizeSavedPositions(rawSession.savedPositions),
    feedOutcome: sanitizeFeedOutcome(rawSession.feedOutcome),
    receipts,
  };
}

function sessionsToStore() {
  return [...sessions.values()]
    .filter((session) => isRetainedSession(session))
    .sort((left, right) => left.createdAt - right.createdAt);
}

const resultsWriter = createResultsWriter({
  filePath: RESULTS_FILE_PATH,
  list: sessionsToStore,
  serialize: serializeSessionRecord,
  isFinal: (session) => session.status === 'expired',
});

// The whole file at once, holding everything else up. Only for the first empty
// file, before a reseed and for tests; the running server saves with saveResultsInBackground.
function writeResultsFile() {
  resultsWriter.reset();
  writeJsonFileAtomic(RESULTS_FILE_PATH, { version: 1, sessions: sessionsToStore().map(serializeSessionRecord) });
}

async function saveResultsInBackground() {
  resultsWriteTimer = null;
  if (resultsWriter.busy()) {
    // Changes made during a save go into the next one.
    scheduleResultsWrite();
    return;
  }
  try {
    await resultsWriter.save();
  } catch (error) {
    logger.warn(`[results] could not save ${RESULTS_FILE_PATH}: ${error.message}; trying again in 10s`);
    scheduleResultsWrite(FILE_WRITE_RETRY_MS);
  }
}

function scheduleResultsWrite(delayMs = RESULTS_WRITE_DELAY_MS) {
  if (DISABLE_RESULTS_FILE_WRITES) {
    return;
  }
  if (resultsWriteTimer) {
    return;
  }
  resultsWriteTimer = setTimeout(saveResultsInBackground, delayMs);
}

function flushScheduledWrites() {
  if (observerNamesWriteTimer) {
    clearTimeout(observerNamesWriteTimer);
    observerNamesWriteTimer = null;
    writeObserverNamesFile();
  }
  if (observerActivityWriteTimer || observerActivityWriter.busy()) {
    clearTimeout(observerActivityWriteTimer);
    observerActivityWriteTimer = null;
    writeObserverActivityFile();
  }
  if (resultsWriteTimer || resultsWriter.busy()) {
    clearTimeout(resultsWriteTimer);
    resultsWriteTimer = null;
    writeResultsFile();
  }
  if (scopeEvidenceWriteTimer || scopeEvidenceWriter.busy()) {
    clearTimeout(scopeEvidenceWriteTimer);
    scopeEvidenceWriteTimer = null;
    scopeEvidenceWriter.reset();
    writeJsonFileAtomic(MESHCORE_SCOPE_EVIDENCE_FILE_PATH, scopeEvidence.serialize());
  }
}

function writeObserverNamesFile() {
  const payload = {};
  for (const [key, profile] of [...observerProfiles.entries()].sort(([left], [right]) => left.localeCompare(right))) {
    if (!profile) {
      continue;
    }
    const name = String(profile.name || '').trim();
    const uplink = normalizeUplinkCode(profile.uplink);
    const lat = normalizeCoordinate(profile.lat, 'lat');
    const lon = normalizeCoordinate(profile.lon, 'lon');
    const rawHashBytes = Number(profile.hashBytes);
    const hashBytes = Number.isInteger(rawHashBytes) && rawHashBytes >= 1 && rawHashBytes <= 3
      ? rawHashBytes
      : null;
    const rawLocationUpdatedAt = Number(profile.locationUpdatedAt);
    const hasLocation = lat != null && lon != null;
    const locationUpdatedAt = hasLocation && Number.isFinite(rawLocationUpdatedAt) && rawLocationUpdatedAt > 0
      ? rawLocationUpdatedAt
      : null;
    payload[key] = {
      ...(name ? { name } : {}),
      ...(uplink ? { uplink } : {}),
      ...(lat != null ? { lat } : {}),
      ...(lon != null ? { lon } : {}),
      ...(hashBytes != null ? { hashBytes } : {}),
      ...(locationUpdatedAt != null ? { locationUpdatedAt } : {}),
      ...(parseRadioMhz(profile.radioMhz) != null ? { radioMhz: parseRadioMhz(profile.radioMhz) } : {}),
    };
  }
  writeJsonFileAtomic(OBSERVERS_FILE_PATH, payload);
}

function scheduleObserverNamesWrite() {
  if (DISABLE_OBSERVER_FILE_WRITES) {
    return;
  }
  if (observerNamesWriteTimer) {
    return;
  }
  observerNamesWriteTimer = setTimeout(() => {
    observerNamesWriteTimer = null;
    writeObserverNamesFile();
  }, 250);
}

function localDayKey(date = new Date()) {
  const pad = (value) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

// The script owns coordinates and confirmed hash widths: it merges without
// overwriting an app-learned fix and deliberately drops a position outside the
// region boundary or a width CoreScope no longer confirms, so the file wins for
// those three fields. Names and uplink codes are learned here from adverts and
// MQTT topics, so a value already in memory wins over the file's.
function applyReseededProfiles(fresh) {
  let changed = 0;
  for (const [key, incoming] of fresh.entries()) {
    if (!incoming) {
      continue;
    }
    const live = observerProfiles.get(key) || {};
    const nextLat = normalizeCoordinate(incoming.lat, 'lat');
    const nextLon = normalizeCoordinate(incoming.lon, 'lon');
    const locationChanged = (live.lat ?? null) !== (nextLat ?? null) || (live.lon ?? null) !== (nextLon ?? null);
    const merged = {
      ...live,
      name: String(live.name || '').trim() || String(incoming.name || '').trim() || '',
      uplink: normalizeUplinkCode(live.uplink) || normalizeUplinkCode(incoming.uplink) || '',
      lat: nextLat,
      lon: nextLon,
      // The script can also clear a position it no longer confirms, so only
      // stamp when the coordinates actually differ, and only keep a stamp at
      // all when the merged result still has a location.
      locationUpdatedAt: locationChanged
        ? (nextLat != null && nextLon != null ? Date.now() : null)
        : (live.locationUpdatedAt ?? null),
    };
    const width = Number(incoming.hashBytes);
    if (Number.isInteger(width) && width >= 1 && width <= 3) {
      merged.hashBytes = width;
    } else {
      delete merged.hashBytes;
    }
    // Compare the five fields the store actually persists. Comparing whole
    // objects counted every profile as changed, because the merge normalises
    // absent values to '' / null where the file simply omits them.
    const fields = ['name', 'uplink', 'lat', 'lon', 'hashBytes'];
    const differs = fields.some((field) => (live[field] ?? null) !== (merged[field] ?? null));
    observerProfiles.set(key, merged);
    if (differs) {
      changed += 1;
    }
  }
  return changed;
}

function appendReseedLog(entry) {
  try {
    fs.mkdirSync(path.dirname(OBSERVER_RESEED_LOG_PATH), { recursive: true });
    fs.appendFileSync(OBSERVER_RESEED_LOG_PATH, `${JSON.stringify(entry)}\n`, 'utf8');
  } catch (error) {
    logger.warn(`[reseed] could not append to ${OBSERVER_RESEED_LOG_PATH}: ${error.message}`);
  }
}

// Every region input is hashed, not only the boundary: moving a code between the
// "codes" and "outOfArea" blocks changes which observers are in area, and re-running
// a pass that turns out to change nothing is far cheaper than reasoning about which
// edits can affect positions. With a shape library (1.2.0) that is the tree, the
// shape manifest (which pins every shape file's SHA-256) and the overrides file.
function computeRegionFingerprint() {
  const inputs = REGION_SHAPES_DIR
    ? [
      ...scopeFilePaths(MESHCORE_REGION_SCOPES_FILE).map((file, index) => [index ? `tree${index + 1}` : 'tree', file]),
      ['shapes', REGION_SHAPES_DIR ? path.join(REGION_SHAPES_DIR, 'manifest.json') : ''],
      ['overrides', REGION_OVERRIDES_FILE],
      ['uplinkCodes', UPLINK_CODES_FILE],
    ]
    : [['regions', REGIONS_FILE], ['uplinkCodes', UPLINK_CODES_FILE]];
  const parts = [];
  for (const [label, configured] of inputs) {
    if (!configured) {
      continue;
    }
    try {
      const digest = createHash('sha256')
        .update(fs.readFileSync(resolveAppPath(configured)))
        .digest('hex');
      parts.push(`${label}:${digest}`);
    } catch (error) {
      // An unreadable input is not a changed input. Folding the error into the
      // hash would make every boot look different and fire a pass each time.
      logger.warn(`[reseed] could not fingerprint ${configured}: ${error.message}`);
      return null;
    }
  }
  if (!parts.length) {
    return null;
  }
  return createHash('sha256').update(parts.join('|')).digest('hex').slice(0, 16);
}

// Only successful passes count: a failed run leaves positions untouched, so its
// fingerprint must not satisfy the next boot's check.
function loadLastReseedFingerprint() {
  try {
    const lines = fs.readFileSync(OBSERVER_RESEED_LOG_PATH, 'utf8').trim().split('\n');
    for (let index = lines.length - 1; index >= 0; index -= 1) {
      const entry = JSON.parse(lines[index]);
      if (entry && entry.ok && entry.regionFingerprint) {
        return String(entry.regionFingerprint);
      }
    }
  } catch {
    // no log yet
  }
  return null;
}

// Restarts must not re-run a pass that already ran today, so the last day key
// comes off the log rather than resetting to null on every boot.
function loadLastReseedDayKey() {
  try {
    const lines = fs.readFileSync(OBSERVER_RESEED_LOG_PATH, 'utf8').trim().split('\n');
    for (let index = lines.length - 1; index >= 0; index -= 1) {
      const entry = JSON.parse(lines[index]);
      if (entry && entry.dayKey && entry.trigger === 'schedule') {
        return String(entry.dayKey);
      }
    }
  } catch {
    // no log yet
  }
  return null;
}

function runSeedScript() {
  return new Promise((resolve) => {
    execFile(
      OBSERVER_RESEED_PYTHON,
      [OBSERVER_RESEED_SCRIPT, '--write', '--json'],
      // SEED_NODE_BINARY: the script asks scripts/region-candidates.js, under this
      // same Node, which places are covered (1.2.0).
      {
        cwd: APP_DIR,
        timeout: OBSERVER_RESEED_TIMEOUT_MS,
        maxBuffer: 8 * 1024 * 1024,
        env: { ...process.env, SEED_NODE_BINARY: process.execPath },
      },
      (error, stdout, stderr) => resolve({ error, stdout: String(stdout || ''), stderr: String(stderr || '') }),
    );
  });
}

async function runObserverReseed(trigger = 'manual') {
  if (reseedInFlight) {
    return { ok: false, skipped: 'a reseed is already running' };
  }
  reseedInFlight = true;
  const startedAt = Date.now();
  const dayKey = localDayKey();
  const regionFingerprint = computeRegionFingerprint();
  try {
    // Land anything learned since the last debounce so the script reads a file
    // that matches memory, and clear the pending timer that would otherwise
    // fire mid-run and overwrite the script's output.
    flushScheduledWrites();

    const { error, stdout, stderr } = await runSeedScript();
    const line = stdout.split('\n').reverse().find((row) => row.startsWith('SEED_JSON '));
    const summary = line ? JSON.parse(line.slice('SEED_JSON '.length)) : null;

    if (error || !summary || !summary.wrote) {
      const detail = error ? error.message : (summary ? 'script reported no write' : 'no summary line');
      const failure = {
        ok: false, trigger, dayKey, regionFingerprint, at: new Date().toISOString(),
        ms: Date.now() - startedAt, error: detail,
        stderr: stderr.trim().split('\n').slice(-3).join(' | '),
      };
      logger.warn(`[reseed] ${trigger} failed: ${detail}`);
      appendReseedLog(failure);
      reseedLastResult = failure;
      return failure;
    }

    const applied = applyReseededProfiles(parseObserversJson(OBSERVERS_FILE_PATH));
    // Reconcile the file with the merge above (app-learned names and uplinks).
    scheduleObserverNamesWrite();

    const result = {
      ok: true, trigger, dayKey, regionFingerprint, at: new Date().toISOString(),
      ms: Date.now() - startedAt,
      profilesChangedInMemory: applied,
      profiles: summary.profiles || null,
      uplinks: summary.uplinks || null,
      hashWidth: summary.hashWidth || null,
      backup: summary.backup || null,
    };
    const uplinks = summary.uplinks || {};
    const widths = summary.hashWidth || {};
    logger.info(
      `[reseed] ${trigger} ok in ${result.ms}ms: located ${uplinks.locatedBefore ?? '?'}`
      + ` -> ${uplinks.locatedAfter ?? '?'} of ${uplinks.total ?? '?'} uplinks,`
      + ` hash width +${widths.newlyRecorded ?? 0}/~${(widths.changed || []).length}/-${widths.cleared ?? 0},`
      + ` ${applied} profiles updated in memory`,
    );
    appendReseedLog(result);
    reseedLastResult = result;
    reseedLastSeededFingerprint = regionFingerprint || reseedLastSeededFingerprint;
    // A boot pass is extra work, not the day's pass: claiming the day key here
    // would let a deploy suppress the scheduled run.
    if (trigger !== 'boot') {
      reseedLastDayKey = dayKey;
    }
    broadcastSnapshot(true);
    return result;
  } catch (error) {
    const failure = {
      ok: false, trigger, dayKey, regionFingerprint, at: new Date().toISOString(),
      ms: Date.now() - startedAt, error: error.message,
    };
    logger.warn(`[reseed] ${trigger} threw: ${error.message}`);
    appendReseedLog(failure);
    reseedLastResult = failure;
    return failure;
  } finally {
    reseedInFlight = false;
  }
}

// Checked every ten minutes rather than fired on the minute, so a restart or a
// slow host cannot make the day's pass silently skip.
function maybeRunScheduledReseed() {
  if (!OBSERVER_RESEED_ENABLED || reseedInFlight) {
    return;
  }
  const now = new Date();
  const dayKey = localDayKey(now);
  if (reseedLastDayKey === dayKey || now.getHours() < OBSERVER_RESEED_HOUR) {
    return;
  }
  reseedLastDayKey = dayKey;
  runObserverReseed('schedule').catch((error) => {
    logger.warn(`[reseed] scheduled run rejected: ${error.message}`);
  });
}

const observerActivityWriter = createJsonFileWriter(OBSERVER_ACTIVITY_FILE_PATH);
const scopeEvidenceWriter = createJsonFileWriter(MESHCORE_SCOPE_EVIDENCE_FILE_PATH);

// Saves without holding the server up. A failure is logged and tried again.
async function saveInBackground(writer, filePath, buildPayload, schedule) {
  if (writer.busy()) {
    schedule();
    return;
  }
  try {
    await writer.save(buildPayload());
  } catch (error) {
    logger.warn(`[files] could not save ${filePath}: ${error.message}; trying again in 10s`);
    schedule(FILE_WRITE_RETRY_MS);
  }
}

function observerActivityPayload() {
  const observers = {};
  for (const [key, entry] of [...observerActivityHistory.entries()].sort(([left], [right]) => left.localeCompare(right))) {
    const days = Object.fromEntries(
      Object.entries(entry?.days || {})
        .filter(([, count]) => Math.max(0, Math.floor(Number(count) || 0)) > 0)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([dayKey, count]) => [dayKey, Math.max(0, Math.floor(Number(count) || 0))]),
    );
    const lastPacketAt = Number(entry?.lastPacketAt || 0);
    const feeds = recentFeeds(entry?.feeds);
    const hasFeeds = Object.keys(feeds).length > 0;
    if (Object.keys(days).length === 0 && !hasFeeds && !(Number.isFinite(lastPacketAt) && lastPacketAt > 0)) {
      continue;
    }
    observers[key] = {
      ...(Object.keys(days).length > 0 ? { days } : {}),
      ...(Number.isFinite(lastPacketAt) && lastPacketAt > 0 ? { lastPacketAt } : {}),
      ...(hasFeeds ? { feeds } : {}),
    };
  }
  return { version: 1, observers };
}

// At once, holding everything else up: before a reseed and for tests.
function writeObserverActivityFile() {
  observerActivityWriter.reset();
  writeJsonFileAtomic(OBSERVER_ACTIVITY_FILE_PATH, observerActivityPayload());
}

// Written at most every 30 s: evidence accrues on many packets, losing a few seconds of
// it on a crash costs nothing.
function scheduleScopeEvidenceWrite(delayMs = 30000) {
  if (scopeEvidenceWriteTimer) {
    return;
  }
  scopeEvidenceWriteTimer = setTimeout(() => {
    scopeEvidenceWriteTimer = null;
    scopeEvidence.prune();
    saveInBackground(
      scopeEvidenceWriter,
      MESHCORE_SCOPE_EVIDENCE_FILE_PATH,
      () => scopeEvidence.serialize(),
      scheduleScopeEvidenceWrite,
    );
  }, delayMs);
  scopeEvidenceWriteTimer.unref?.();
}

function scopeEvidenceExcludedKey(key) {
  const observer = observerState.get(key);
  return Boolean(observer && observerIsOutOfArea(observer));
}

function scheduleObserverActivityWrite(delayMs = 250) {
  if (observerActivityWriteTimer) {
    return;
  }
  observerActivityWriteTimer = setTimeout(() => {
    observerActivityWriteTimer = null;
    saveInBackground(
      observerActivityWriter,
      OBSERVER_ACTIVITY_FILE_PATH,
      observerActivityPayload,
      scheduleObserverActivityWrite,
    );
  }, delayMs);
}

if (!fs.existsSync(OBSERVERS_FILE_PATH)) {
  writeObserverNamesFile();
}

if (!fs.existsSync(RESULTS_FILE_PATH) && !DISABLE_RESULTS_FILE_WRITES) {
  writeResultsFile();
}

function createObserverRecord(observerKey) {
  const profile = observerProfiles.get(observerKey) || null;
  const activity = observerActivityHistory.get(observerKey) || null;
  const lat = normalizeCoordinate(profile?.lat ?? null, 'lat');
  const lon = normalizeCoordinate(profile?.lon ?? null, 'lon');
  const rawLocationUpdatedAt = profile?.locationUpdatedAt;
  const locationUpdatedAt = lat != null && lon != null && rawLocationUpdatedAt != null && Number.isFinite(Number(rawLocationUpdatedAt))
    ? Number(rawLocationUpdatedAt)
    : null;
  const uplinkCode = normalizeUplinkCode(profile?.uplink ?? null);
  const regionInfo = resolveObserverRegion({ lat, lon, uplinkCode });
  const lastPacketAt = Math.max(0, Number(activity?.lastPacketAt || 0));
  return {
    key: observerKey,
    hash: hashFromKeyPrefix(observerKey, observerHashBytes(observerKey)),
    name: profile?.name || null,
    lat,
    lon,
    locationUpdatedAt,
    uplinkCode: uplinkCode || null,
    radioMhz: parseRadioMhz(profile?.radioMhz),
    place: regionInfo.place,
    regionSource: regionInfo.regionSource,
    firstSeenAt: lastPacketAt,
    lastPacketAt,
    packetCount: 0,
  };
}

function normalizeMessageHash(value) {
  const raw = String(value || '').trim().toUpperCase();
  if (!raw) {
    return '';
  }
  const compact = raw.replace(/[^0-9A-F]/g, '');
  // Some observers send the whole SHA-256. Its first 16 characters are the usual ID.
  if (raw.length === 64 && compact.length === 64) {
    return compact.slice(0, 16);
  }
  return compact || raw;
}

function normalizeCoordinate(value, axis) {
  if (value == null || value === '') {
    return null;
  }
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) {
    return null;
  }
  const limit = axis === 'lat' ? 90 : 180;
  if (Math.abs(numeric) <= limit) {
    return Number(numeric.toFixed(6));
  }
  for (const scale of [1e7, 1e6, 1e5, 1e4]) {
    const scaled = numeric / scale;
    if (Math.abs(scaled) <= limit) {
      return Number(scaled.toFixed(6));
    }
  }
  return null;
}

function extractLocationCandidate(value) {
  if (!value || typeof value !== 'object') {
    return null;
  }
  const lat = normalizeCoordinate(value.lat ?? value.latitude ?? null, 'lat');
  const lon = normalizeCoordinate(value.lon ?? value.lng ?? value.longitude ?? null, 'lon');
  if (lat === 0 && lon === 0) {
    return null;
  }
  if (lat != null && lon != null) {
    return { lat, lon };
  }
  return null;
}

function extractObserverLocation(value) {
  if (!value || typeof value !== 'object') {
    return null;
  }
  const direct = extractLocationCandidate(value);
  if (direct) {
    return direct;
  }
  for (const child of Object.values(value)) {
    if (!child || typeof child !== 'object') {
      continue;
    }
    const found = extractObserverLocation(child);
    if (found) {
      return found;
    }
  }
  return null;
}

function normalizedSender(value) {
  return String(value || '').trim().toLowerCase();
}

// The sender name with any leading bridge markers removed, original case kept.
function displaySenderName(value) {
  let name = String(value || '').trim();
  let stripped = true;
  while (stripped && name) {
    stripped = false;
    for (const marker of BRIDGE_SENDER_MARKERS) {
      if (name.startsWith(marker)) {
        name = name.slice(marker.length).trimStart();
        stripped = true;
      }
    }
  }
  return name;
}

function normalizeSenderForSend(value) {
  return displaySenderName(value).toLowerCase();
}

function normalizeSendTimestamp(value) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? Math.trunc(number) : 0;
}

function senderHasBridgeMarker(value) {
  const raw = String(value || '').trim();
  return Boolean(raw) && displaySenderName(raw) !== raw;
}

function hopMatchesBridgePrefix(hop) {
  const value = String(hop || '').toUpperCase();
  if (!value) {
    return false;
  }
  // A 1-byte hop is shared by too many nodes to name a bridge on its own.
  return BRIDGE_NODE_PREFIXES.some((prefix) =>
    value.startsWith(prefix) || (value.length >= 4 && prefix.startsWith(value)));
}

// Where the bridge leg starts in a bridged copy's path. The leg ends at the first
// hop that is a known bridge node and starts at the hop before it, so the result
// is that earlier hop's index. A bridge node in first place has no measured hop
// before it (the leg starts at the sender), so the leg is not known. Only bridged
// copies (sender marked) are looked at: an original that passes the bridge node
// reached it by radio.
function bridgeHopIndexForPath(path) {
  if (BRIDGE_NODE_PREFIXES.length === 0 || !Array.isArray(path)) {
    return null;
  }
  for (let index = 0; index < path.length; index += 1) {
    if (hopMatchesBridgePrefix(path[index])) {
      return index > 0 ? index - 1 : null;
    }
  }
  return null;
}

function receiptDeliveryKey(messageHash, raw) {
  const digest = createHash('sha256').update(String(raw || '').toLowerCase()).digest('hex').slice(0, 16);
  return `${normalizeMessageHash(messageHash)}|${digest}`;
}

function sanitizeBridgeHopIndex(value, path) {
  if (value === null || value === undefined || value === '') {
    return null;
  }
  const index = Number(value);
  const length = Array.isArray(path) ? path.length : 0;
  return Number.isInteger(index) && index >= 0 && index < length - 1 ? index : null;
}

function sanitizeSend(rawSend) {
  if (!rawSend || typeof rawSend !== 'object') {
    return null;
  }
  const hashes = dedupe(
    (Array.isArray(rawSend.hashes) ? rawSend.hashes : [])
      .map(normalizeMessageHash)
      .filter(Boolean),
  ).slice(0, MAX_HASHES_PER_SEND);
  if (hashes.length === 0) {
    return null;
  }
  return {
    hashes,
    sendTimestamp: normalizeSendTimestamp(rawSend.sendTimestamp),
    sendSender: normalizeSenderForSend(rawSend.sendSender || rawSend.displaySender || ''),
    displaySender: displaySenderName(rawSend.displaySender || ''),
    startedAt: Number.isFinite(Number(rawSend.startedAt)) ? Number(rawSend.startedAt) : 0,
  };
}

function sessionSends(session) {
  if (!Array.isArray(session.sends)) {
    session.sends = [];
  }
  return session.sends;
}

function currentSend(session) {
  const sends = sessionSends(session);
  return sends.length > 0 ? sends[sends.length - 1] : null;
}

// A hash that belongs to an earlier send of this code. Its packets are late copies
// of a send the session has moved past: they must neither add receipts nor count
// as a new use.
function isEarlierSendHash(session, hash) {
  const normalizedHash = normalizeMessageHash(hash);
  if (!session || !normalizedHash) {
    return false;
  }
  const sends = sessionSends(session);
  for (let index = 0; index < sends.length - 1; index += 1) {
    if (sends[index].hashes.includes(normalizedHash)) {
      return !sends[sends.length - 1].hashes.includes(normalizedHash);
    }
  }
  return false;
}

function unlinkSessionHashes(session, clearHashes = true) {
  if (!session) {
    return;
  }
  const knownHashes = Array.isArray(session.messageHashes)
    ? session.messageHashes
    : [session.messageHash].filter(Boolean);
  for (const hash of knownHashes) {
    messageToSession.delete(hash);
  }
  if (clearHashes) {
    session.messageHashes = [];
  }
}

function linkSessionHash(session, hash) {
  const normalizedHash = normalizeMessageHash(hash);
  if (!session || !normalizedHash) {
    return;
  }
  const knownHashes = Array.isArray(session.messageHashes) ? session.messageHashes : [];
  if (!knownHashes.includes(normalizedHash)) {
    knownHashes.push(normalizedHash);
  }
  session.messageHashes = knownHashes;
  if (!session.messageHash) {
    session.messageHash = normalizedHash;
  }
  const send = currentSend(session);
  if (send && !send.hashes.includes(normalizedHash) && send.hashes.length < MAX_HASHES_PER_SEND) {
    send.hashes.push(normalizedHash);
  }
  messageToSession.set(normalizedHash, session.id);
}

// Is this packet another copy of the session's current send? A send is
// (sender timestamp, sender, text). Copies keep the sender's timestamp even when
// a bridge renames the sender, so a matching timestamp settles it at any distance
// in time. Without one (or if a bridge re-stamps it), the same sender and text
// within SESSION_HASH_ALIAS_WINDOW_SECONDS still count as the same send.
function isSameActiveSend(session, packetInfo) {
  if (!session?.messageHash || !session?.matchedAt) {
    return false;
  }
  if (!packetInfo?.messageHash || !packetInfo?.messageBody) {
    return false;
  }
  if (packetInfo.messageHash === session.messageHash) {
    return true;
  }
  if (String(session.messageBody || '').trim() !== String(packetInfo.messageBody || '').trim()) {
    return false;
  }
  if (session.channelHash && packetInfo.channelHash && session.channelHash !== packetInfo.channelHash) {
    return false;
  }
  const send = currentSend(session);
  const currentSender = send?.sendSender || normalizeSenderForSend(session.sender);
  const nextSender = normalizeSenderForSend(packetInfo.sender);
  if (currentSender && nextSender && currentSender !== nextSender) {
    return false;
  }
  const currentTimestamp = normalizeSendTimestamp(send?.sendTimestamp);
  const nextTimestamp = normalizeSendTimestamp(packetInfo.senderTimestamp);
  if (currentTimestamp && nextTimestamp && currentTimestamp === nextTimestamp) {
    return true;
  }
  if (packetInfo.seenAt - session.matchedAt > SESSION_HASH_ALIAS_WINDOW_MS) {
    return false;
  }
  if (session.receipts?.size <= 0) {
    return false;
  }
  return true;
}

function ensureObserverRecord(observerKey) {
  const normalizedKey = normalizeKey(observerKey);
  if (!normalizedKey) {
    return null;
  }
  let observer = observerState.get(normalizedKey);
  if (!observer) {
    observer = createObserverRecord(normalizedKey);
    observerState.set(normalizedKey, observer);
  }
  const profile = observerProfiles.get(normalizedKey) || null;
  if (!observer.name && profile?.name) {
    observer.name = profile.name;
  }
  if (observer.lat == null && profile?.lat != null) {
    observer.lat = normalizeCoordinate(profile.lat, 'lat');
  }
  if (observer.lon == null && profile?.lon != null) {
    observer.lon = normalizeCoordinate(profile.lon, 'lon');
  }
  if (observer.locationUpdatedAt == null && profile?.locationUpdatedAt != null) {
    observer.locationUpdatedAt = profile.locationUpdatedAt;
  }
  if (!observer.uplinkCode && profile?.uplink) {
    observer.uplinkCode = normalizeUplinkCode(profile.uplink) || null;
  }
  if (observer.radioMhz == null && profile?.radioMhz != null) {
    observer.radioMhz = parseRadioMhz(profile.radioMhz);
  }
  return observer;
}

function primeObserverDirectory() {
  for (const key of observerProfiles.keys()) {
    ensureObserverRecord(key);
  }
  for (const key of observerActivityHistory.keys()) {
    ensureObserverRecord(key);
  }
  for (const key of KNOWN_OBSERVERS) {
    ensureObserverRecord(key);
  }
}

primeObserverDirectory();

function loadRetainedSessions() {
  const parsed = readStructuredFile(RESULTS_FILE_PATH);
  const rawSessions = Array.isArray(parsed)
    ? parsed
    : Array.isArray(parsed?.sessions)
      ? parsed.sessions
      : [];
  const now = Date.now();
  let dropped = false;
  for (const rawSession of rawSessions) {
    const session = restoreSessionRecord(rawSession);
    if (!session) {
      dropped = true;
      continue;
    }
    if (!isRetainedSession(session, now)) {
      dropped = true;
      continue;
    }
    if (session.status !== 'expired' && now >= session.expiresAt) {
      session.status = 'expired';
    }
    sessions.set(session.id, session);
    for (const hash of session.messageHashes) {
      if (session.status !== 'expired') {
        messageToSession.set(hash, session.id);
      }
    }
  }
  // After every session is restored, so the directory is as complete as it gets.
  // Covers a check that closed while the app was down, and results written before
  // positions were saved: those keep the figures they have at this start.
  let saved = false;
  for (const session of sessions.values()) {
    saved = savePositionsAtClose(session) || saved;
  }
  if (dropped || saved) {
    scheduleResultsWrite();
  }
}

loadRetainedSessions();

function parseCookies(cookieHeader) {
  const out = {};
  const source = String(cookieHeader || '');
  if (!source) {
    return out;
  }
  for (const part of source.split(';')) {
    const trimmed = part.trim();
    if (!trimmed) {
      continue;
    }
    const equalsIndex = trimmed.indexOf('=');
    if (equalsIndex <= 0) {
      continue;
    }
    const key = trimmed.slice(0, equalsIndex).trim();
    const value = trimmed.slice(equalsIndex + 1).trim();
    if (!key) {
      continue;
    }
    try {
      out[key] = decodeURIComponent(value);
    } catch {
      out[key] = value;
    }
  }
  return out;
}

function escapeHtml(value) {
  return String(value || '')
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function requestOrigin(request) {
  if (SITE_URL) {
    return SITE_URL;
  }
  const protocol = request.protocol || (request.secure ? 'https' : 'http');
  const host = request.get('host') || 'localhost';
  return `${protocol}://${host}`;
}

function embedTitle() {
  return APP_TITLE_OVERRIDE || APP_TITLE || APP_EYEBROW || `#${testChannelName}`;
}

function embedDescription() {
  const configured = String(APP_DESCRIPTION || '').trim();
  if (configured) {
    return configured;
  }
  return `MeshCore observer coverage for #${testChannelName}.`;
}

function renderHtmlTemplate(template, request, pageTitleSuffix = '') {
  const title = embedTitle();
  const description = embedDescription();
  const origin = requestOrigin(request);
  const url = `${origin}${request.originalUrl || request.url || '/'}`;
  const imageUrl = `${origin}/logo.png`;
  const htmlTitle = pageTitleSuffix ? `${title} ${pageTitleSuffix}` : title;

  return template
    .replaceAll('__APP_HTML_TITLE__', escapeHtml(htmlTitle))
    .replaceAll('__APP_META_TITLE__', escapeHtml(title))
    .replaceAll('__APP_META_DESCRIPTION__', escapeHtml(description))
    .replaceAll('__APP_META_URL__', escapeHtml(url))
    .replaceAll('__APP_META_IMAGE__', escapeHtml(imageUrl))
    .replaceAll('__APP_PWA_NAME__', escapeHtml(PWA_APP_NAME))
    .replaceAll('__MAP_OBSERVER_SCOPE__', escapeHtml(MAP_OBSERVER_SCOPE));
}

function clientAddress(requestLike) {
  return (
    requestLike.ip ||
    requestLike.socket?.remoteAddress ||
    requestLike.connection?.remoteAddress ||
    'unknown'
  );
}

function isAllowlistedTurnstileBot(requestLike) {
  if (!TURNSTILE_ENABLED || !TURNSTILE_BOT_BYPASS) {
    return false;
  }
  const userAgent = String(requestLike.headers?.['user-agent'] || '').toLowerCase();
  if (!userAgent) {
    return false;
  }
  return TURNSTILE_BOT_ALLOWLIST.some((token) => token && userAgent.includes(token));
}

function rateLimit(namespace, maxRequests, windowMs) {
  return (request, response, next) => {
    const key = `${namespace}:${clientAddress(request)}`;
    const now = Date.now();
    const existing = rateLimitBuckets.get(key);
    if (!existing || existing.resetAt <= now) {
      rateLimitBuckets.set(key, {
        count: 1,
        resetAt: now + windowMs,
      });
      next();
      return;
    }

    existing.count += 1;
    if (existing.count <= maxRequests) {
      next();
      return;
    }

    const retryAfter = Math.max(1, Math.ceil((existing.resetAt - now) / 1000));
    response.setHeader('Retry-After', String(retryAfter));
    response.status(429).json({ error: 'rate_limited', retryAfter });
  };
}

function turnstileCookieIsSecure(request) {
  if (request.secure) {
    return true;
  }
  return String(request.headers?.['x-forwarded-proto'] || '').toLowerCase() === 'https';
}

function buildTurnstileCookieHeader(request, value, maxAgeSeconds) {
  const attributes = [
    `${TURNSTILE_COOKIE_NAME}=${encodeURIComponent(value)}`,
    'HttpOnly',
    'Path=/',
    'SameSite=Lax',
    `Max-Age=${Math.max(0, Math.floor(maxAgeSeconds))}`,
  ];
  if (turnstileCookieIsSecure(request)) {
    attributes.push('Secure');
  }
  return attributes.join('; ');
}

function setTurnstileCookie(request, response, authToken) {
  response.setHeader(
    'Set-Cookie',
    buildTurnstileCookieHeader(
      request,
      authToken,
      TURNSTILE_TOKEN_TTL_SECONDS,
    ),
  );
}

function clearTurnstileCookie(request, response) {
  response.setHeader(
    'Set-Cookie',
    buildTurnstileCookieHeader(request, '', 0),
  );
}

function cleanupExpiredTurnstileTokens() {
  const now = Date.now();
  for (const [token, expiresAt] of [...turnstileAuthTokens.entries()]) {
    if (expiresAt <= now) {
      turnstileAuthTokens.delete(token);
    }
  }
}

function issueTurnstileAuthToken() {
  cleanupExpiredTurnstileTokens();
  const authToken = randomBytes(24).toString('base64url');
  turnstileAuthTokens.set(
    authToken,
    Date.now() + (TURNSTILE_TOKEN_TTL_SECONDS * 1000),
  );
  return authToken;
}

function extractTurnstileAuthToken(requestLike) {
  const cookies = parseCookies(requestLike.headers?.cookie || '');
  return String(cookies[TURNSTILE_COOKIE_NAME] || '').trim();
}

function hasTurnstileAccess(requestLike) {
  if (!TURNSTILE_ENABLED) {
    return true;
  }
  if (isAllowlistedTurnstileBot(requestLike)) {
    return true;
  }
  cleanupExpiredTurnstileTokens();
  const authToken = extractTurnstileAuthToken(requestLike);
  if (!authToken) {
    return false;
  }
  const expiresAt = turnstileAuthTokens.get(authToken);
  if (!expiresAt || expiresAt <= Date.now()) {
    turnstileAuthTokens.delete(authToken);
    return false;
  }
  return true;
}

async function verifyTurnstileToken(token, remoteIp = '') {
  if (!TURNSTILE_ENABLED || !TURNSTILE_SECRET_KEY) {
    return { success: false, error: 'turnstile_not_enabled' };
  }

  const body = new URLSearchParams({
    secret: TURNSTILE_SECRET_KEY,
    response: token,
  });
  if (remoteIp) {
    body.set('remoteip', remoteIp);
  }

  try {
    const response = await fetch(TURNSTILE_API_URL, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
      },
      body,
    });
    const payload = await response.json();
    if (payload?.success) {
      return { success: true, error: '' };
    }
    return {
      success: false,
      error: Array.isArray(payload?.['error-codes'])
        ? payload['error-codes'].join(', ')
        : 'verification_failed',
    };
  } catch (error) {
    return { success: false, error: error.message || 'verification_error' };
  }
}

// Brokers disagree on telemetry field casing: LetsMesh publishes lowercase
// `rssi`/`snr`, GoMesh publishes uppercase `RSSI`/`SNR` as strings. Match on a
// case-insensitive key so both work, and reject blank strings (Number('') is 0,
// which would otherwise be recorded as a real 0 dBm reading).
function envelopeNumber(envelope, ...names) {
  if (!envelope || typeof envelope !== 'object') {
    return null;
  }
  const lookup = new Map(
    Object.keys(envelope).map((key) => [key.toLowerCase(), envelope[key]]),
  );
  for (const name of names) {
    const value = lookup.get(String(name).toLowerCase());
    if (value === null || value === undefined) {
      continue;
    }
    if (typeof value === 'string' && value.trim() === '') {
      continue;
    }
    const numeric = Number(value);
    if (Number.isFinite(numeric)) {
      return numeric;
    }
  }
  return null;
}

function parseEnvelope(payloadBuffer) {
  const text = payloadBuffer.toString('utf8').trim();
  if (!text) {
    return { raw: '', envelope: null };
  }
  if (/^[0-9a-f]+$/i.test(text) && text.length % 2 === 0) {
    return { raw: text, envelope: null };
  }
  if (text.startsWith('{') && text.endsWith('}')) {
    try {
      const envelope = JSON.parse(text);
      const raw = typeof envelope.raw === 'string'
        ? envelope.raw
        : typeof envelope.packet === 'string'
          ? envelope.packet
          : typeof envelope.hex === 'string'
            ? envelope.hex
            : '';
      return { raw, envelope };
    } catch {
      return { raw: '', envelope: null };
    }
  }
  return { raw: '', envelope: null };
}

function parseJsonObject(payloadBuffer) {
  const text = payloadBuffer.toString('utf8').trim();
  if (!text.startsWith('{') || !text.endsWith('}')) {
    return null;
  }
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function extractDeviceName(obj, topic = '') {
  if (!obj || typeof obj !== 'object') {
    return '';
  }

  for (const key of [
    'display_name',
    'displayName',
    'node_name',
    'nodeName',
    'device_name',
    'deviceName',
    'callsign',
    'label',
    'name',
  ]) {
    const value = obj[key];
    if (typeof value === 'string' && value.trim()) {
      return value.trim();
    }
  }

  if (String(topic || '').endsWith('/status')) {
    const origin = obj.origin;
    if (typeof origin === 'string' && origin.trim()) {
      return origin.trim();
    }
  }

  return '';
}

function parsePacketHex(rawHex) {
  const normalized = normalizeHex(rawHex);
  if (!normalized || normalized.length < 4) {
    return null;
  }
  const bytes = Buffer.from(normalized, 'hex');
  if (bytes.length < 2) {
    return null;
  }

  let offset = 0;
  const header = bytes[offset];
  const routeType = header & 0x03;
  const payloadType = (header >> 2) & 0x0F;
  offset += 1;

  let transportCodes = null;
  if (routeType === 0 || routeType === 3) {
    if (bytes.length < offset + 4) {
      return null;
    }
    transportCodes = [bytes.readUInt16LE(offset), bytes.readUInt16LE(offset + 2)];
    offset += 4;
  }

  if (bytes.length < offset + 1) {
    return null;
  }
  const pathInfo = decodePathLenByte(bytes[offset]);
  offset += 1;
  if (!pathInfo) {
    return null;
  }

  if (bytes.length < offset + pathInfo.byteLength) {
    return null;
  }
  const pathBytes = bytes.subarray(offset, offset + pathInfo.byteLength);
  const path = [];
  for (let index = 0; index < pathInfo.hopCount; index += 1) {
    const start = index * pathInfo.hashSize;
    const hop = normalizePathHop(
      pathBytes.subarray(start, start + pathInfo.hashSize).toString('hex'),
    );
    if (hop) {
      path.push(hop);
    }
  }
  offset += pathInfo.byteLength;

  if (bytes.length < offset) {
    return null;
  }
  return {
    routeType,
    transportCodes,
    payloadType,
    pathHashSize: pathInfo.hashSize,
    path,
    payloadBytes: bytes.subarray(offset),
  };
}

function parseGroupTextPayload(packet) {
  if (!packet || packet.payloadType !== 5) {
    return null;
  }
  const payloadBytes = packet.payloadBytes;
  if (!payloadBytes || payloadBytes.length < 4) {
    return null;
  }
  return {
    channelHash: payloadBytes.subarray(0, 1).toString('hex').toLowerCase(),
    macBytes: payloadBytes.subarray(1, 3),
    encryptedBytes: payloadBytes.subarray(3),
  };
}

function decryptAesEcbTruncated(aesKey, encryptedBytes) {
  if (!aesKey || aesKey.length !== 16 || !encryptedBytes || encryptedBytes.length === 0) {
    return null;
  }
  const paddedLength = Math.ceil(encryptedBytes.length / 16) * 16;
  const padded = Buffer.alloc(paddedLength);
  encryptedBytes.copy(padded);
  try {
    const decipher = createDecipheriv('aes-128-ecb', aesKey, null);
    decipher.setAutoPadding(false);
    const decrypted = Buffer.concat([decipher.update(padded), decipher.final()]);
    return decrypted.subarray(0, encryptedBytes.length);
  } catch {
    return null;
  }
}

function hasValidGroupTextMac(hmacKey, macBytes, encryptedBytes) {
  if (!hmacKey || hmacKey.length === 0 || !macBytes || macBytes.length < 2) {
    return false;
  }
  const digest = createHmac('sha256', hmacKey).update(encryptedBytes).digest();
  return macBytes[0] === digest[0] && macBytes[1] === digest[1];
}

function sanitizeDecodedText(value) {
  return String(value || '')
    .replace(/\uFFFD/g, '')
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F-\x9F]/g, '')
    .replace(/\x00+$/g, '')
    .trim();
}

function evaluateDecodedGroupText(plaintextBytes) {
  if (!plaintextBytes || plaintextBytes.length < 6) {
    return null;
  }
  const timestamp = plaintextBytes.readUInt32LE(0);
  const year = new Date(timestamp * 1000).getUTCFullYear();
  if (year < 2023 || year > 2035) {
    return null;
  }
  const messageBytes = plaintextBytes.subarray(5);
  if (messageBytes.length === 0) {
    return null;
  }
  let printableCount = 0;
  for (const value of messageBytes.values()) {
    if ((value >= 32 && value <= 126) || value === 9 || value === 10 || value === 13) {
      printableCount += 1;
    }
  }
  const printableRatio = printableCount / messageBytes.length;
  if (printableRatio < 0.7) {
    return null;
  }

  const decoded = sanitizeDecodedText(messageBytes.toString('utf8'));
  if (!decoded) {
    return null;
  }

  const splitIndex = decoded.indexOf(': ');
  let sender = '';
  let message = decoded;
  if (splitIndex > 0 && splitIndex < 50) {
    const maybeSender = decoded.slice(0, splitIndex).trim();
    if (maybeSender && !/[:\[\]]/.test(maybeSender)) {
      sender = maybeSender;
      message = decoded.slice(splitIndex + 2).trim();
    }
  }

  if (!message) {
    return null;
  }

  return {
    timestamp,
    sender,
    message,
    score: printableRatio + (decoded.includes(': ') ? 0.35 : 0),
  };
}

function tryDecodeGroupText(groupPayload) {
  if (!groupPayload || decoderKeyCandidates.length === 0) {
    return null;
  }
  if (!shouldDecodeChannel(testChannelHash, groupPayload.channelHash)) {
    return null;
  }
  let bestWeakMatch = null;

  for (const candidate of decoderKeyCandidates) {
    const plaintext = decryptAesEcbTruncated(candidate.aesKey, groupPayload.encryptedBytes);
    if (!plaintext) {
      continue;
    }
    const decoded = evaluateDecodedGroupText(plaintext);
    if (!decoded) {
      continue;
    }
    const macValid = hasValidGroupTextMac(
      candidate.hmacKey,
      groupPayload.macBytes,
      groupPayload.encryptedBytes,
    );
    const result = {
      channelHash: groupPayload.channelHash,
      sender: decoded.sender,
      message: decoded.message,
      timestamp: decoded.timestamp,
      macValid,
      score: decoded.score,
    };
    if (macValid) {
      return result;
    }
    if (!bestWeakMatch || result.score > bestWeakMatch.score) {
      bestWeakMatch = result;
    }
  }
  return bestWeakMatch;
}

function decodeMeshPacket(rawHex) {
  const normalized = normalizeHex(rawHex);
  if (!normalized) {
    return null;
  }
  try {
    return MeshCorePacketDecoder.decode(
      normalized,
      meshPacketDecoderKeyStore ? { keyStore: meshPacketDecoderKeyStore } : undefined,
    );
  } catch (error) {
    logger.debug(`[mqtt] packet decoder exception: ${error.message || error}`);
    return null;
  }
}

function createCode() {
  const existingCodes = new Set(
    [...sessions.values()]
      .filter((session) => isRetainedSession(session))
      .map((session) => session.code),
  );
  for (let attempt = 0; attempt < 32; attempt += 1) {
    const candidate = `MHC-${randomBytes(3).toString('hex').toUpperCase()}`;
    if (!existingCodes.has(candidate)) {
      return candidate;
    }
  }
  return `MHC-${randomUUID().replace(/-/g, '').slice(0, 6).toUpperCase()}`;
}

function activeObserverKeys(now = Date.now()) {
  const keys = [];
  for (const observer of observerState.values()) {
    if (now - observer.lastPacketAt > OBSERVER_ACTIVE_WINDOW_MS) {
      continue;
    }
    if (!observerIsScoringEligible(observer.key)) {
      continue;
    }
    keys.push(observer.key);
  }
  return dedupe(keys.sort());
}

// Region coverage is deliberately stricter than scoring eligibility: only a
// coordinate-derived group counts. A group inferred from an uplink code is a
// plausible guess, not a position, and letting it tally would inflate reach
// with data the map itself refuses to plot.
// Regional scoring (1.1.0). A region chip picks which slice of the scoring set
// the score is computed over; it never changes the code, the receipts or the
// All score. Each observer is placed where it was when the code was created
// (activeObserverPlaces), so a node that moves or gains a position mid-test
// cannot hop between scopes. Observers that only reported, or sessions from an
// older build without the snapshot, fall back to the current placement.
function observerScopePlacement(observerKey) {
  const observer = observerState.get(normalizeKey(observerKey));
  if (!observer?.place) {
    return null;
  }
  return {
    place: observer.place,
    coordinates: observer.regionSource === 'coordinates',
  };
}

function snapshotObserverPlaces(keys) {
  const placements = {};
  for (const key of keys) {
    const placement = observerScopePlacement(key);
    if (placement) {
      placements[normalizeKey(key)] = placement;
    }
  }
  return placements;
}

// Stored codes go through currentCode, so a `renamed` override carries an old code
// forward and a code the regions no longer define falls back to the live placement.
// 1.1.0's name-keyed activeObserverRegions is not read: that build was never deployed.
function sanitizeObserverPlaces(raw) {
  const placements = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return placements;
  }
  for (const [rawKey, value] of Object.entries(raw)) {
    const key = normalizeKey(rawKey);
    if (!key || !value || typeof value !== 'object' || typeof value.place !== 'string') {
      continue;
    }
    const place = regionModel ? currentCode(regionModel, value.place) : '';
    if (!place) {
      continue;
    }
    placements[key] = { place, coordinates: Boolean(value.coordinates) };
  }
  return placements;
}

function sessionPlacementFor(session, key) {
  const snapshot = session.activeObserverPlaces;
  return (snapshot && snapshot[key]) || observerScopePlacement(key);
}

// Every place on the path, so a Sonoma observer counts for sonoma, northbay and
// bayarea alike: "observers whose path starts with P" at any depth.
function scopeKeysForPlacement(placement) {
  return placement ? placePathFor(placement.place) : [];
}

// Regions Reached one level down from the scope: the top-level places for All, the
// children of anything else, nothing for a place with no children that have shapes.
// Denominator = children with at least one located observer in the scoring set;
// numerator = children where at least one of them reported. A child with no located
// observer is invisible to the metric rather than counted as a miss: we have no way
// to hear from it.
//
// Placements: coordinates count at every level. An uplink-code placement counts
// at region level (depth 0, the top-level places) only. Each listed code names
// one place, so its region is not in doubt, and an observer that heard the
// message but publishes no position used to leave its region unreached
// (2026-12-09, user decision). Below region level an uplink code says where the
// broker thinks a node is, not where it is, so only coordinates count there.
function scopeRegionCoverage(entries, seenSet, depth) {
  const children = new Map();
  for (const { key, placement } of entries) {
    if (!placement?.place || (!placement.coordinates && depth !== 0)) {
      continue;
    }
    const code = placePathFor(placement.place)[depth];
    if (!code) {
      continue;
    }
    if (!children.has(code)) {
      children.set(code, { code, name: placeEntry(code)?.name || code, observerCount: 0, seenCount: 0 });
    }
    const child = children.get(code);
    child.observerCount += 1;
    if (seenSet.has(key)) {
      child.seenCount += 1;
    }
  }
  const list = [...children.values()].sort(comparePlaces(regionModel));
  return {
    reached: list.filter((entry) => entry.seenCount > 0).length,
    total: list.length,
    places: list,
  };
}

function scoreFor(expectedCount, observedCount, healthMeasured) {
  const percent = Math.round((observedCount / Math.max(1, expectedCount)) * 100);
  const enough = expectedCount >= OBSERVER_MIN_SCORING_SET;
  const healthRated = healthMeasured && enough;
  let healthUnratedReason = null;
  if (healthMeasured && expectedCount === 0) {
    healthUnratedReason = 'no-active-observers';
  } else if (healthMeasured && !enough) {
    healthUnratedReason = 'target-too-small';
  }
  return {
    observedCount,
    expectedCount,
    healthPercent: percent,
    healthMeasured,
    healthRated,
    healthUnratedReason,
    healthLabel: healthLabel(percent, healthMeasured, healthRated),
  };
}

// One score per place that has at least one observer in the scoring set, keyed by
// the place's code. A place with none is simply absent; the client says "no active
// observers" for it.
function sessionScopeScores(session, scoringKeys, seenKeys, healthMeasured, liveListReason = null) {
  const liveListMissing = Boolean(liveListReason);
  const seenSet = new Set(seenKeys.map(normalizeKey));
  const scopes = new Map();
  for (const rawKey of scoringKeys) {
    const key = normalizeKey(rawKey);
    const placement = sessionPlacementFor(session, key);
    for (const code of scopeKeysForPlacement(placement)) {
      if (!scopes.has(code)) {
        scopes.set(code, []);
      }
      scopes.get(code).push({ key, placement });
    }
  }
  const out = {};
  for (const code of [...scopes.keys()].sort()) {
    const entries = scopes.get(code);
    const entry = placeEntry(code);
    const hasShapedChildren = Boolean(entry?.children.some((child) => placeEntry(child)?.polygons.length));
    const observed = entries.filter((item) => seenSet.has(item.key)).length;
    const score = scoreFor(entries.length, observed, healthMeasured);
    if (liveListMissing && healthMeasured) {
      score.healthRated = false;
      score.healthUnratedReason = liveListReason;
      score.healthLabel = healthLabel(score.healthPercent, healthMeasured, false);
      if (liveListReason === 'feeds-down') {
        score.healthPercent = null;
      }
    }
    out[code] = {
      ...score,
      regionCoverage: hasShapedChildren && !liveListMissing ? scopeRegionCoverage(entries, seenSet, entry.depth) : null,
    };
  }
  return out;
}

function observerDisplayLabelForKey(observerKey) {
  const observer = observerState.get(observerKey);
  const profile = observerProfiles.get(observerKey);
  return String(observer?.name || profile?.name || shortKey(observerKey));
}

function topObserverKeys(now = Date.now()) {
  const dayKeys = new Set(recentUtcDayKeys(OBSERVER_TOP_WINDOW_DAYS, now));
  const ranked = [];

  for (const [key, entry] of observerActivityHistory.entries()) {
    const lastPacketAt = Math.max(0, Number(entry?.lastPacketAt || 0));
    if (OBSERVER_RETENTION_MS > 0 && (!lastPacketAt || now - lastPacketAt > OBSERVER_RETENTION_MS)) {
      continue;
    }
    let total = 0;
    for (const dayKey of dayKeys) {
      total += Math.max(0, Math.floor(Number(entry?.days?.[dayKey] || 0)));
    }
    if (total <= 0) {
      continue;
    }
    // Out-of-area observers are excluded outright. An unlocated observer is
    // not: it can still report, so it can still be scored.
    if (!observerIsScoringEligible(key)) {
      continue;
    }
    ranked.push({
      key,
      total,
      lastPacketAt,
      label: observerDisplayLabelForKey(key),
    });
  }

  ranked.sort((left, right) => {
    if (left.total !== right.total) {
      return right.total - left.total;
    }
    if (left.lastPacketAt !== right.lastPacketAt) {
      return right.lastPacketAt - left.lastPacketAt;
    }
    const byLabel = left.label.localeCompare(right.label);
    if (byLabel !== 0) {
      return byLabel;
    }
    return left.key.localeCompare(right.key);
  });

  return ranked.slice(0, OBSERVER_TOP_COUNT).map((entry) => entry.key);
}

function defaultObserverTarget(now = Date.now()) {
  if (KNOWN_OBSERVERS.length > 0) {
    return {
      keys: [...KNOWN_OBSERVERS],
      source: 'configured',
    };
  }
  if (OBSERVER_TARGET_MODE === 'active') {
    const activeKeys = activeObserverKeys(now);
    if (activeKeys.length > 0) {
      return {
        keys: activeKeys,
        source: 'active-window',
      };
    }
  }
  const topKeys = topObserverKeys(now);
  if (topKeys.length > 0) {
    return {
      keys: topKeys,
      source: 'top-window',
    };
  }
  return {
    keys: activeObserverKeys(now),
    source: 'active-window',
  };
}

// A session that has not yet matched a message has nothing to score, so 0% is
// not a result - it is the absence of one. Callers pass measured=false for that
// state and render a placeholder instead of a failing grade.
function healthLabel(percent, measured = true, rated = true) {
  if (!measured) {
    return 'WAITING';
  }
  // Heard, but the target set is too small for the percentage to mean anything.
  if (!rated) {
    return 'NOT RATED';
  }
  if (percent >= 85) {
    return 'VERY HEALTHY';
  }
  if (percent >= 60) {
    return 'GOOD';
  }
  if (percent >= 35) {
    return 'FAIR';
  }
  return 'POOR';
}

function serializeObserver(observer) {
  return {
    key: observer.key,
    // Recomputed rather than read from observer.hash so a width learned after
    // the record was created takes effect without a restart.
    hash: hashFromKeyPrefix(observer.key, observerHashBytes(observer.key)),
    hashBytes: observerHashBytes(observer.key),
    hashBytesConfirmed: observerHashBytesConfirmed(observer.key),
    label: observer.name || shortKey(observer.key),
    name: observer.name || null,
    lat: observer.lat ?? null,
    lon: observer.lon ?? null,
    hasLocation: observer.lat != null && observer.lon != null,
    // null when never learned; also null on legacy profiles persisted before
    // this field existed, even though those do have a location.
    locationUpdatedAt: observer.lat != null && observer.lon != null ? (observer.locationUpdatedAt ?? null) : null,
    // The deepest place's code; the path above it is derived from today's regions
    // (1.2.0). Names are the client's to look up in regionTree.
    place: observer.place ?? null,
    placePath: placePathFor(observer.place),
    regionSource: observer.regionSource ?? null,
    regionInferred: observerRegionIsInferred(observer),
    uplinkCode: observer.uplinkCode ?? null,
    uplinkLabel: uplinkCodes.get(normalizeUplinkCode(observer.uplinkCode))?.label ?? null,
    extraReach: Boolean(observerExtraReach(observer)),
    extraReachLabel: observerExtraReach(observer)?.label ?? null,
    shortKey: shortKey(observer.key),
    packetCount: observer.packetCount,
    firstSeenAt: observer.firstSeenAt,
    lastPacketAt: observer.lastPacketAt,
    isRetained: observerIsRetained(observer),
    isActive: Date.now() - observer.lastPacketAt <= OBSERVER_ACTIVE_WINDOW_MS,
  };
}

function observerIsRetained(observer, now = Date.now()) {
  if (!observer?.lastPacketAt) {
    return false;
  }
  if (OBSERVER_RETENTION_MS <= 0) {
    return true;
  }
  return now - observer.lastPacketAt <= OBSERVER_RETENTION_MS;
}

function serializeObserverForKey(observerKey) {
  const observer = ensureObserverRecord(observerKey);
  if (!observer) {
    return {
      key: observerKey,
      hash: hashFromKeyPrefix(observerKey, observerHashBytes(observerKey)),
      hashBytes: observerHashBytes(observerKey),
      hashBytesConfirmed: observerHashBytesConfirmed(observerKey),
      label: shortKey(observerKey),
      name: null,
      lat: null,
      lon: null,
      hasLocation: false,
      locationUpdatedAt: null,
      place: null,
      placePath: [],
      regionSource: null,
      regionInferred: false,
      uplinkCode: null,
      uplinkLabel: null,
      shortKey: shortKey(observerKey),
      packetCount: 0,
      firstSeenAt: 0,
      lastPacketAt: 0,
      isRetained: false,
      isActive: false,
    };
  }
  return serializeObserver(observer);
}

function observerDirectory() {
  const now = Date.now();
  const defaultKeys = new Set(defaultObserverTarget().keys);
  return [...observerState.values()]
    .filter((observer) => observerIsRetained(observer, now))
    // Out of area excludes the observer outright - no directory entry, no
    // counts, no selection, no map - whenever a code table is loaded.
    .filter((observer) => !observerIsOutOfArea(observer))
    .sort((left, right) => {
      const leftDefault = defaultKeys.has(left.key) ? 1 : 0;
      const rightDefault = defaultKeys.has(right.key) ? 1 : 0;
      if (leftDefault !== rightDefault) {
        return rightDefault - leftDefault;
      }
      const leftLabel = String(left.name || shortKey(left.key));
      const rightLabel = String(right.name || shortKey(right.key));
      const byLabel = leftLabel.localeCompare(rightLabel);
      if (byLabel !== 0) {
        return byLabel;
      }
      return left.key.localeCompare(right.key);
    })
    .map(serializeObserver);
}

// Places holding observers and every ancestor, for the chip rows and the map
// (lib/region-places.js placeTree). An observer placed by its uplink code counts
// toward `inferredCount` at that place and above, never toward a county.
function buildRegionTree(directory) {
  if (!regionModel) {
    return [];
  }
  return placeTree(regionModel, directory
    .filter((observer) => observer.place)
    .map((observer) => ({ place: observer.place, inferred: Boolean(observer.regionInferred) })));
}

function sharePathForSession(session) {
  return `/share/${encodeURIComponent(session.id)}`;
}

function shareUrlForSession(session, request = null) {
  const sharePath = sharePathForSession(session);
  if (!request) {
    return sharePath;
  }
  return `${requestOrigin(request)}${sharePath}`;
}

function observerDisplayLabel(observer, fallbackKey = '') {
  return observer?.name || (fallbackKey ? shortKey(fallbackKey) : '');
}

function observerForPathHop(hop, terminalObserverKey = '') {
  const normalizedHop = normalizePathHop(hop);
  if (!normalizedHop) {
    return null;
  }
  const terminalKey = normalizeKey(terminalObserverKey);
  if (terminalKey && terminalKey.startsWith(normalizedHop)) {
    return observerState.get(terminalKey) || null;
  }
  const matches = [...observerState.values()]
    .filter((observer) => observer?.key?.startsWith(normalizedHop));
  return matches.length === 1 ? matches[0] : null;
}

// Which node each path hop matched, and where that node was, taken once when a
// check closes. Without it a finished result is measured again on every read, so
// its distance moves when a node reports a new position or when a newly heard one
// makes a short path ID ambiguous. Positions are kept rather than a total so the
// headline, the legs and the path map always agree. Hops are keyed by the ID as
// sent; a missing hop matched nothing, or several nodes, and stays that way.
function savePositionsAtClose(session) {
  if (session.status !== 'expired' || session.savedPositions || session.receipts.size === 0) {
    return false;
  }
  const hops = {};
  const nodes = {};
  const checked = new Set();
  const keep = (node) => {
    nodes[node.key] = { name: node.name || '', lat: node.lat ?? null, lon: node.lon ?? null };
  };
  for (const report of session.receipts.values()) {
    const observer = observerState.get(normalizeKey(report.observerKey));
    if (observer) {
      keep(observer);
    }
    for (const rawHop of report.path || []) {
      const hop = normalizePathHop(rawHop);
      if (!hop || checked.has(hop)) {
        continue;
      }
      checked.add(hop);
      // No terminal key: a receiving observer's own hop is matched by its key on
      // read, and must not claim the same ID on another receipt's path.
      const node = observerForPathHop(hop);
      if (node) {
        hops[hop] = node.key;
        keep(node);
      }
    }
  }
  session.savedPositions = { hops, nodes };
  return true;
}

function sanitizeSavedPositions(raw) {
  if (!raw || typeof raw !== 'object' || !raw.nodes || typeof raw.nodes !== 'object') {
    return null;
  }
  const nodes = {};
  for (const [rawKey, value] of Object.entries(raw.nodes)) {
    const key = normalizeKey(rawKey);
    if (key && value && typeof value === 'object') {
      nodes[key] = {
        name: String(value.name || '').trim(),
        lat: normalizeCoordinate(value.lat, 'lat'),
        lon: normalizeCoordinate(value.lon, 'lon'),
      };
    }
  }
  const hops = {};
  for (const [rawHop, rawKey] of Object.entries(raw.hops || {})) {
    const hop = normalizePathHop(rawHop);
    const key = normalizeKey(rawKey);
    if (hop && nodes[key]) {
      hops[hop] = key;
    }
  }
  return { hops, nodes };
}

// The node as it was when the check closed, under its current name (its name then, for
// a result from the store). Null when the closed check had no match, never the live match.
function savedNode(savedPositions, key) {
  const node = key ? savedPositions.nodes[key] : null;
  if (!node) {
    return null;
  }
  const name = savedPositions.namesFixed ? node.name : observerState.get(key)?.name || node.name;
  return { key, name, lat: node.lat, lon: node.lon };
}

function nodeForPathHop(hop, terminalObserverKey, savedPositions) {
  if (!savedPositions) {
    return observerForPathHop(hop, terminalObserverKey);
  }
  const normalizedHop = normalizePathHop(hop);
  if (!normalizedHop) {
    return null;
  }
  const terminalKey = normalizeKey(terminalObserverKey);
  return savedNode(
    savedPositions,
    terminalKey && terminalKey.startsWith(normalizedHop) ? terminalKey : savedPositions.hops[normalizedHop],
  );
}

function distanceKmBetween(left, right) {
  if (
    left?.lat == null || left?.lon == null ||
    right?.lat == null || right?.lon == null
  ) {
    return null;
  }
  const earthRadiusKm = 6371.0088;
  const toRadians = (value) => (Number(value) * Math.PI) / 180;
  const leftLat = toRadians(left.lat);
  const rightLat = toRadians(right.lat);
  const latDelta = toRadians(Number(right.lat) - Number(left.lat));
  const lonDelta = toRadians(Number(right.lon) - Number(left.lon));
  const a = Math.sin(latDelta / 2) ** 2
    + Math.cos(leftLat) * Math.cos(rightLat) * Math.sin(lonDelta / 2) ** 2;
  return earthRadiusKm * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function convertDistance(km) {
  if (!Number.isFinite(km)) {
    return null;
  }
  return DISTANCE_UNIT === 'km' ? km : km * 0.621371;
}

function formatDistance(value) {
  if (!Number.isFinite(value)) {
    return '';
  }
  const rounded = value < 10 ? Math.round(value * 10) / 10 : Math.round(value);
  return `${rounded.toLocaleString('en-US')} ${DISTANCE_UNIT}`;
}

// One entry per hop in the packet's recorded path, resolved to a name where the
// hash unambiguously identifies a known node. Serialized so every view - card,
// drawer, share page - names the same repeaters instead of each one re-deriving
// them from bare hashes, or showing the hash alone.
function receiptPathHops(report, savedPositions = null) {
  const path = Array.isArray(report?.path)
    ? report.path.map(normalizePathHop).filter(Boolean)
    : [];
  const terminalKey = normalizeKey(report?.observerKey);
  return path.map((hop, index) => {
    const observer = nodeForPathHop(hop, report?.observerKey, savedPositions);
    const isTerminal = index === path.length - 1 && Boolean(terminalKey) && terminalKey.startsWith(hop);
    return {
      hash: hop,
      // Falls back to the hash itself, so an unresolved hop still reads as the
      // only thing actually known about it rather than as a blank chip.
      label: observerDisplayLabel(observer, observer?.key || '') || hop,
      // Full public key of the node this prefix resolved to, so the client can
      // link the hop out to CoreScope. Empty when the prefix matched nothing or
      // matched several nodes -- observerForPathHop refuses to guess, and a
      // guessed key would link to the wrong node's page.
      key: observer?.key || '',
      resolved: Boolean(observer),
      hasLocation: observer?.lat != null && observer?.lon != null,
      // Position of the one node this prefix resolved to, for the receipt path
      // map. Null whenever the hop is unresolved or ambiguous: a candidate's
      // position would draw a guess as though it were the route.
      lat: observer?.lat != null && observer?.lon != null ? Number(observer.lat) : null,
      lon: observer?.lat != null && observer?.lon != null ? Number(observer.lon) : null,
      isTerminal,
    };
  });
}

function receiptDistanceEstimate(report, savedPositions = null) {
  const path = Array.isArray(report?.path)
    ? report.path.map(normalizePathHop).filter(Boolean)
    : [];
  const resolved = path
    .map((hop, index) => ({
      hop,
      index,
      observer: nodeForPathHop(hop, report.observerKey, savedPositions),
      hasLocation: false,
    }))
    .map((entry) => ({
      ...entry,
      hasLocation: entry.observer?.lat != null && entry.observer?.lon != null,
    }));
  const located = resolved.filter((entry) => entry.hasLocation);
  const segments = [];
  const viaBridge = Boolean(report?.viaBridge);
  const bridgeHopIndex = viaBridge ? sanitizeBridgeHopIndex(report?.bridgeHopIndex, path) : null;
  if (viaBridge && bridgeHopIndex == null) {
    // A bridged copy whose bridge leg cannot be found: any leg might be the bridge,
    // so no total would be honest.
    return {
      distance: null,
      distanceText: '',
      segments: [],
      crowFlies: null,
      spannedHopCount: 0,
      locatedHopCount: located.length,
      estimatedSegmentCount: 0,
      bridgeLeg: null,
    };
  }
  let bridgeLeg = null;
  if (bridgeHopIndex != null) {
    const from = resolved[bridgeHopIndex];
    const to = resolved[bridgeHopIndex + 1];
    bridgeLeg = {
      fromHash: from.hop,
      toHash: to.hop,
      fromLabel: from.observer ? observerDisplayLabel(from.observer, from.observer.key) : '',
      toLabel: to.observer ? observerDisplayLabel(to.observer, to.observer.key) : '',
      fromKey: from.observer?.key || '',
      toKey: to.observer?.key || '',
    };
  }
  for (let index = 1; index < located.length; index += 1) {
    const from = located[index - 1];
    const to = located[index];
    if (from.observer.key === to.observer.key) {
      continue;
    }
    // The leg across the bridge is not a radio hop. A leg between located hops
    // that spans it is left out, so the total covers only the radio parts.
    if (bridgeHopIndex != null && from.index <= bridgeHopIndex && to.index > bridgeHopIndex) {
      continue;
    }
    const km = distanceKmBetween(from.observer, to.observer);
    const distance = convertDistance(km);
    if (!Number.isFinite(distance)) {
      continue;
    }
    // The hops this leg jumps over, carried as identities rather than only a
    // count. Three different situations land here and only the first has a
    // name: the prefix matched exactly one observer that has no coordinates;
    // the prefix matched nothing; or the prefix matched several observers, in
    // which case observerForPathHop refuses to guess. The hash is the one fact
    // known in all three, so it is always carried and the label may be empty.
    const skippedHops = resolved
      .slice(from.index + 1, to.index)
      .map((entry) => ({
        hash: entry.hop,
        label: entry.observer ? observerDisplayLabel(entry.observer, entry.observer.key) : '',
        key: entry.observer?.key || '',
      }));
    segments.push({
      fromHash: from.hop,
      toHash: to.hop,
      fromLabel: observerDisplayLabel(from.observer, from.observer.key),
      toLabel: observerDisplayLabel(to.observer, to.observer.key),
      // Both endpoints are located, so both are resolved by definition and
      // always carry a key. Carried so each leg endpoint can link to its node.
      fromKey: from.observer.key,
      toKey: to.observer.key,
      skippedHops,
      skippedHopCount: Math.max(0, to.index - from.index - 1),
      estimated: to.index - from.index > 1,
      distance,
      distanceText: formatDistance(distance),
    });
  }
  const distance = segments.reduce((sum, segment) => sum + segment.distance, 0);
  // Straight-line span between the two ends of the measured chain. Deliberately
  // NOT derived from the legs: a path that doubles back sums to far more than it
  // spans, and that difference is the interesting part.
  const first = located[0];
  const last = located[located.length - 1];
  // How many hops the mileage actually spans, which is not the leg count when
  // hops in between have no position. Measured first-located to last-located on
  // purpose: unresolved hops trailing past the last located one are covered by
  // no leg and contribute no distance, so counting them would overstate it.
  const spannedHopCount = segments.length === 0 || !first || !last
    ? 0
    : (bridgeLeg
      ? segments.reduce((sum, segment) => sum + segment.skippedHopCount + 1, 0)
      : last.index - first.index);
  let crowFlies = null;
  // No end-to-end line across a bridge: it would measure the bridge, not radio.
  if (!bridgeLeg && segments.length > 0 && first && last && first.observer.key !== last.observer.key) {
    const crowValue = convertDistance(distanceKmBetween(first.observer, last.observer));
    if (Number.isFinite(crowValue)) {
      crowFlies = {
        distance: crowValue,
        distanceText: formatDistance(crowValue),
        fromHash: first.hop,
        toHash: last.hop,
        fromLabel: observerDisplayLabel(first.observer, first.observer.key),
        toLabel: observerDisplayLabel(last.observer, last.observer.key),
      };
    }
  }
  return {
    distance: segments.length > 0 ? distance : null,
    distanceText: segments.length > 0 ? formatDistance(distance) : '',
    segments,
    crowFlies,
    spannedHopCount,
    locatedHopCount: located.length,
    estimatedSegmentCount: segments.filter((segment) => segment.estimated).length,
    bridgeLeg,
  };
}

function observerSpanDistanceEstimate(reports, savedPositions = null) {
  const locatedReceipts = reports
    .map((report) => {
      const observer = savedPositions
        ? savedNode(savedPositions, report.observerKey)
        : observerState.get(report.observerKey);
      return observer?.lat != null && observer?.lon != null
        ? { report, observer }
        : null;
    })
    .filter(Boolean);
  let best = null;
  for (let leftIndex = 0; leftIndex < locatedReceipts.length; leftIndex += 1) {
    for (let rightIndex = leftIndex + 1; rightIndex < locatedReceipts.length; rightIndex += 1) {
      const left = locatedReceipts[leftIndex];
      const right = locatedReceipts[rightIndex];
      const distance = convertDistance(distanceKmBetween(left.observer, right.observer));
      if (!Number.isFinite(distance) || distance <= 0) {
        continue;
      }
      if (!best || distance > best.distance) {
        best = {
          distance,
          distanceText: formatDistance(distance),
          fromLabel: observerDisplayLabel(left.observer, left.report.observerKey),
          toLabel: observerDisplayLabel(right.observer, right.report.observerKey),
        };
      }
    }
  }
  return best;
}

// ─── One feed down (1.6.0) ───────────────────────────────────────────────────
// An observer whose only feed was down when a message went out could not report
// it, so it is left out of that check's score whether or not it heard. Which
// feeds were down is settled FEED_WINDOW_MS after the first receipt and stored
// with the check. It can be corrected once while the check is open, because the
// relay only finds out that a connected feed was silent some time afterwards.

function sanitizeFeedOutcome(raw) {
  const matchedAt = Number(raw?.matchedAt) || 0;
  if (!matchedAt) {
    return null;
  }
  return {
    matchedAt,
    fixedAt: Number(raw.fixedAt) || 0,
    corrected: Boolean(raw.corrected),
    down: dedupe((Array.isArray(raw.down) ? raw.down : []).map((name) => relaySource({ _relay: { source: name } }))
      .filter(Boolean)),
    all: Boolean(raw.all),
    absent: Boolean(raw.absent),
    leftOut: dedupe((Array.isArray(raw.leftOut) ? raw.leftOut : []).map(normalizeKey).filter(Boolean)),
  };
}

// A new send of the same code gets its own outcome; a stored one never carries over.
function sessionFeedOutcome(session) {
  return session?.feedOutcome && session.feedOutcome.matchedAt === session.matchedAt ? session.feedOutcome : null;
}

// Remembers which feed delivered an observer's message. The relay tags only the
// feed that was first, so one message says little and a day of them says enough.
function noteObserverFeed(observerKey, envelope, now = Date.now()) {
  const source = FEED_HEALTH_URL ? relaySource(envelope) : '';
  const key = normalizeKey(observerKey);
  if (!source || !key) {
    return;
  }
  const entry = observerActivityHistory.get(key) || { days: {}, lastPacketAt: 0 };
  const previous = Number(entry.feeds?.[source] || 0);
  entry.feeds = { ...(entry.feeds || {}), [source]: now };
  observerActivityHistory.set(key, entry);
  if (now - previous > 10 * 60 * 1000) {
    scheduleObserverActivityWrite();
  }
}

// True when every feed known to carry this observer is in `down`. An observer
// with no known feed is not left out: nothing says it could not report.
function observerOnlyOnFeeds(observerKey, down, now = Date.now()) {
  const names = Object.keys(recentFeeds(observerActivityHistory.get(observerKey)?.feeds, now));
  return names.length > 0 && names.every((name) => down.includes(name));
}

function feedLeftOutKeys(session, down) {
  return dedupe([
    ...(session.activeObserverKeys || []),
    ...(session.expectedObserverKeys || []),
    ...session.receipts.keys(),
  ].map(normalizeKey)).filter((key) => key && observerOnlyOnFeeds(key, down));
}

function feedHasAbsentObservers(down) {
  return [...observerActivityHistory.keys()].some((key) => {
    const observer = observerState.get(key);
    return observer && !observerIsOutOfArea(observer) && !observerExtraReach(observer)
      && observerOnlyOnFeeds(key, down);
  });
}

// Works out, or corrects, which feeds were down for a check. `closing` settles it
// early for a message heard in the last seconds of a code. Returns true on change.
function updateFeedOutcome(session, now = Date.now(), closing = false) {
  if (!FEED_HEALTH_URL || !session.matchedAt || session.allowlistEnabled) {
    return false;
  }
  const readAt = feedHealth.lastGoodAt();
  const previous = sessionFeedOutcome(session);
  if (previous?.fixedAt && (previous.corrected || now >= session.expiresAt)) {
    return false;
  }
  const found = feedHealth.downDuring(session.matchedAt - FEED_WINDOW_MS, session.matchedAt + FEED_WINDOW_MS);
  // Nothing read since the message: nothing is known, unless our own link was down.
  if (readAt < session.matchedAt && !found.all) {
    return false;
  }
  const down = dedupe([...(previous?.down || []), ...found.down]).sort();
  const all = Boolean(previous?.all) || found.all;
  const grew = all !== Boolean(previous?.all) || down.length !== (previous?.down || []).length;
  const settled = closing || readAt >= session.matchedAt + FEED_WINDOW_MS;
  if (previous?.fixedAt && !grew) {
    return false;
  }
  if (!settled && !grew && !down.length) {
    return false;
  }
  const leftOut = all || !down.length ? [] : feedLeftOutKeys(session, down);
  const next = {
    matchedAt: session.matchedAt,
    fixedAt: previous?.fixedAt || (settled ? now : 0),
    corrected: Boolean(previous?.fixedAt),
    down,
    all,
    leftOut,
    // The feed was already down so long that its observers had left the live list.
    absent: !all && down.length > 0 && leftOut.length === 0 && feedHasAbsentObservers(down),
  };
  if (JSON.stringify(next) === JSON.stringify(previous)) {
    return false;
  }
  session.feedOutcome = next;
  if (grew) {
    logger.info(`[feeds] ${session.code}: ${joinNames(down.map(feedHealth.feedLabel)) || 'relay'} down when sent, `
      + `${all ? 'not rated' : `${leftOut.length} observer${leftOut.length === 1 ? '' : 's'} left out`}`
      + `${next.corrected ? ' (corrected)' : ''}`);
  }
  return true;
}

// An observer that was not on the list when the outcome was fixed, reporting later.
function leaveOutLateReceipt(session, observerKey) {
  const outcome = sessionFeedOutcome(session);
  if (!outcome || outcome.all || !outcome.down.length || outcome.leftOut.includes(observerKey)
    || (session.activeObserverKeys || []).includes(observerKey)
    || !observerOnlyOnFeeds(observerKey, outcome.down)) {
    return;
  }
  outcome.leftOut = [...outcome.leftOut, observerKey];
}

function updateOpenFeedOutcomes(now = Date.now()) {
  let changed = false;
  for (const session of sessions.values()) {
    if (session.status !== 'expired' && now < session.expiresAt) {
      changed = updateFeedOutcome(session, now) || changed;
    }
  }
  if (changed) {
    scheduleResultsWrite();
  }
  return changed;
}

// One read of the relay's /health: the parsed body, or null when it failed.
function applyFeedHealth(body, now = Date.now()) {
  if (body) {
    feedHealth.apply(body, now);
  }
  const { state, feeds } = feedHealth.status(now);
  const summary = `${state}:${feeds.filter((feed) => feed.up === false).map((feed) => feed.label).join(', ')}`;
  const stateChanged = summary !== feedHealthState;
  if (stateChanged) {
    feedHealthState = summary;
    logger.info(`[feeds] ${state}${state === 'partial' ? `, down: ${summary.slice('partial:'.length)}` : ''}`);
  }
  if (updateOpenFeedOutcomes(now) || stateChanged) {
    broadcastSnapshot(true);
  }
}

async function pollFeedHealth() {
  let body = null;
  try {
    // 503 is the relay's normal answer while a feed is down; the body still counts.
    const response = await fetch(FEED_HEALTH_URL, { signal: AbortSignal.timeout(FEED_HEALTH_TIMEOUT_MS) });
    body = await response.json();
  } catch (error) {
    logger.debug(`[feeds] health read failed: ${error.message}`);
  }
  applyFeedHealth(body);
}

// The observer's part of a receipt while the app holds the check. Recomputed at
// serialize time, like serializeObserver, so a receipt shows the observer's own
// confirmed path hash width. report.observerHash is whatever width was current when the
// packet arrived, and persisted sessions can carry a narrower value from before the
// width was learned.
function liveReceiptObserver(report) {
  const observer = observerState.get(report.observerKey);
  return {
    observerHash:
      hashFromKeyPrefix(report.observerKey, observerHashBytes(report.observerKey))
      || report.observerHash,
    observerHashBytes: observerHashBytes(report.observerKey),
    observerHashBytesConfirmed: observerHashBytesConfirmed(report.observerKey),
    observerLabel: observer?.name || report.observerLabel,
    observerName: observer?.name || report.observerName,
  };
}

function serializeReceipt(report, savedPositions, observer) {
  const distanceEstimate = receiptDistanceEstimate(report, savedPositions);
  return {
    observerKey: report.observerKey,
    ...observer,
    observerShortKey: shortKey(report.observerKey),
    // Set below, once the scoring mode is known.
    extraReach: false,
    extraReachLabel: null,
    firstSeenAt: report.firstSeenAt,
    lastSeenAt: report.lastSeenAt,
    count: report.count,
    topic: report.topic,
    messageHash: report.messageHash,
    meshcoreScopes: recordedMeshcoreScopes(report.meshcoreScopes),
    packetType: report.packetType,
    channelName: report.channelName,
    ...signalReadings(report),
    duration: airtimeOrNull(report.duration),
    path: report.path,
    pathHops: receiptPathHops(report, savedPositions),
    pathDistance: distanceEstimate.distance,
    pathDistanceText: distanceEstimate.distanceText,
    pathDistanceSegments: distanceEstimate.segments,
    pathCrowFlies: distanceEstimate.crowFlies,
    pathSpannedHopCount: distanceEstimate.spannedHopCount,
    pathLocatedHopCount: distanceEstimate.locatedHopCount,
    viaBridge: Boolean(report.viaBridge),
    bridgeHopIndex: report.viaBridge ? sanitizeBridgeHopIndex(report.bridgeHopIndex, report.path) : null,
    pathBridgeLeg: distanceEstimate.bridgeLeg,
  };
}

function setDisplayDistances(reports, savedPositions) {
  for (const report of reports) {
    if (report.pathDistance != null && Number.isFinite(Number(report.pathDistance))) {
      report.displayDistance = report.pathDistance;
      report.displayDistanceText = report.pathDistanceText;
      report.displayDistanceSource = 'path';
      continue;
    }
    // No observer-span fallback. It reported the distance to the farthest OTHER
    // observer that also heard the packet, which is a property of the observer
    // set, not of this receipt's path - so it read as this packet's travel
    // distance while naming the same outlier node on nearly every card. When the
    // path cannot be measured, say which hops are missing position instead of
    // substituting an unrelated number.
    report.displayDistance = null;
    report.displayDistanceText = '';
    report.displayDistanceSource = '';
    report.displayDistanceLabel = '';
    const hops = receiptPathHops(report, savedPositions);
    const unlocated = hops.filter((hop) => !hop.hasLocation).length;
    if (report.viaBridge && report.bridgeHopIndex == null) {
      report.pathDistanceNote = 'Heard via a bridge, and the bridge leg is not known, so distance is not estimated.';
    } else if (report.viaBridge) {
      report.pathDistanceNote = 'Heard via a bridge, and its radio legs could not be measured.';
    } else if (hops.length === 0) {
      report.pathDistanceNote = 'No path recorded, so distance cannot be estimated.';
    } else if (hops.length === 1) {
      // A one-element path is the receiving observer itself: the packet arrived
      // with no repeater hop, and the sender's position is not carried in the
      // path, so there is no leg to measure even though the hop is located.
      report.pathDistanceNote = 'Heard with no repeater hop, so there is no leg to measure.';
    } else {
      report.pathDistanceNote = `Distance not estimated: ${unlocated} of ${hops.length} hops `
        + `${unlocated === 1 ? 'has' : 'have'} no known position.`;
    }
  }
}

function headlineDistance(reports, savedPositions) {
  // Radio only: a bridged receipt's distance is never the headline figure.
  const longestPacketDistance = reports
    .filter((report) => !report.viaBridge)
    .map((report) => Number(report.pathDistance))
    .filter((value) => Number.isFinite(value))
    .reduce((max, value) => Math.max(max, value), 0);
  const observerSpanDistance = longestPacketDistance > 0
    ? null
    : observerSpanDistanceEstimate(reports, savedPositions);
  const bestDistance = longestPacketDistance > 0
    ? longestPacketDistance
    : Number(observerSpanDistance?.distance || 0);
  return {
    longestPacketDistance: bestDistance > 0 ? bestDistance : null,
    longestPacketDistanceText: bestDistance > 0 ? formatDistance(bestDistance) : '',
    longestPacketDistanceSource: longestPacketDistance > 0
      ? 'path'
      : (observerSpanDistance ? 'observer-span' : ''),
    longestPacketDistancePair: observerSpanDistance
      ? {
          fromLabel: observerSpanDistance.fromLabel,
          toLabel: observerSpanDistance.toLabel,
        }
      : null,
  };
}

function serializeSession(session, request = null) {
  // Null while the check is open: the distance grows as reports arrive.
  const savedPositions = session.savedPositions || null;
  const allReports = [...session.receipts.values()]
    .sort((left, right) => left.firstSeenAt - right.firstSeenAt)
    .map((report) => serializeReceipt(report, savedPositions, liveReceiptObserver(report)));

  const expected = dedupe((session.expectedObserverKeys || []).map(normalizeKey));
  // Out-of-area observers are never shown or scored, so their receipts are
  // dropped here too (read live, so retained results follow the current file).
  // An explicit allowlist is the user's own choice and is kept verbatim.
  const reports = session.allowlistEnabled && expected.length > 0
    ? allReports.filter((report) => expected.includes(normalizeKey(report.observerKey)))
    : allReports.filter((report) => !observerIsOutOfArea(observerState.get(normalizeKey(report.observerKey))));
  setDisplayDistances(reports, savedPositions);
  // Extra reach: a receipt from an extra-reach observer is shown, and its path
  // still counts toward repeaters and distance, because it is a real radio
  // hearing. It never enters the score: not the heard count, not the
  // denominator, not any scope score. Classification is read live, so it
  // applies to retained results too. An explicit allowlist is the user's own
  // choice and is scored verbatim, extra reach or not.
  const allowlistScored = Boolean(session.allowlistEnabled && expected.length > 0);
  const extraReachByKey = new Map();
  for (const report of reports) {
    const key = normalizeKey(report.observerKey);
    const extra = allowlistScored ? null : observerExtraReach(observerState.get(key));
    if (extra) {
      report.extraReach = true;
      report.extraReachLabel = extra.label;
      extraReachByKey.set(key, extra.label);
    }
  }
  const heardAll = dedupe(reports.map((report) => normalizeKey(report.observerKey)));
  // Left out because its only feed was down. Extra reach was never scored, so it
  // keeps its own label.
  const feedOutcome = allowlistScored ? null : sessionFeedOutcome(session);
  const feedsAllDown = Boolean(feedOutcome?.all);
  const feedDownKeys = new Set(
    (feedsAllDown ? [] : feedOutcome?.leftOut || []).filter((key) => !extraReachByKey.has(key)),
  );
  for (const report of reports) {
    if (feedDownKeys.has(normalizeKey(report.observerKey))) {
      report.feedDown = true;
    }
  }
  const seen = heardAll.filter((key) => !extraReachByKey.has(key) && !feedDownKeys.has(key));
  const repeaters = dedupe(
    reports.flatMap((report) =>
      Array.isArray(report.path)
        ? report.path
          .slice(0, Math.max(0, report.path.length - 1))
          .map(normalizePathHop)
          .filter(Boolean)
        : []
    ),
  );
  // Scoring set. An explicit allowlist is the user's own choice of denominator
  // and is used verbatim. Otherwise the denominator is the set of scoring-
  // eligible observers that were active when the session was created, unioned
  // with anyone who actually reported. The union matters twice over: an observer
  // that woke up mid-session can never push the score above 100%, and dropping
  // the old Math.max(..., seen.length) removes the bug where any well-heard
  // message landed on exactly 100% because seen became its own denominator.
  // activeObserverKeys is absent on sessions retained from an older build, so
  // those fall back to the former top-N roster.
  const activeAtStart = dedupe((session.activeObserverKeys || []).map(normalizeKey))
    // Sessions created before a code was classified snapshotted those observers
    // as active; extra-reach and out-of-area ones leave the denominator on the
    // next read.
    .filter((key) => observerIsScoringEligible(key));
  // Still nobody live when the message arrived: there is no honest denominator,
  // so the score is withheld and only the heard count is reported.
  const liveListMissing = Boolean(session.liveListEmptyAtCreation) && !allowlistScored && activeAtStart.length === 0;
  const scoringBaseline = OBSERVER_TARGET_MODE === 'active' && activeAtStart.length > 0
    ? activeAtStart
    : (liveListMissing ? [] : expected);
  const scorable = (keys) => dedupe(keys)
    .filter((key) => !extraReachByKey.has(key) && !observerKeyIsExtraReach(key));
  // With every feed down there is no honest denominator either: only who heard it.
  const scoringKeys = allowlistScored
    ? expected
    : scorable([...(feedsAllDown ? [] : scoringBaseline), ...seen]).filter((key) => !feedDownKeys.has(key));
  const leftOutKeys = feedDownKeys.size === 0
    ? []
    : scorable([...scoringBaseline, ...heardAll]).filter((key) => feedDownKeys.has(key));
  const denominator = Math.max(1, scoringKeys.length);
  const percent = Math.round((seen.length / denominator) * 100);
  const seenSet = new Set(seen);
  const regionCoverage = scopeRegionCoverage(
    scoringKeys.map((key) => ({ key, placement: sessionPlacementFor(session, key) })),
    seenSet,
    0,
  );
  // Nothing has been heard and no message has matched yet: the score is not zero,
  // it is undefined. matchedAt means the test message did land, so a genuine 0%
  // after that is a real (bad) result and stays scored.
  const healthMeasured = seen.length > 0 || Boolean(session.matchedAt);
  // A hand-picked or single-observer target is a reachability check, not a health
  // measurement. Report what was heard, withhold the grade, and say why.
  const scoringSetTooSmall = scoringKeys.length < OBSERVER_MIN_SCORING_SET;
  const healthRated = healthMeasured && !scoringSetTooSmall && !liveListMissing && !feedsAllDown;
  let healthUnratedReason = null;
  if (healthMeasured && feedsAllDown) {
    healthUnratedReason = 'feeds-down';
  } else if (healthMeasured && liveListMissing) {
    healthUnratedReason = session.liveListSettleAt && Date.now() < session.liveListSettleAt
      ? 'live-list-loading'
      : 'live-list-empty';
  } else if (healthMeasured && scoringSetTooSmall) {
    healthUnratedReason = 'target-too-small';
  }

  return {
    id: session.id,
    code: session.code,
    createdAt: session.createdAt,
    expiresAt: session.expiresAt,
    resultExpiresAt: shareDeadline(session),
    status: session.status,
    instructions: `Send the code ${session.code} as a message in the ${testChannelLabel} channel.`,
    useCount: session.useCount,
    maxUses: session.maxUses,
    usesRemaining: Math.max(0, session.maxUses - session.useCount),
    allowlistEnabled: Boolean(session.allowlistEnabled),
    messageHash: session.messageHash,
    matchedAt: session.matchedAt,
    sender: session.sender,
    messageBody: session.messageBody,
    channelHash: session.channelHash,
    channelName: session.channelName,
    // Regional channel (#slo-healthcheck): the scope the sender meant, and how the heard
    // copies compare with it. Null on the primary channel.
    intendedScope: intendedScopeForChannel(session.channelName),
    scopeCheck: compareIntendedScope(intendedScopeForChannel(session.channelName), reports),
    observedCount: seen.length,
    repeaterCount: repeaters.length,
    distanceUnit: DISTANCE_UNIT,
    ...headlineDistance(reports, savedPositions),
    expectedCount: denominator,
    // Heard beyond the scored area; never part of expectedCount or healthPercent.
    extraReach: {
      count: extraReachByKey.size,
      observers: [...extraReachByKey.entries()].map(([key, label]) => ({
        key,
        label: observerState.get(key)?.name || shortKey(key),
        area: label,
      })),
    },
    ...(feedOutcome?.down.length || feedsAllDown
      ? {
          feedOutage: {
            down: feedOutcome.down.map(feedHealth.feedLabel),
            all: feedsAllDown,
            absent: Boolean(feedOutcome.absent),
            observers: leftOutKeys.map((key) => ({
              key,
              label: observerState.get(key)?.name || shortKey(key),
              heard: heardAll.includes(key),
            })),
          },
        }
      : {}),
    regionCoverage: liveListMissing || feedsAllDown ? null : regionCoverage,
    // Keyed by place code (`bayarea`, `northbay`, `sonoma`); same fields as the
    // top-level score, which is always the All score.
    scopeScores: sessionScopeScores(session, scoringKeys, seen, healthMeasured,
      liveListMissing || feedsAllDown ? healthUnratedReason : null),
    // Empty, not 100, when every feed was down: the target is only who heard it.
    healthPercent: feedsAllDown ? null : percent,
    healthMeasured: healthMeasured,
    healthRated,
    healthUnratedReason,
    minScoringSet: OBSERVER_MIN_SCORING_SET,
    healthLabel: healthLabel(percent, healthMeasured, healthRated),
    expectedObserverSource: session.expectedObserverSource,
    sharePath: sharePathForSession(session),
    shareUrl: shareUrlForSession(session, request),
    expectedObservers: scoringKeys.map((key) => {
      const observer = observerState.get(key);
      return {
        key,
        hash: hashFromKeyPrefix(key, observerHashBytes(key)),
        hashBytes: observerHashBytes(key),
        hashBytesConfirmed: observerHashBytesConfirmed(key),
        label: observer?.name || shortKey(key),
        seen: seen.includes(key),
      };
    }),
    receipts: reports,
  };
}

// A result page from the store, for a check the app no longer holds. The score, regions,
// names and positions are the ones copied when it closed; the paths and distances are
// worked out from them by the same code as any other result.
function serializeSavedResult({ session: row, observers, receipts, hops, scopes }, request = null) {
  const list = (text) => JSON.parse(text || 'null') || [];
  const nodeOf = ({ name, lat, lon }) => ({ name, lat, lon });
  const details = new Map(observers.map((observer) => [observer.key, observer]));
  const savedPositions = {
    hops: Object.fromEntries(hops.map((entry) => [entry.hop, entry.key])),
    nodes: Object.fromEntries([...observers, ...hops].map((entry) => [entry.key, nodeOf(entry)])),
    namesFixed: true,
  };
  const label = (observer) => observer.name || shortKey(observer.key);
  // Copies made before the outage was kept have none.
  const feedOutcome = row.allowlist_enabled ? null : sessionFeedOutcome({
    matchedAt: row.matched_at, feedOutcome: sanitizeFeedOutcome(JSON.parse(row.feed_outcome || 'null')),
  });
  const feedLeftOut = feedOutcome && !feedOutcome.all
    ? observers.filter((observer) => observer.extra_reach_label == null && feedOutcome.leftOut.includes(observer.key))
    : [];
  // The page's list leaves out observers beyond the area, and so do these.
  const reports = receipts.filter((receipt) => details.has(receipt.key)).map((receipt) => {
    const observer = details.get(receipt.key);
    const report = {
      observerKey: receipt.key,
      firstSeenAt: receipt.first_heard_at,
      lastSeenAt: receipt.last_heard_at,
      count: receipt.heard_count,
      topic: receipt.topic,
      messageHash: normalizeMessageHash(receipt.message_hash),
      meshcoreScopes: list(receipt.meshcore_scopes),
      packetType: receipt.packet_type,
      channelName: receipt.channel_name,
      rssi: receipt.rssi,
      snr: receipt.snr,
      duration: receipt.duration,
      path: list(receipt.path),
      viaBridge: Boolean(receipt.via_bridge),
      bridgeHopIndex: receipt.bridge_hop_index,
    };
    return {
      ...serializeReceipt(report, savedPositions, {
        observerHash: hashFromKeyPrefix(receipt.key, observer.hash_bytes) || receipt.observer_hash,
        observerHashBytes: observer.hash_bytes,
        observerHashBytesConfirmed: Boolean(observer.hash_bytes_confirmed),
        observerLabel: observer.name || receipt.observer_name,
        observerName: observer.name || receipt.observer_name,
      }),
      extraReach: observer.extra_reach_label != null,
      extraReachLabel: observer.extra_reach_label,
      ...(feedLeftOut.includes(observer) ? { feedDown: true } : {}),
    };
  });
  setDisplayDistances(reports, savedPositions);
  const heard = new Set(reports.map((report) => report.observerKey));
  const extra = observers.filter((observer) => observer.extra_reach_label != null);
  const measured = Boolean(row.score_measured);
  const rated = Boolean(row.score_rated);
  const session = { id: row.session_id, code: row.code, createdAt: row.created_at, matchedAt: row.matched_at };
  const intendedScope = intendedScopeForChannel(row.channel_name);
  return {
    ...session,
    expiresAt: row.expires_at,
    resultExpiresAt: shareDeadline(session),
    status: 'expired',
    instructions: `Send the code ${row.code} as a message in the ${testChannelLabel} channel.`,
    useCount: row.use_count,
    maxUses: row.max_uses,
    usesRemaining: Math.max(0, row.max_uses - row.use_count),
    allowlistEnabled: Boolean(row.allowlist_enabled),
    messageHash: normalizeMessageHash(row.message_hash),
    sender: row.sender,
    messageBody: row.message_body,
    channelHash: row.channel_hash,
    channelName: row.channel_name,
    intendedScope,
    scopeCheck: compareIntendedScope(intendedScope, reports),
    observedCount: row.heard_count,
    repeaterCount: row.repeater_count,
    distanceUnit: DISTANCE_UNIT,
    ...headlineDistance(reports, savedPositions),
    expectedCount: row.expected_count,
    extraReach: {
      count: extra.length,
      observers: extra.map((observer) => ({
        key: observer.key, label: label(observer), area: observer.extra_reach_label,
      })),
    },
    ...(feedOutcome?.down.length || feedOutcome?.all
      ? {
          feedOutage: {
            down: feedOutcome.down.map(feedHealth.feedLabel),
            all: feedOutcome.all,
            absent: feedOutcome.absent,
            observers: feedLeftOut.map((observer) => ({
              key: observer.key, label: label(observer), heard: heard.has(observer.key),
            })),
          },
        }
      : {}),
    regionCoverage: JSON.parse(row.region_coverage || 'null'),
    scopeScores: Object.fromEntries(scopes.map((scope) => [scope.scope, {
      observedCount: scope.heard_count,
      expectedCount: scope.expected_count,
      healthPercent: scope.score_percent,
      healthMeasured: Boolean(scope.measured),
      healthRated: Boolean(scope.rated),
      healthUnratedReason: scope.unrated_reason,
      healthLabel: scope.label,
      regionCoverage: JSON.parse(scope.coverage || 'null'),
    }])),
    healthPercent: row.score_percent,
    healthMeasured: measured,
    healthRated: rated,
    healthUnratedReason: row.unrated_reason,
    minScoringSet: OBSERVER_MIN_SCORING_SET,
    healthLabel: healthLabel(row.score_percent, measured, rated),
    expectedObserverSource: row.expected_source,
    sharePath: sharePathForSession(session),
    shareUrl: shareUrlForSession(session, request),
    expectedObservers: observers.filter((observer) => observer.scored).map((observer) => ({
      key: observer.key,
      hash: hashFromKeyPrefix(observer.key, observer.hash_bytes),
      hashBytes: observer.hash_bytes,
      hashBytesConfirmed: Boolean(observer.hash_bytes_confirmed),
      label: label(observer),
      seen: heard.has(observer.key),
    })),
    // What the page lists and maps, in place of today's observers.
    savedObservers: observers.map((observer) => ({
      key: observer.key,
      hash: hashFromKeyPrefix(observer.key, observer.hash_bytes),
      hashBytes: observer.hash_bytes,
      hashBytesConfirmed: Boolean(observer.hash_bytes_confirmed),
      label: label(observer),
      name: observer.name || null,
      lat: observer.lat,
      lon: observer.lon,
      hasLocation: observer.lat != null && observer.lon != null,
      place: observer.place,
      placePath: placePathFor(observer.place),
      extraReach: observer.extra_reach_label != null,
      extraReachLabel: observer.extra_reach_label,
      shortKey: shortKey(observer.key),
    })),
    receipts: reports,
  };
}

function snapshotPayload() {
  const directory = observerDirectory();
  const activeObservers = directory.filter((observer) => observer.isActive);
  const defaultTarget = defaultObserverTarget();
  const defaultObservers = defaultTarget.keys.map((key) => serializeObserverForKey(key));
  const dashboardBrokerHost = DASH_BROKER_HOST || brokerLabel(MQTT_URL);
  const regionTree = buildRegionTree(directory);

  const mapTiles = mapTileConfig();

  return {
    serverTime: Date.now(),
    // Upstream v1.3.8 publishes basemap configuration at the top level; this
    // fork had already put the same object under site.map, which the client
    // reads. Both are published so upstream's shape stays available and future
    // merges do not have to move the field.
    map: mapTiles,
    site: {
      title: APP_TITLE,
      version: APP_VERSION,
      eyebrow: APP_EYEBROW,
      headline: APP_HEADLINE,
      description: APP_DESCRIPTION,
      repoUrl: REPO_URL,
      changesUrl: CHANGES_URL,
      coreScopeUrl: CORESCOPE_URL,
      externalLinkUrl: EXTERNAL_LINK_URL,
      externalLinkLabel: EXTERNAL_LINK_LABEL,
      explainerVideoUrl: EXPLAINER_VIDEO_URL,
      map: mapTiles,
    },
    mqtt: {
      connected: mqttConnected,
      broker: dashboardBrokerHost,
      topics: MQTT_TOPICS,
      // null when FEED_HEALTH_URL is blank; otherwise state and one entry per feed.
      feedStatus: FEED_HEALTH_URL ? feedHealth.status(Date.now()) : null,
    },
    turnstile: {
      enabled: TURNSTILE_ENABLED,
      siteKey: TURNSTILE_ENABLED ? TURNSTILE_SITE_KEY : '',
    },
    observerStats: {
      configuredCount: KNOWN_OBSERVERS.length,
      retentionSeconds: Math.round(OBSERVER_RETENTION_MS / 1000),
      activeCount: activeObservers.length,
      windowSeconds: Math.round(OBSERVER_ACTIVE_WINDOW_MS / 1000),
      topWindowDays: OBSERVER_TOP_WINDOW_DAYS,
      topCount: OBSERVER_TOP_COUNT,
      targetMode: OBSERVER_TARGET_MODE,
      hashDisplayBytes: OBSERVER_HASH_DISPLAY_BYTES,
      distanceUnit: DISTANCE_UNIT,
      regionFallback: REGION_FALLBACK_UPLINK ? 'uplink-code' : null,
      uplinkCodesLoaded: UPLINK_CODES_LOADED,
      inferredRegionCount: directory.filter((observer) => observer.regionInferred).length,
      outOfAreaCount: [...observerState.values()]
        .filter((observer) => observerIsRetained(observer) && observerIsOutsideBoundary(observer)).length,
      // 1.4.0: inside the boundary but on a frequency a test cannot reach.
      offFrequencyCount: [...observerState.values()]
        .filter((observer) => observerIsRetained(observer) && !observerIsOutsideBoundary(observer)
          && observerIsOffFrequency(observer)).length,
      reachableMHz: [...radioRule.reachableMHz.keys()],
      extraReachCount: directory.filter((observer) => observer.extraReach).length,
      unknownUplinkCodes: UPLINK_CODES_LOADED ? unknownUplinkCodeCounts() : {},
    },
    results: {
      retentionSeconds: Math.round((savedResults.enabled ? SAVED_RESULTS_MS : RESULT_RETENTION_MS) / 1000),
    },
    meshcoreScopes: { enabled: meshcoreScopes.enabled, count: meshcoreScopes.regions.length },
    scopeEvidence: scopeEvidence.summary({ isExcludedKey: scopeEvidenceExcludedKey }),
    defaultObserverKeys: defaultTarget.keys,
    defaultObservers,
    defaultObserverSource: defaultTarget.source,
    observerDirectory: directory,
    activeObservers,
    // Replaces regionHierarchy (1.2.0): one node per place holding observers, any depth.
    regionTree,
    testChannel: {
      name: testChannelName,
      hash: testChannelHash || null,
      configured: Boolean(testChannelHash),
      inviteUri: testChannelInviteUri,
      qrAvailable: Boolean(testChannelQrSvg),
      // Regional channels: the names are public (they are the scope names plus a suffix).
      regional: regionalChannels.names.length
        ? { count: regionalChannels.names.length, names: regionalChannels.names }
        : null,
    },
  };
}

function serializeBootstrap(request) {
  return {
    ...snapshotPayload(),
    turnstile: {
      enabled: TURNSTILE_ENABLED,
      siteKey: TURNSTILE_ENABLED ? TURNSTILE_SITE_KEY : '',
      verified: hasTurnstileAccess(request),
    },
  };
}

// When packets resumed after a gap longer than the active window: the live
// list is refilling from empty from that moment.
let lastAnyObserverPacketAt = 0;
let liveListRefillStartedAt = 0;

function touchObserver(observerKey) {
  const observer = ensureObserverRecord(observerKey);
  if (!observer) {
    return null;
  }
  const now = Date.now();
  if (now - lastAnyObserverPacketAt > OBSERVER_ACTIVE_WINDOW_MS) {
    liveListRefillStartedAt = now;
  }
  lastAnyObserverPacketAt = now;
  if (!observer.firstSeenAt) {
    observer.firstSeenAt = now;
  }
  observer.lastPacketAt = now;
  observer.packetCount += 1;
  return observer;
}

function noteObserverPacketActivity(observerKey, timestamp = Date.now()) {
  const normalizedKey = normalizeKey(observerKey);
  const normalizedTimestamp = Number(timestamp);
  if (!normalizedKey || !Number.isFinite(normalizedTimestamp) || normalizedTimestamp <= 0) {
    return false;
  }
  const dayKey = utcDayKey(normalizedTimestamp);
  const entry = observerActivityHistory.get(normalizedKey) || {
    days: {},
    lastPacketAt: 0,
  };
  const nextCount = Math.max(0, Math.floor(Number(entry.days?.[dayKey] || 0))) + 1;
  const nextLastPacketAt = Math.max(Number(entry.lastPacketAt || 0), normalizedTimestamp);
  const changed = Number(entry.days?.[dayKey] || 0) !== nextCount
    || Number(entry.lastPacketAt || 0) !== nextLastPacketAt;
  entry.days = {
    ...(entry.days || {}),
    [dayKey]: nextCount,
  };
  entry.lastPacketAt = nextLastPacketAt;
  observerActivityHistory.set(normalizedKey, entry);
  if (changed) {
    scheduleObserverActivityWrite();
  }
  return changed;
}

function updateObserverName(observerKey, name, options = {}) {
  const normalizedKey = normalizeKey(observerKey);
  const cleanName = String(name || '').trim();
  if (!normalizedKey || !cleanName) {
    return false;
  }
  const profile = observerProfiles.get(normalizedKey) || { name: '', lat: null, lon: null };
  const previous = String(profile.name || '').trim();
  const observer = ensureObserverRecord(normalizedKey);
  if (!observer) {
    return false;
  }
  if (
    pinnedObserverNameKeys.has(normalizedKey) &&
    previous &&
    previous !== cleanName &&
    !options.allowPinnedOverride
  ) {
    observer.name = previous;
    return false;
  }
  const changed = previous !== cleanName || observer.name !== cleanName;
  observerProfiles.set(normalizedKey, { ...profile, name: cleanName });
  observer.name = cleanName;
  if (changed) {
    logger.debug(`[observer] name ${normalizedKey} -> ${cleanName}`);
    scheduleObserverNamesWrite();
  }
  return changed;
}

function updateObserverLocation(observerKey, location) {
  const normalizedKey = normalizeKey(observerKey);
  const lat = normalizeCoordinate(location?.lat ?? null, 'lat');
  const lon = normalizeCoordinate(location?.lon ?? null, 'lon');
  if (!normalizedKey || lat == null || lon == null || (lat === 0 && lon === 0)) {
    return false;
  }
  if (REQUIRE_REGION_MATCH && REGIONS_ENABLED && !deriveRegionInfo(lat, lon).place) {
    logger.debug(`[observer] location ${normalizedKey} -> ${lat}, ${lon} outside configured regions, ignored`);
    return false;
  }
  const observer = ensureObserverRecord(normalizedKey);
  if (!observer) {
    return false;
  }
  const profile = observerProfiles.get(normalizedKey) || { name: '', lat: null, lon: null };
  const changed = profile.lat !== lat || profile.lon !== lon || observer.lat !== lat || observer.lon !== lon;
  const locationUpdatedAt = changed ? Date.now() : (profile.locationUpdatedAt ?? null);
  observerProfiles.set(normalizedKey, { ...profile, lat, lon, locationUpdatedAt });
  observer.lat = lat;
  observer.lon = lon;
  observer.locationUpdatedAt = locationUpdatedAt;
  const regionInfo = resolveObserverRegion(observer);
  observer.place = regionInfo.place;
  observer.regionSource = regionInfo.regionSource;
  if (changed) {
    logger.debug(`[observer] location ${normalizedKey} -> ${lat}, ${lon}`);
    scheduleObserverNamesWrite();
  }
  return changed;
}

// The uplink code arrives on every topic, so this runs on a hot path: bail out
// unless the value actually changed.
function updateObserverUplinkCode(observerKey, rawCode) {
  const normalizedKey = normalizeKey(observerKey);
  const code = normalizeUplinkCode(rawCode);
  if (!normalizedKey || !code) {
    return false;
  }
  const observer = observerState.get(normalizedKey);
  if (observer && observer.uplinkCode === code) {
    return false;
  }
  const record = observer || ensureObserverRecord(normalizedKey);
  if (!record) {
    return false;
  }
  record.uplinkCode = code;
  noteUplinkCode(code);
  const regionInfo = resolveObserverRegion(record);
  record.place = regionInfo.place;
  record.regionSource = regionInfo.regionSource;
  const profile = observerProfiles.get(normalizedKey) || { name: '', uplink: '', lat: null, lon: null };
  if (profile.uplink !== code) {
    observerProfiles.set(normalizedKey, { ...profile, uplink: code });
    scheduleObserverNamesWrite();
  }
  logger.debug(`[observer] uplink ${normalizedKey} -> ${code}${uplinkCodeIsOutOfArea(code) ? ' (out of area)' : ''}`);
  return true;
}

// A stored (retained) status describes the observer but is not news from it: the
// relay keeps every observer's last one and sends them all when the app connects.
// It updates name, code, frequency and position and never makes the observer live.
function handleObserverMetadata(topic, observerKey, payloadBuffer, stored = false) {
  const observer = stored ? ensureObserverRecord(observerKey) : touchObserver(observerKey);
  if (!observer) {
    return false;
  }

  const parsed = parseJsonObject(payloadBuffer);
  if (!parsed) {
    return false;
  }

  const metadataObserverKey = normalizeKey(
    parsed.origin_id || parsed.originId || parsed.publicKey || parsed.public_key || '',
  );
  if (metadataObserverKey && metadataObserverKey !== observer.key) {
    return false;
  }

  if (!stored) {
    noteObserverFeed(observer.key, parsed);
  }

  let changed = false;
  const extractedName = extractDeviceName(parsed, topic);
  if (extractedName) {
    changed = updateObserverName(observer.key, extractedName) || changed;
  }
  changed = updateObserverLocation(observer.key, extractObserverLocation(parsed)) || changed;
  // 1.4.0: the radio frequency, for the frequency rule. GoMesh status has `radio` at
  // the top level; the Sacramento feed nests it under `status`.
  const statusObject = parsed.status && typeof parsed.status === 'object' ? parsed.status : null;
  changed = updateObserverRadio(observer.key, parsed.radio ?? statusObject?.radio) || changed;

  return changed;
}

// Records a reported radio frequency; bails out unless it changed. An empty radio
// leaves the last known value in place.
function updateObserverRadio(observerKey, rawRadio) {
  const mhz = parseRadioMhz(rawRadio);
  const normalizedKey = normalizeKey(observerKey);
  const observer = normalizedKey ? observerState.get(normalizedKey) : null;
  if (mhz == null || !observer || observer.radioMhz === mhz) {
    return false;
  }
  const wasOff = observerIsOffFrequency(observer);
  observer.radioMhz = mhz;
  const profile = observerProfiles.get(normalizedKey) || { name: '', uplink: '', lat: null, lon: null };
  if (profile.radioMhz !== mhz) {
    observerProfiles.set(normalizedKey, { ...profile, radioMhz: mhz });
    scheduleObserverNamesWrite();
  }
  const isOff = observerIsOffFrequency(observer);
  // Info only when the rule is what excludes it: an observer already outside the
  // boundary (Southern California on 927.875) is noise at info level.
  const line = `[observer] radio ${normalizedKey} -> ${mhz.toFixed(3)} MHz${isOff ? ' (off frequency: not shown or scored)' : ''}`;
  if ((isOff || wasOff) && !observerIsOutsideBoundary(observer)) logger.info(line);
  else logger.debug(line);
  return true;
}

function matchSessionByCode(messageText, { includeExhausted = false } = {}) {
  const body = String(messageText || '').trim();
  if (!body) {
    return null;
  }
  const now = Date.now();
  const availableSessions = [...sessions.values()]
    .filter((session) =>
      session.status !== 'expired' &&
      now < session.expiresAt &&
      (includeExhausted || session.useCount < session.maxUses)
    )
    .sort((left, right) => right.createdAt - left.createdAt);
  for (const session of availableSessions) {
    const regex = new RegExp(`\\b${escapeRegExp(session.code)}\\b`, 'i');
    if (regex.test(body)) {
      return session;
    }
  }
  return null;
}

function expectedObserversForSession() {
  return defaultObserverTarget();
}

function explicitObserverAllowlist(requestedKeys = []) {
  const normalized = dedupe(
    (Array.isArray(requestedKeys) ? requestedKeys : [])
      .map(normalizeKey)
      .filter(Boolean),
  );
  if (normalized.length === 0) {
    return {
      keys: [],
      source: '',
      enabled: false,
    };
  }
  const validKeys = normalized.filter((key) => observerState.has(key));
  return {
    keys: validKeys,
    source: validKeys.length === 1 ? 'selected observer' : 'selected observers',
    enabled: validKeys.length > 0,
  };
}

function liveListCanRebuild(allowlistEnabled) {
  return !allowlistEnabled && OBSERVER_TARGET_MODE === 'active' && KNOWN_OBSERVERS.length === 0;
}

// A code made while nobody was live would otherwise be scored for its whole
// life against the 7-day top-N stand-in, which lands nearly any send on 100%
// (MHC-A0EEDE: 58 of 58 against a list of 10). The first matched message sets
// when to take the live list: now, or once packets have been flowing for
// OBSERVER_LIVE_LIST_SETTLE_MS after the gap, whichever is later. Taking it at
// the very first packet would catch a half-filled list. Until then the code
// reports who heard it and no percentage.
function scheduleLiveListRebuild(session, now = Date.now()) {
  if (!session.liveListEmptyAtCreation || (session.activeObserverKeys || []).length > 0 || session.liveListSettleAt) {
    return;
  }
  session.liveListSettleAt = Math.max(now, liveListRefillStartedAt + OBSERVER_LIVE_LIST_SETTLE_MS);
  rebuildPendingLiveList(session, now);
}

function rebuildPendingLiveList(session, now = Date.now()) {
  if (!session.liveListEmptyAtCreation || !session.liveListSettleAt || now < session.liveListSettleAt
    || (session.activeObserverKeys || []).length > 0) {
    return false;
  }
  const keys = activeObserverKeys(now);
  if (keys.length === 0) {
    return false;
  }
  session.activeObserverKeys = keys;
  session.activeObserverPlaces = snapshotObserverPlaces(keys);
  session.expectedObserverKeys = keys;
  session.expectedObserverSource = 'active-at-match';
  const outcome = sessionFeedOutcome(session);
  if (outcome?.down.length && !outcome.all) {
    outcome.leftOut = feedLeftOutKeys(session, outcome.down);
  }
  logger.info(`[session] ${session.code} live list taken after the gap (${keys.length} observers)`);
  return true;
}

// Run from the 10-second prune loop, so a deferred list is taken on time and a
// pending code retained across a restart still gets its list.
function rebuildPendingLiveLists(now = Date.now()) {
  let changed = false;
  for (const session of sessions.values()) {
    if (rebuildPendingLiveList(session, now)) {
      // The one change that can reach a check after it closed.
      resultsWriter.markChanged(session.id);
      changed = true;
    }
  }
  if (changed) {
    scheduleResultsWrite();
  }
  return changed;
}

function maybeMatchSession(packetInfo) {
  if (!packetInfo.messageHash || !packetInfo.messageBody) {
    return null;
  }
  const mappedSessionId = messageToSession.get(packetInfo.messageHash);
  if (mappedSessionId) {
    return sessions.get(mappedSessionId) || null;
  }
  // Exhausted sessions are included so a copy of their last send still links;
  // they cannot start a new use below.
  const session = matchSessionByCode(packetInfo.messageBody, { includeExhausted: true });
  if (!session) {
    return null;
  }
  if (isSameActiveSend(session, packetInfo)) {
    linkSessionHash(session, packetInfo.messageHash);
    return session;
  }
  if (session.useCount >= session.maxUses) {
    return null;
  }
  // A new send. Earlier sends' hashes stay linked to this session, so their late
  // copies are recognised and ignored instead of counting as yet another use.
  session.receipts = new Map();
  session.useCount += 1;
  session.messageHash = '';
  sessionSends(session).push({
    hashes: [],
    sendTimestamp: normalizeSendTimestamp(packetInfo.senderTimestamp),
    sendSender: normalizeSenderForSend(packetInfo.sender),
    displaySender: displaySenderName(packetInfo.sender),
    startedAt: packetInfo.seenAt,
  });
  session.status = session.useCount >= session.maxUses ? 'exhausted' : 'active';
  session.messageHash = packetInfo.messageHash;
  session.matchedAt = packetInfo.seenAt;
  session.feedOutcome = null;
  session.messageBody = packetInfo.messageBody;
  session.sender = displaySenderName(packetInfo.sender);
  session.channelHash = packetInfo.channelHash;
  session.channelName = packetInfo.channelName;
  scheduleLiveListRebuild(session, packetInfo.seenAt);
  if (!Array.isArray(session.expectedObserverKeys) || session.expectedObserverKeys.length === 0) {
    session.expectedObserverKeys = [packetInfo.observerKey];
    session.expectedObserverSource = 'first-observer';
  }
  linkSessionHash(session, packetInfo.messageHash);
  return session;
}

function recordReceipt(session, packetInfo) {
  const existing = session.receipts.get(packetInfo.observerKey);
  const observer = observerState.get(packetInfo.observerKey);
  const label = observer?.name || shortKey(packetInfo.observerKey);
  const deliveryKey = receiptDeliveryKey(packetInfo.messageHash, packetInfo.raw);
  const viaBridge = Boolean(packetInfo.viaBridge);
  const bridgeHopIndex = viaBridge ? sanitizeBridgeHopIndex(packetInfo.bridgeHopIndex, packetInfo.path) : null;
  if (existing) {
    const deliveries = Array.isArray(existing.deliveries) ? existing.deliveries : [];
    // An identical repeat: the same packet over the same path, delivered again
    // (relayed back to us, or reported by two brokers). It is not a new hearing.
    if (deliveries.includes(deliveryKey)) {
      return false;
    }
    if (deliveries.length < MAX_DELIVERIES_PER_RECEIPT) {
      deliveries.push(deliveryKey);
    }
    existing.deliveries = deliveries;
    // Distinct scopes accumulate: a later copy forwarded under another scope (or none)
    // is added beside the first, never written over it.
    const scopes = recordedMeshcoreScopes(existing.meshcoreScopes);
    if (packetInfo.meshcoreScope
      && !scopes.some((scope) => JSON.stringify(scope) === JSON.stringify(packetInfo.meshcoreScope))) {
      scopes.push(packetInfo.meshcoreScope);
    }
    existing.meshcoreScopes = scopes;
    existing.lastSeenAt = packetInfo.seenAt;
    existing.count += 1;
    if (existing.viaBridge && !viaBridge) {
      // The observer heard the original too. Its own radio reading is the one that
      // describes this observer, so it replaces the bridged copy's.
      existing.viaBridge = false;
      existing.bridgeHopIndex = null;
      existing.messageHash = packetInfo.messageHash;
      existing.path = [...packetInfo.path];
      existing.topic = packetInfo.topic;
      existing.rssi = Number.isFinite(packetInfo.rssi) ? packetInfo.rssi : null;
      existing.snr = Number.isFinite(packetInfo.snr) ? packetInfo.snr : null;
      existing.duration = Number.isFinite(packetInfo.duration) ? packetInfo.duration : null;
    } else {
      // Otherwise the first hearing stands: its path, and its first real reading.
      // A later copy over another route only adds to the count, and an observer's
      // own tx rebroadcast (no SNR/RSSI) can only fill a gap, never blank one.
      if (!Number.isFinite(existing.rssi) && Number.isFinite(packetInfo.rssi)) {
        existing.rssi = packetInfo.rssi;
      }
      if (!Number.isFinite(existing.snr) && Number.isFinite(packetInfo.snr)) {
        existing.snr = packetInfo.snr;
      }
      if (!Number.isFinite(existing.duration) && Number.isFinite(packetInfo.duration)) {
        existing.duration = packetInfo.duration;
      }
    }
    existing.channelName = packetInfo.channelName;
    return true;
  }

  session.receipts.set(packetInfo.observerKey, {
    observerKey: packetInfo.observerKey,
    observerHash: packetInfo.observerHash,
    observerLabel: label,
    observerName: observer?.name || null,
    firstSeenAt: packetInfo.seenAt,
    lastSeenAt: packetInfo.seenAt,
    count: 1,
    topic: packetInfo.topic,
    messageHash: packetInfo.messageHash,
    meshcoreScopes: recordedMeshcoreScopes(packetInfo.meshcoreScope ? [packetInfo.meshcoreScope] : null),
    packetType: packetInfo.packetType,
    channelName: packetInfo.channelName,
    rssi: packetInfo.rssi,
    snr: packetInfo.snr,
    duration: packetInfo.duration,
    path: [...packetInfo.path],
    viaBridge,
    bridgeHopIndex,
    deliveries: [deliveryKey],
  });
  return true;
}

function pruneState() {
  const now = Date.now();
  let changed = false;

  cleanupExpiredTurnstileTokens();

  for (const session of sessions.values()) {
    if (session.status !== 'expired' && now >= session.expiresAt) {
      session.status = 'expired';
      if (!sessionFeedOutcome(session)?.fixedAt) {
        updateFeedOutcome(session, now, true);
      }
      savePositionsAtClose(session);
      unlinkSessionHashes(session, false);
      changed = true;
    }
  }

  for (const [sessionId, session] of [...sessions.entries()]) {
    if (!isRetainedSession(session, now)) {
      sessions.delete(sessionId);
      unlinkSessionHashes(session);
      changed = true;
    }
  }

  if (changed) {
    scheduleResultsWrite();
  }

  return changed;
}

function channelDisplay(channelHash) {
  const normalized = String(channelHash || '').trim().toLowerCase();
  if (!normalized) {
    return '';
  }
  return channelHashToInfo.get(normalized)?.name || normalized;
}

function handlePacketMessage(topic, observerKey, payloadBuffer) {
  const observer = touchObserver(observerKey);
  if (!observer) {
    return;
  }
  noteObserverPacketActivity(observer.key);

  const { raw, envelope } = parseEnvelope(payloadBuffer);
  noteObserverFeed(observer.key, envelope);
  if (!raw) {
    return;
  }

  const packet = decodeMeshPacket(raw);
  if (!packet?.isValid) {
    if (packet?.errors?.length) {
      logger.debug(
        `[mqtt] packet parse failed on ${shortKey(observer.key)}: ${packet.errors.join('; ')}`,
      );
    }
    return;
  }

  const decodedPayload = packet.payload?.decoded && typeof packet.payload.decoded === 'object'
    ? packet.payload.decoded
    : null;
  const decodedPayloadObserverKey = normalizeKey(decodedPayload?.publicKey || '');
  const shouldLearnPacketMetadata = Boolean(decodedPayloadObserverKey);
  let metadataChanged = false;
  const decodedAppData = shouldLearnPacketMetadata
    && decodedPayload?.appData
    && typeof decodedPayload.appData === 'object'
    ? decodedPayload.appData
    : null;
  for (const metadataSource of shouldLearnPacketMetadata ? [decodedAppData, decodedPayload] : []) {
    if (!metadataSource) {
      continue;
    }
    const extractedName = extractDeviceName(metadataSource, topic);
    if (extractedName) {
      metadataChanged = updateObserverName(
        decodedPayloadObserverKey,
        extractedName,
        { allowPinnedOverride: true },
      ) || metadataChanged;
    }
    metadataChanged = updateObserverLocation(
      decodedPayloadObserverKey,
      extractObserverLocation(metadataSource),
    ) || metadataChanged;
  }
  if (metadataChanged) {
    broadcastSnapshot(true);
  }

  // Scope evidence, from in-area observers only (out-of-area observers are never shown).
  // Only adverts and transport packets are parsed; ordinary traffic costs one check.
  if (!observerIsOutOfArea(observer)
    && (packet.payloadType === MeshCorePayloadType.Advert || packet.routeType === 0 || packet.routeType === 3)) {
    const advert = packet.payloadType === MeshCorePayloadType.Advert && decodedPayloadObserverKey
      ? {
          publicKey: decodedPayloadObserverKey,
          name: decodedAppData?.name ? String(decodedAppData.name).trim().slice(0, 64) : null,
          role: advertRoleName(decodedAppData?.deviceRole),
          timestamp: Number.isFinite(Number(decodedPayload?.timestamp)) ? Number(decodedPayload.timestamp) : null,
        }
      : null;
    if (scopeEvidence.notePacket(meshcoreScopes, parsePacketHex(raw), advert)) {
      scheduleScopeEvidenceWrite();
    }
  }

  const path = Array.isArray(packet.path)
    ? packet.path.map((value) => normalizePathHop(value)).filter(Boolean)
    : [];
  const terminalObserverHop = observerPathHop(observer.key, packet.pathHashSize || 1);
  if (terminalObserverHop && path[path.length - 1] !== terminalObserverHop) {
    path.push(terminalObserverHop);
  }

  if (packet.payloadType !== MeshCorePayloadType.GroupText || !packet.payload?.decoded) {
    return;
  }
  const groupPayload = packet.payload.decoded;
  if (!isAcceptedTestChannel(groupPayload.channelHash)) {
    logger.debug(
      `[mqtt] ignore channel ${groupPayload.channelHash || 'unknown'} on ${shortKey(observer.key)}`,
    );
    return;
  }
  // The decoder's key store holds only the primary channel. A regional channel can share
  // its hash byte, so a packet the decoder could not open is offered to the regional keys.
  let decodedGroup = groupPayload?.decrypted && isPrimaryTestChannel(groupPayload.channelHash)
    ? {
        channelHash: groupPayload.channelHash,
        sender: String(groupPayload.decrypted.sender || '').trim(),
        message: String(groupPayload.decrypted.message || '').trim(),
        timestamp: Number(groupPayload.decrypted.timestamp || 0),
        macValid: true,
      }
    : null;
  if (!decodedGroup && regionalChannels.byHash.has(String(groupPayload.channelHash || '').toLowerCase())) {
    decodedGroup = decodeRegionalGroupText(parsePacketHex(raw));
  }
  const channelHash = decodedGroup?.channelHash || groupPayload?.channelHash || '';
  const channelName = decodedGroup?.channelName || channelDisplay(channelHash);
  const messageBody = String(decodedGroup?.message || '').trim();
  const sender = String(decodedGroup?.sender || '').trim();
  const messageHash = normalizeMessageHash(
    envelope?.hash || envelope?.message_hash || envelope?.messageHash
      // The decoder's own messageHash is a different, 8-character value.
      || packetMessageHash(parsePacketHex(raw)) || packet.messageHash || '',
  );

  if (!decodedGroup) {
    logger.debug(
      `[mqtt] target channel decode failed on ${shortKey(observer.key)} (${messageHash || 'no-hash'})`,
    );
  }
  if (!messageHash) {
    logger.debug(
      `[mqtt] target channel packet missing message hash on ${shortKey(observer.key)}`,
    );
  }
  if (decodedGroup && !messageBody) {
    logger.debug(
      `[mqtt] target channel packet has empty message body on ${shortKey(observer.key)} (${messageHash || 'no-hash'})`,
    );
  }

  const packetInfo = {
    observerKey: observer.key,
    observerHash: observer.hash,
    topic,
    seenAt: Date.now(),
    messageHash,
    messageBody,
    sender,
    senderTimestamp: normalizeSendTimestamp(decodedGroup?.timestamp),
    raw,
    viaBridge: senderHasBridgeMarker(sender),
    bridgeHopIndex: senderHasBridgeMarker(sender) ? bridgeHopIndexForPath(path) : null,
    channelHash,
    channelName,
    path,
    packetType: packet.payloadType,
    rssi: envelopeNumber(envelope, 'rssi', 'rx_rssi', 'rxRssi'),
    snr: envelopeNumber(envelope, 'snr', 'rx_snr', 'rxSnr'),
    duration: envelopeNumber(envelope, 'duration', 'airtime'),
  };

  let session = null;
  const isTestChannel = Boolean(decodedGroup?.channelName)
    || (testChannelHash
      ? isPrimaryTestChannel(channelHash)
      : channelName.toLowerCase() === testChannelName);
  const hadExistingMapping = messageHash ? messageToSession.has(messageHash) : false;

  if (isTestChannel && messageBody) {
    session = maybeMatchSession(packetInfo);
    if (session && !hadExistingMapping) {
      logger.info(
        `[session] matched ${session.code} on ${shortKey(observer.key)} (${messageHash || 'no-hash'})`,
      );
    } else if (!session) {
      logger.debug(
        `[mqtt] target channel packet did not match any active code on ${shortKey(observer.key)} (${messageHash || 'no-hash'})`,
      );
    }
  }
  if (!session && messageHash && messageToSession.has(messageHash)) {
    session = sessions.get(messageToSession.get(messageHash)) || null;
  }
  if (!session || session.status === 'expired') {
    return;
  }
  if (isEarlierSendHash(session, messageHash)) {
    logger.debug(
      `[session] late copy of an earlier send of ${session.code} on ${shortKey(observer.key)} (${messageHash})`,
    );
    return;
  }

  if (!session.channelName && channelName) {
    session.channelName = channelName;
  }
  if (!session.messageBody && messageBody) {
    session.messageBody = messageBody;
  }
  if (!session.sender && sender) {
    session.sender = displaySenderName(sender);
  }

  // Scope comparisons are receipt work, not general channel-traffic work, so they run only
  // once the packet has matched a live session. Each observer's copy is checked on its own:
  // a repeater can forward a message under a different scope than the sender used.
  packetInfo.meshcoreScope = decodedGroup
    ? recognizeMeshcoreScope(meshcoreScopes, parsePacketHex(raw))
    : { state: 'unavailable', names: [] };
  if (recordReceipt(session, packetInfo)) {
    leaveOutLateReceipt(session, packetInfo.observerKey);
    logger.debug(
      `[session] receipt ${session.code} from ${shortKey(packetInfo.observerKey)} (${messageHash || 'no-hash'})`,
    );
    scheduleResultsWrite();
    broadcastSnapshot(true);
  }
}

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', TRUST_PROXY);
app.use(express.json());
app.use((request, response, next) => {
  response.setHeader('X-Content-Type-Options', 'nosniff');
  response.setHeader('X-Frame-Options', 'DENY');
  response.setHeader('Referrer-Policy', 'no-referrer');
  // geolocation=(self): the location opt-in asks only on a click (1.1.0).
  response.setHeader('Permissions-Policy', 'camera=(), geolocation=(self), microphone=()');
  if (request.path.startsWith('/api/') || request.path.startsWith('/share/')) {
    response.setHeader('Cache-Control', 'no-store');
  }
  response.setHeader(
    'Content-Security-Policy',
    [
      "default-src 'self'",
      "base-uri 'self'",
      "connect-src 'self' ws: wss:",
      "form-action 'self'",
      "frame-ancestors 'none'",
      "frame-src https://challenges.cloudflare.com",
      "img-src 'self' data: https://*.tile.openstreetmap.org https://*.basemaps.cartocdn.com",
      "object-src 'none'",
      "script-src 'self' https://challenges.cloudflare.com",
      "style-src 'self' 'unsafe-inline'",
    ].join('; '),
  );
  if (request.secure) {
    response.setHeader(
      'Strict-Transport-Security',
      'max-age=15552000; includeSubDomains',
    );
  }
  next();
});
app.get('/manifest.webmanifest', (request, response) => {
  response.type('application/manifest+json').send(JSON.stringify({
    name: PWA_APP_NAME,
    short_name: PWA_APP_NAME,
    description: APP_DESCRIPTION,
    start_url: '/',
    scope: '/',
    display: 'standalone',
    display_override: ['standalone', 'minimal-ui'],
    background_color: '#07111d',
    theme_color: '#07111d',
    // Separate entries: Chrome flags one icon serving as both "any" and
    // "maskable". The waves sit inside the maskable safe zone, so the same
    // artwork works cropped to a circle.
    icons: [
      {
        src: '/logo-192.png',
        sizes: '192x192',
        type: 'image/png',
        purpose: 'any',
      },
      {
        src: '/logo.png',
        sizes: '512x512',
        type: 'image/png',
        purpose: 'any',
      },
      {
        src: '/logo.png',
        sizes: '512x512',
        type: 'image/png',
        purpose: 'maskable',
      },
    ],
  }));
});
app.use('/vendor/leaflet', express.static(path.join(APP_DIR, 'node_modules/leaflet/dist'), { index: false }));
app.use(express.static(path.join(APP_DIR, 'public'), { index: false }));

app.get('/channel-qr.svg', (request, response) => {
  if (!testChannelQrSvg) {
    response.status(404).type('text/plain').send('channel QR unavailable');
    return;
  }
  response.type('image/svg+xml');
  response.set('Cache-Control', 'public, max-age=3600');
  response.send(testChannelQrSvg);
});

function adminTokenOk(request) {
  const supplied = String(request.get('x-admin-token') || '');
  if (!ADMIN_TOKEN || supplied.length !== ADMIN_TOKEN.length) {
    return false;
  }
  return timingSafeEqual(Buffer.from(supplied), Buffer.from(ADMIN_TOKEN));
}

// Optional: lets an outside scheduler (host cron, a Workers cron trigger, CI)
// drive the same refresh the internal timer runs. Disabled unless ADMIN_TOKEN
// is set, so the route does not exist on a default deployment.
app.post('/api/admin/reseed', async (request, response) => {
  if (!ADMIN_TOKEN) {
    response.status(404).json({ error: 'not enabled' });
    return;
  }
  if (!adminTokenOk(request)) {
    response.status(403).json({ error: 'forbidden' });
    return;
  }
  const result = await runObserverReseed('api');
  response.status(result.ok ? 200 : 500).json(result);
});

app.get('/api/admin/reseed', (request, response) => {
  if (!ADMIN_TOKEN) {
    response.status(404).json({ error: 'not enabled' });
    return;
  }
  if (!adminTokenOk(request)) {
    response.status(403).json({ error: 'forbidden' });
    return;
  }
  response.json({
    enabled: OBSERVER_RESEED_ENABLED,
    hour: OBSERVER_RESEED_HOUR,
    running: reseedInFlight,
    lastDayKey: reseedLastDayKey,
    last: reseedLastResult,
    logPath: OBSERVER_RESEED_LOG_PATH,
    regionFingerprint: computeRegionFingerprint(),
    lastSeededFingerprint: loadLastReseedFingerprint(),
    bootPassPending: reseedBootTimer !== null,
  });
});

// Bounds each name list in the public status; a first pass can record a
// hash width for every observer in the directory.
const PUBLIC_RESEED_LIST_MAX = 200;

// The last pass of any outcome, read from the log once so a restart does not
// blank the public status until the next pass runs.
function loadLastLoggedReseedPass() {
  try {
    const lines = fs.readFileSync(OBSERVER_RESEED_LOG_PATH, 'utf8').trim().split('\n');
    for (let index = lines.length - 1; index >= 0; index -= 1) {
      const entry = JSON.parse(lines[index]);
      if (entry && typeof entry === 'object' && entry.trigger) {
        return entry;
      }
    }
  } catch {
    // no log yet
  }
  return null;
}

function countOrNull(value) {
  if (Array.isArray(value)) {
    return value.length;
  }
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function nameList(value) {
  if (!Array.isArray(value)) {
    return null;
  }
  return value
    .filter((name) => typeof name === 'string' && name)
    .slice(0, PUBLIC_RESEED_LIST_MAX);
}

// Before 1.8.0 a reading the observer did not send was saved as 0. No real airtime or
// RSSI is 0. An SNR of 0 is real, unless the RSSI is missing too.
function airtimeOrNull(value) {
  const airtime = Number(value);
  return Number.isFinite(airtime) && airtime > 0 ? airtime : null;
}

function signalReadings(receipt) {
  const rssi = numberOrNull(receipt?.rssi) || null;
  const snr = numberOrNull(receipt?.snr);
  return { rssi, snr: rssi === null && snr === 0 ? null : snr };
}

function numberOrNull(value) {
  const number = Number(value);
  return value !== null && value !== undefined && Number.isFinite(number) ? number : null;
}

// Counts and observer names, nothing else. Names are already public through
// /api/bootstrap and CoreScope. File paths, dayKey, and a failure's error and
// stderr stay on the admin route: an error message can carry a droplet path or
// a CoreScope response.
function publicReseedPass(entry) {
  if (!entry) {
    return null;
  }
  const uplinks = entry.uplinks || null;
  const profiles = entry.profiles || null;
  const hashWidth = entry.hashWidth || null;
  const pairs = (value, map) => (Array.isArray(value)
    ? value.filter((item) => item && typeof item === 'object' && typeof item.name === 'string')
      .slice(0, PUBLIC_RESEED_LIST_MAX)
      .map(map)
    : null);
  return {
    ok: Boolean(entry.ok),
    trigger: entry.trigger || null,
    at: entry.at || null,
    ms: countOrNull(entry.ms),
    profilesChangedInMemory: entry.ok ? countOrNull(entry.profilesChangedInMemory) : null,
    profiles: profiles ? { total: countOrNull(profiles.total), located: countOrNull(profiles.located) } : null,
    uplinks: uplinks ? {
      total: countOrNull(uplinks.total),
      locatedBefore: countOrNull(uplinks.locatedBefore),
      locatedAfter: countOrNull(uplinks.locatedAfter),
      newlyLocated: nameList(uplinks.newlyLocated),
      stillUnlocated: countOrNull(uplinks.stillUnlocated),
      // null for passes logged before the seed script recorded names.
      stillUnlocatedNames: nameList(uplinks.stillUnlocatedNames),
      // Unlocated uplinks CoreScope places outside the boundary: counted, not named.
      stillUnlocatedOutside: countOrNull(uplinks.stillUnlocatedOutside),
    } : null,
    hashWidth: hashWidth ? {
      newlyRecorded: countOrNull(hashWidth.newlyRecorded),
      changed: pairs(hashWidth.changed, (item) => ({
        name: item.name, from: numberOrNull(item.from), to: numberOrNull(item.to),
      })),
      cleared: countOrNull(hashWidth.cleared),
      examples: pairs(hashWidth.examples, (item) => ({ name: item.name, bytes: numberOrNull(item.bytes) })),
    } : null,
  };
}

function publicReseedStatus() {
  // The region inputs are read at boot, so the boot fingerprint is the one the
  // running app is using; hashing the 0.5 MB boundary file per request would
  // also hand anyone a cheap way to load the host.
  if (reseedBootFingerprint === undefined) {
    reseedBootFingerprint = computeRegionFingerprint();
  }
  if (reseedLastSeededFingerprint === undefined) {
    reseedLastSeededFingerprint = loadLastReseedFingerprint();
  }
  if (reseedLastLoggedPass === undefined) {
    reseedLastLoggedPass = loadLastLoggedReseedPass();
  }
  const regionFingerprint = reseedBootFingerprint;
  const lastSeededFingerprint = reseedLastSeededFingerprint;
  return {
    enabled: OBSERVER_RESEED_ENABLED,
    hour: OBSERVER_RESEED_HOUR,
    running: reseedInFlight,
    bootPassPending: reseedBootTimer !== null,
    regionFingerprint,
    lastSeededFingerprint,
    upToDate: Boolean(regionFingerprint && regionFingerprint === lastSeededFingerprint),
    last: publicReseedPass(reseedLastResult || reseedLastLoggedPass),
  };
}

// Public and read-only: lets anyone confirm after a deploy that the observer
// refresh ran, without the admin token. Running a pass stays admin-only.
app.get('/api/reseed-status', (request, response) => {
  response.json(publicReseedStatus());
});

// Public and read-only: per-repeater scope evidence. Names are public (CoreScope lists
// them). ?all=1 also lists advertisers heard without a scope.
app.get('/api/meshcore-scope-evidence', (request, response) => {
  response.json({
    matching: { enabled: meshcoreScopes.enabled, count: meshcoreScopes.regions.length },
    ...scopeEvidence.view({
      includeUnscoped: request.query.all === '1',
      isExcludedKey: scopeEvidenceExcludedKey,
    }),
  });
});

app.get('/api/bootstrap', (request, response) => {
  response.json(serializeBootstrap(request));
});

// Place outlines for the coverage map and the location opt-in (regionOutlineCollection).
// Deliberately separate from the snapshot poll: the geometry only changes when the set
// of places holding observers changes, so repeating it every few seconds inside
// /api/bootstrap would be pure waste. /api/region-locator is the same collection,
// kept for clients from 1.1.0.
// /api/region-boundaries?parent=CODE sends one level of the outline tree (the
// top level for parent=), which is all the map draws at a time; without the
// parameter, and from /api/region-locator, it sends every level for the
// client-side locator. Both are filtered views of one cached collection.
// ?detail=coarse picks the ~400 m copy the map loads first; ?code=A,B picks
// outlines by code, which is how the zoomed-in map fetches full detail for just
// the outlines in view.
function sendRegionOutlines(request, response) {
  const full = regionOutlineCollection(buildRegionTree(observerDirectory()));
  const collection = request.query?.detail === 'coarse' ? full.coarse : full;
  const parent = typeof request.query?.parent === 'string' ? request.query.parent : null;
  const code = typeof request.query?.code === 'string' ? request.query.code : null;
  if (code !== null) {
    const codes = new Set(code.split(','));
    response.json({
      type: 'FeatureCollection',
      features: collection.features.filter((feature) => codes.has(feature.properties.code)),
    });
    return;
  }
  if (parent === null) {
    response.json({ type: 'FeatureCollection', features: collection.features });
    return;
  }
  // A comma list fetches several levels in one request (1.2.0: the map's faint
  // next-level lines need the children of every outline it draws). Codes never
  // contain commas, and a lone empty value is the top level.
  const parents = new Set(parent.split(','));
  response.json({
    type: 'FeatureCollection',
    features: collection.features.filter((feature) => parents.has(feature.properties.parent || '')),
  });
}
app.get('/api/region-boundaries', sendRegionOutlines);
app.get('/api/region-locator', sendRegionOutlines);

app.post(
  '/api/verify-turnstile',
  rateLimit('turnstile-verify', TURNSTILE_VERIFY_RATE_MAX, TURNSTILE_VERIFY_RATE_WINDOW_MS),
  async (request, response) => {
    if (!TURNSTILE_ENABLED) {
      response.status(400).json({ success: false, error: 'turnstile_not_enabled' });
      return;
    }

    const token = String(request.body?.token || '').trim();
    if (!token) {
      response.status(400).json({ success: false, error: 'token_required' });
      return;
    }

    const result = await verifyTurnstileToken(token, clientAddress(request));
    if (!result.success) {
      clearTurnstileCookie(request, response);
      response.status(400).json({
        success: false,
        error: result.error || 'verification_failed',
      });
      return;
    }

    const authToken = issueTurnstileAuthToken();
    setTurnstileCookie(request, response, authToken);
    response.json({ success: true });
  },
);

app.post(
  '/api/sessions',
  rateLimit('session-create', SESSION_RATE_MAX, SESSION_RATE_WINDOW_MS),
  (request, response) => {
    if (!hasTurnstileAccess(request)) {
      response.status(403).json({ error: 'turnstile_required' });
      return;
    }
    const now = Date.now();
    const requestedAllowlist = explicitObserverAllowlist(request.body?.expectedObserverKeys);
    const defaultExpected = expectedObserversForSession();
    const expected = requestedAllowlist.enabled ? requestedAllowlist : defaultExpected;
    const activeKeys = activeObserverKeys(now);
    const session = {
      id: randomUUID(),
      code: createCode(),
      createdAt: now,
      expiresAt: now + SESSION_TTL_MS,
      status: 'waiting',
      useCount: 0,
      maxUses: MAX_USES_PER_CODE,
      messageHash: '',
      messageHashes: [],
      sends: [],
      matchedAt: 0,
      messageBody: '',
      sender: '',
      channelHash: '',
      channelName: '',
      allowlistEnabled: requestedAllowlist.enabled,
      // Snapshotted so the denominator cannot drift while the session is open.
      activeObserverKeys: activeKeys,
      // And where each was, so a region score cannot drift either.
      activeObserverPlaces: snapshotObserverPlaces(activeKeys),
      expectedObserverKeys: expected.keys.length > 0 ? expected.keys : [],
      expectedObserverSource: expected.source || '',
      // Nobody was live (just after a restart or a broker outage). The first
      // matched message rebuilds the list; until then nothing is scored against
      // the 7-day stand-in. Only the live-window mode with no configured roster
      // and no allowlist: anything else already has its own denominator.
      liveListEmptyAtCreation: liveListCanRebuild(requestedAllowlist.enabled) && activeKeys.length === 0,
      receipts: new Map(),
    };
    sessions.set(session.id, session);
    logger.info(`[session] created ${session.code}`);
    scheduleResultsWrite();
    broadcastSnapshot(true);
    response.status(201).json(serializeSession(session, request));
  },
);

app.get('/api/sessions/:sessionId', async (request, response) => {
  const session = sessions.get(request.params.sessionId);
  if (session) {
    response.json(serializeSession(session, request));
    return;
  }
  const saved = await savedResults.get(request.params.sessionId);
  if (saved.unavailable) {
    response.status(503).json({ error: 'result_unavailable' });
    return;
  }
  const result = saved.record ? serializeSavedResult(saved.record, request) : null;
  if (!result || Date.now() >= result.resultExpiresAt) {
    response.status(404).json({ error: 'session_not_found' });
    return;
  }
  response.json(result);
});

// Read-only access to stored sessions. Disabled unless SESSIONS_TOKEN is set.
// Compared as bytes: a header can hold a character that is two bytes in UTF-8,
// and timingSafeEqual throws when the lengths differ.
function requireSessionsToken(request, response, next) {
  response.set('Cache-Control', 'no-store');
  if (!SESSIONS_TOKEN) {
    response.status(404).json({ error: 'not enabled' });
    return;
  }
  const supplied = Buffer.from(String(request.get('x-sessions-token') || ''));
  const expected = Buffer.from(SESSIONS_TOKEN);
  if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
    response.status(403).json({ error: 'forbidden' });
    return;
  }
  next();
}

const sessionsAccess = [rateLimit('sessions-read', SESSIONS_READ_RATE_MAX, SESSIONS_READ_RATE_WINDOW_MS), requireSessionsToken];

// The observers a result page lists, heard or not, with the details the page takes
// from the live directory, so a copy of the session can show them after they change
// or go quiet. One that heard a closed check keeps the name and position saved then.
function sessionObserverDetails(session, result) {
  const keys = dedupe([
    ...result.expectedObservers, ...result.extraReach.observers, ...(result.feedOutage?.observers || []),
  ].map((observer) => observer.key));
  return keys.map((key) => {
    const observer = observerState.get(key);
    const node = session.savedPositions?.nodes[key] || observer;
    return {
      key,
      name: node?.name || '',
      lat: node?.lat ?? null,
      lon: node?.lon ?? null,
      hashBytes: observerHashBytes(key),
      hashBytesConfirmed: observerHashBytesConfirmed(key),
      extraReachLabel: result.extraReach.observers.find((entry) => entry.key === key)?.area ?? null,
    };
  });
}

// The stored record plus what the result page works out on read and never stores.
function sessionWithScore(session, request) {
  const result = serializeSession(session, request);
  return {
    ...serializeSessionRecord(session),
    score: {
      heard: result.observedCount,
      expected: result.expectedCount,
      percent: result.healthPercent,
      measured: result.healthMeasured,
      rated: result.healthRated,
      unratedReason: result.healthUnratedReason,
      regionCoverage: result.regionCoverage,
      scopes: result.scopeScores,
    },
    observerDetails: sessionObserverDetails(session, result),
    expectedKeys: result.expectedObservers.map((observer) => observer.key),
    extraReachKeys: result.extraReach.observers.map((observer) => observer.key),
    repeaterCount: result.repeaterCount,
    longestPacketDistance: result.longestPacketDistance,
    longestPacketDistanceSource: result.longestPacketDistanceSource,
    distanceUnit: result.distanceUnit,
  };
}

// Epoch milliseconds or an ISO date. NaN for anything else.
function queryTime(value, fallback) {
  if (value === undefined) {
    return fallback;
  }
  const text = String(value).trim();
  return /^\d+$/.test(text) ? Number(text) : Date.parse(text);
}

app.get('/api/sessions', sessionsAccess, (request, response) => {
  const now = Date.now();
  const until = queryTime(request.query.until, now);
  const code = String(request.query.code || '').trim().toUpperCase();
  // A code is looked up across everything retained unless a range is given.
  const since = queryTime(request.query.since, code ? 0 : until - SESSIONS_DEFAULT_WINDOW_MS);
  const limit = request.query.limit === undefined ? SESSIONS_PAGE_DEFAULT : Number(request.query.limit);
  const heard = request.query.heard;
  if (!Number.isFinite(since) || !Number.isFinite(until) || since > until) {
    response.status(400).json({ error: 'invalid_time_range' });
    return;
  }
  if (!Number.isInteger(limit) || limit < 1 || limit > SESSIONS_PAGE_MAX) {
    response.status(400).json({ error: 'invalid_limit', max: SESSIONS_PAGE_MAX });
    return;
  }
  if (heard !== undefined && heard !== 'true' && heard !== 'false') {
    response.status(400).json({ error: 'invalid_heard' });
    return;
  }
  // Position is creation time then ID, so a page never skips or repeats a result
  // when older ones expire between requests.
  const position = (session) => `${String(session.createdAt).padStart(15, '0')}:${session.id}`;
  const after = String(request.query.after || '');
  const matching = [...sessions.values()]
    .filter((session) => isRetainedSession(session, now) && session.createdAt >= since && session.createdAt <= until)
    .filter((session) => !code || session.code === code)
    .filter((session) => heard === undefined || (session.matchedAt > 0) === (heard === 'true'))
    .map((session) => ({ session, at: position(session) }))
    .sort((left, right) => (left.at < right.at ? -1 : 1));
  const remaining = matching.filter((entry) => entry.at > after);
  const page = remaining.slice(0, limit);
  response.json({
    serverTime: now,
    version: APP_VERSION,
    since,
    until,
    total: matching.length,
    next: remaining.length > page.length ? page[page.length - 1].at : null,
    sessions: page.map((entry) => sessionWithScore(entry.session, request)),
  });
});

function sendApp(request, response) {
  response.type('html').send(renderHtmlTemplate(appHtmlTemplate, request));
}

function sendLanding(request, response) {
  response.type('html').send(renderHtmlTemplate(landingHtmlTemplate, request, 'Verification'));
}

function sendShare(request, response) {
  response.type('html').send(renderHtmlTemplate(shareHtmlTemplate, request, 'Shared Result'));
}

app.get('/', (request, response) => {
  if (TURNSTILE_ENABLED && !hasTurnstileAccess(request)) {
    sendLanding(request, response);
    return;
  }
  response.redirect('/app');
});

app.get('/app', (request, response) => {
  if (TURNSTILE_ENABLED && !hasTurnstileAccess(request)) {
    response.redirect('/');
    return;
  }
  sendApp(request, response);
});

app.get('/share/:sessionId', (request, response) => {
  sendShare(request, response);
});

app.get(/.*/, (request, response) => {
  if (TURNSTILE_ENABLED && !hasTurnstileAccess(request)) {
    response.redirect('/');
    return;
  }
  sendApp(request, response);
});

const server = http.createServer(app);
const wss = new WebSocketServer({ noServer: true });

let mqttClient = null;
let mqttConnected = false;
let mqttEverConnected = false;
let lastSnapshotSentAt = 0;
let snapshotTimer = null;
let pruneInterval = null;

// Open pages get at most one snapshot a second. A busy check is heard as well over
// a hundred packet copies within seconds, and every snapshot makes each open page
// ask for its checks again, so one per copy could keep the server busy for half a
// minute. A forced update inside that second is sent when it ends, so the last
// change always arrives.
function broadcastSnapshot(force = false) {
  const waited = Date.now() - lastSnapshotSentAt;
  // Negative after the clock is set back: send, rather than wait to catch up.
  if (waited >= 0 && waited < SNAPSHOT_MIN_INTERVAL_MS) {
    if (force && !snapshotTimer) {
      snapshotTimer = setTimeout(sendSnapshot, SNAPSHOT_MIN_INTERVAL_MS - waited);
      snapshotTimer.unref?.();
    }
    return;
  }
  sendSnapshot();
}

function sendSnapshot() {
  clearTimeout(snapshotTimer);
  snapshotTimer = null;
  lastSnapshotSentAt = Date.now();
  const payload = JSON.stringify({
    type: 'snapshot',
    data: snapshotPayload(),
  });
  for (const client of wss.clients) {
    if (client.readyState === 1) {
      client.send(payload);
    }
  }
}

wss.on('connection', (socket) => {
  socket.send(JSON.stringify({
    type: 'snapshot',
    data: snapshotPayload(),
  }));
  // Browser heartbeat (app.js): after a quiet spell the page sends "ping" and
  // replaces the socket if nothing comes back, which is how it finds a
  // connection a phone lost while the tab was in the background. Anything
  // else a client sends is ignored, as before.
  socket.on('message', (data, isBinary) => {
    if (!isBinary && data.length === 4 && data.toString() === 'ping' && socket.readyState === 1) {
      socket.send('{"type":"pong"}');
    }
  });
});

server.on('upgrade', (request, socket, head) => {
  wss.handleUpgrade(request, socket, head, (ws) => {
    wss.emit('connection', ws, request);
  });
});

function startMqtt() {
  const options = {
    clientId: envValue(
      'MQTT_CLIENT_ID',
      `mesh-health-${randomBytes(3).toString('hex')}`,
    ),
    clean: true,
    reconnectPeriod: 5000,
    connectTimeout: 10000,
  };

  const username = envValue('MQTT_USERNAME', '');
  const password = envValue('MQTT_PASSWORD', '');
  if (username) {
    options.username = username;
    options.password = password;
  }

  mqttClient = mqtt.connect(MQTT_URL, options);

  mqttClient.on('connect', () => {
    mqttConnected = true;
    mqttEverConnected = true;
    feedHealth.link(true, Date.now());
    logger.info(`[mqtt] connected ${brokerLabel(MQTT_URL)}`);
    for (const topic of MQTT_TOPICS) {
      mqttClient.subscribe(topic, (error) => {
        if (error) {
          logger.warn(`[mqtt] subscribe failed ${topic}: ${error.message}`);
          return;
        }
        logger.info(`[mqtt] subscribed ${topic}`);
      });
    }
    broadcastSnapshot(true);
  });

  mqttClient.on('reconnect', () => {
    mqttConnected = false;
    broadcastSnapshot(true);
  });

  mqttClient.on('close', () => {
    // Only a connection that was up can go down: the first connect is not an outage.
    if (mqttEverConnected) {
      feedHealth.link(false, Date.now());
    }
    mqttConnected = false;
    broadcastSnapshot(true);
  });

  mqttClient.on('error', (error) => {
    mqttConnected = false;
    logger.warn(`[mqtt] ${error.message}`);
    broadcastSnapshot(true);
  });

  // Feed connection logging (lib/mqtt-state-log.js): when and why the feed
  // closes, time up and down, reconnect attempts, open checks. Log lines only.
  const feedLog = attachMqttStateLogging(mqttClient, {
    logger,
    broker: brokerLabel(MQTT_URL),
    openCheckCount: countOpenChecks,
  });

  mqttClient.on('message', (topic, payload, packet) => {
    feedLog.noteMessage();
    ingestMqttMessage(topic, payload, packet);
  });
}

// Checks still listening for receipts: not expired and inside their window.
function countOpenChecks(now = Date.now()) {
  let open = 0;
  for (const session of sessions.values()) {
    if (session.status !== 'expired' && now < session.expiresAt) {
      open += 1;
    }
  }
  return open;
}

function startRuntime() {
  if (pruneInterval) {
    return;
  }
  pruneInterval = setInterval(() => {
    const rebuilt = rebuildPendingLiveLists();
    const changed = pruneState() || rebuilt;
    if (changed) {
      broadcastSnapshot(true);
    } else {
      broadcastSnapshot(false);
    }
  }, 10000);
  if (OBSERVER_RESEED_ENABLED) {
    reseedLastDayKey = loadLastReseedDayKey();
    reseedInterval = setInterval(maybeRunScheduledReseed, 600000);
    logger.info(
      `[reseed] self-refresh on, daily after ${String(OBSERVER_RESEED_HOUR).padStart(2, '0')}:00 local`
      + `${reseedLastDayKey ? `, last scheduled pass ${reseedLastDayKey}` : ''}`,
    );
    // A widened boundary only reaches observer positions through a pass, so a
    // deploy that changes the region inputs runs one now rather than waiting
    // for OBSERVER_RESEED_HOUR. The hour is deliberately not consulted: the
    // trigger is the edit, not the clock. Fires once per changed fingerprint,
    // because the pass itself records the new one.
    const fingerprint = computeRegionFingerprint();
    const seeded = loadLastReseedFingerprint();
    reseedBootFingerprint = fingerprint;
    reseedLastSeededFingerprint = seeded;
    if (fingerprint && fingerprint !== seeded) {
      reseedBootTimer = setTimeout(() => {
        reseedBootTimer = null;
        runObserverReseed('boot').catch((error) => {
          logger.warn(`[reseed] boot pass rejected: ${error.message}`);
        });
      }, OBSERVER_RESEED_BOOT_DELAY_MS);
      reseedBootTimer.unref?.();
      logger.info(
        `[reseed] region inputs changed (${seeded || 'none recorded'} -> ${fingerprint});`
        + ` boot pass in ${Math.round(OBSERVER_RESEED_BOOT_DELAY_MS / 1000)}s`,
      );
    }
  }
  if (FEED_HEALTH_URL) {
    pollFeedHealth();
    feedHealthTimer = setInterval(pollFeedHealth, FEED_HEALTH_POLL_MS);
    feedHealthTimer.unref?.();
    logger.info(`[feeds] reading feed status from ${FEED_HEALTH_URL}`);
    if (FEED_LABELS.invalid.length > 0) {
      logger.warn(`[feeds] FEED_LABELS entries ignored, expected name=Name: ${FEED_LABELS.invalid.join(', ')}`);
    }
  }
  startMqtt();

  server.listen(PORT, () => {
    logger.info(`[web] listening on http://localhost:${PORT}`);
    logger.info(
      `[web] using broker ${brokerLabel(MQTT_URL)} and ${
        testChannelHash ? `#${testChannelName} (${testChannelHash})` : `#${testChannelName}`
      }`,
    );
    if (!decoderKeyCandidates.length) {
      logger.warn('[web] no decoder key configured for the test channel');
    }
    if (!CARTO_BASEMAP_KEY) {
      logger.warn(
        '[web] no CARTO_BASEMAP_KEY set - the coverage map falls back to OpenStreetMap tiles (free key: https://carto.com/basemaps/apikey/)',
      );
    } else if (mapTileConfig().darkTileUrl.includes('cartocdn.com') === false) {
      logger.info('[web] CARTO key set but MAP_TILE_DARK_URL overrides the dark basemap');
    }
    logger.info(`[web] log level ${logger.level}`);
  });
}

export function resetTestState() {
  flushScheduledWrites();
  sessions.clear();
  messageToSession.clear();
  rateLimitBuckets.clear();
  turnstileAuthTokens.clear();
  observerState.clear();
  observerActivityHistory.clear();
  for (const [key, entry] of baselineObserverActivityHistory.entries()) {
    observerActivityHistory.set(key, {
      days: { ...(entry?.days || {}) },
      lastPacketAt: Number(entry?.lastPacketAt || 0),
      ...(entry?.feeds ? { feeds: { ...entry.feeds } } : {}),
    });
  }
  primeObserverDirectory();
  if (!DISABLE_RESULTS_FILE_WRITES) {
    writeResultsFile();
  }
  if (scopeEvidenceWriteTimer) {
    clearTimeout(scopeEvidenceWriteTimer);
    scopeEvidenceWriteTimer = null;
  }
  scopeEvidence.restore(null);
  clearTimeout(snapshotTimer);
  snapshotTimer = null;
  lastSnapshotSentAt = 0;
  lastAnyObserverPacketAt = 0;
  liveListRefillStartedAt = 0;
  feedHealth.reset();
  feedHealthState = '';
}

export { applyFeedHealth, feedHealth, flushScheduledWrites, pruneState, rebuildPendingLiveLists };

export function ingestMqttMessage(topic, payload, packet = {}) {
  const parts = String(topic || '').split('/');
  const streamType = parts[parts.length - 1] || '';
  const observerKey = parts[parts.length - 2] || '';
  if (!observerKey) {
    return;
  }
  // meshcore/<CODE>/<pubkey>/<stream> - the segment before the key is the uplink
  // gateway's airport identifier. Upstream discards it; it is the only region
  // signal available for an observer that never publishes a position.
  if (parts.length >= 3) {
    updateObserverUplinkCode(observerKey, parts[parts.length - 3]);
  }
  const stored = Boolean(packet?.retain);
  if (streamType === 'packets') {
    // Packets are never stored by the feeds in use; an old one is not a new hearing.
    if (stored) {
      return;
    }
    handlePacketMessage(topic, observerKey, payload);
    return;
  }
  if (streamType === 'status' || streamType === 'internal') {
    if (handleObserverMetadata(topic, observerKey, payload, stored)) {
      broadcastSnapshot(true);
    }
  }
}

export {
  computeRegionFingerprint,
  placeOutlineGeometry,
  regionOutlineCollection,
  loadLastReseedFingerprint,
  runObserverReseed,
  app,
  server,
  APP_DATA_DIR,
  OBSERVERS_FILE_PATH,
  OBSERVER_ACTIVITY_FILE_PATH,
  RESULTS_FILE_PATH,
};

if (IS_MAIN_MODULE && !DISABLE_RUNTIME) {
  startRuntime();
}
