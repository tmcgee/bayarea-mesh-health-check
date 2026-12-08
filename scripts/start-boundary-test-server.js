// Smoke-test server for the boundary rule (test/smoke/boundary.spec.js).
// Runs the real server with a one-square region, an uplink-code table and a
// few fake observers, two of them out of area. A loopback-only control port
// (PORT + 100) lets the test feed it MQTT messages, since the runtime (and so
// the broker) is off. Never used by the app itself.
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const port = Number(process.env.PORT || 3095);
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mesh-health-boundary-smoke-'));
const files = {
  observers: path.join(tempDir, 'observer.json'),
  activity: path.join(tempDir, 'observer-activity.json'),
  results: path.join(tempDir, 'session-results.json'),
  regions: path.join(tempDir, 'regions.geojson'),
  codes: path.join(tempDir, 'uplink-codes.json'),
};
const square = (label, macro, west, south, east, north) => ({
  type: 'Feature',
  properties: { label, macro },
  geometry: { type: 'Polygon', coordinates: [[[west, south], [east, south], [east, north], [west, north], [west, south]]] },
});
fs.writeFileSync(files.observers, '{}\n');
fs.writeFileSync(files.activity, '{\n  "version": 1,\n  "observers": {}\n}\n');
fs.writeFileSync(files.results, '{\n  "version": 1,\n  "sessions": []\n}\n');
fs.writeFileSync(files.regions, `${JSON.stringify({ type: 'FeatureCollection', features: [square('Alpha', 'North', 0, 0, 1, 1)] })}\n`);
fs.writeFileSync(files.codes, `${JSON.stringify({
  codes: { SFO: { group: 'North', label: 'San Francisco' } },
  outOfArea: { XXX: 'Somewhere else' },
})}\n`);

Object.assign(process.env, {
  MESH_HEALTH_SKIP_ENV_FILE: 'true',
  MESH_HEALTH_DISABLE_RUNTIME: 'true',
  TURNSTILE_ENABLED: 'false',
  LOG_LEVEL: 'error',
  OBSERVERS_FILE: files.observers,
  OBSERVER_ACTIVITY_FILE: files.activity,
  RESULTS_FILE: files.results,
  REGIONS_FILE: files.regions,
  REGION_NAME_PROPERTY: 'label',
  REGION_GROUP_PROPERTY: 'macro',
  UPLINK_CODES_FILE: files.codes,
  REGION_FALLBACK: 'uplink-code',
  TEST_CHANNEL_NAME: 'health-check',
  TEST_CHANNEL_SECRET: 'E6D973AAC5101145AD3A3F3A0B3D52EB',
  OBSERVER_RETENTION_SECONDS: '14400',
  OBSERVER_TARGET_MODE: 'active',
  OBSERVER_MIN_SCORING_SET: '1',
  REQUIRE_REGION_MATCH: 'false',
  // As in production: the map plots every located observer, not only the target.
  MAP_OBSERVER_SCOPE: 'directory',
});
delete process.env.SITE_URL;
delete process.env.KNOWN_OBSERVERS;

const { ingestMqttMessage, server } = await import('../server.js');

const control = http.createServer((request, response) => {
  if (request.method !== 'POST' || request.url !== '/ingest') {
    response.writeHead(404).end();
    return;
  }
  let body = '';
  request.on('data', (chunk) => { body += chunk; });
  request.on('end', () => {
    try {
      for (const { topic, payload } of JSON.parse(body)) {
        ingestMqttMessage(topic, Buffer.from(JSON.stringify(payload)));
      }
      response.writeHead(204).end();
    } catch (error) {
      response.writeHead(400).end(String(error.message));
    }
  });
});

control.listen(port + 100, '127.0.0.1');
server.listen(port, '127.0.0.1', () => {
  console.log(`[boundary-test-web] listening on http://127.0.0.1:${port}`);
});
const cleanup = () => fs.rmSync(tempDir, { recursive: true, force: true });
process.on('exit', cleanup);
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => process.exit(0));
