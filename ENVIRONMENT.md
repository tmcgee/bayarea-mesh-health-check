# Environment Variables

Copy `.env.example` to `.env` and set only the values your deployment needs.
Runtime configuration should stay in `.env`; do not hardcode deployment values
in source files.

## App

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `3090` | HTTP listen port inside the container. |
| `APP_TITLE` | `Mesh Health Check` | Main site title and metadata title. |
| `APP_EYEBROW` | `MeshCore Observer Coverage` | Small hero/dashboard label. |
| `APP_HEADLINE` | `Check your mesh reach.` | Hero headline on the dashboard. |
| `APP_DESCRIPTION` | Generated coverage description | Site description and social metadata. |
| `SITE_URL` | blank | Public site URL used for generated absolute share links and social metadata. Set it behind a reverse proxy that serves one hostname; leave it blank when several hostnames serve the app, so each one self-references via the request `Host` header. |
| `CORESCOPE_URL` | blank | Optional CoreScope root URL. When set, matched message hashes link to `#/packets/<hash>`. |
| `CARTO_BASEMAP_KEY` | blank | Public browser key for CARTO raster map tiles. Without it, the coverage map uses OpenStreetMap tiles in both themes while the dashboard keeps its dark theme. `CARTO_API_KEY` is accepted as a legacy alias. |
| `MAP_TILE_DARK_URL` | blank | Full tile-URL override for the dark basemap. Wins over `CARTO_BASEMAP_KEY`. |
| `MAP_TILE_LIGHT_URL` | blank | Full tile-URL override for the light basemap. Wins over `CARTO_BASEMAP_KEY`. |
| `EXTERNAL_LINK_URL` | blank | Optional HTTP(S) hero/control-center external link URL. Other URL schemes are rejected. |
| `EXTERNAL_LINK_LABEL` | blank | Label for the optional external link. |
| `EXPLAINER_VIDEO_URL` | blank | Optional HTTP(S) link to an explainer video, opened in a new tab. The app page shows "Watch how it works" in the Three Easy Steps header; the share page shows "New to MeshCore? Watch the explainer video" under the header. The query string is kept (YouTube's `?v=`). Other URL schemes are rejected. Blank hides the link on both pages. |
| `LOG_LEVEL` | `info` | Use `debug` only while troubleshooting ingest or decode behavior. |
| `TRUST_PROXY` | `1` | Express proxy trust setting. Use `1` behind one trusted reverse proxy or `false` for direct access so client IP rate limits cannot be spoofed with forwarded headers. |
| `DISTANCE_UNIT` | `mi` | Distance labels for packet-path estimates. Use `mi` or `km`. |

As of August 2026, CARTO requires an API key for its raster basemaps. Keep the
project key in `.env`, not Git. CARTO's browser integration exposes the key in
tile request URLs, so scope it to this project and its deployment hostnames.

## Storage

| Variable | Default | Purpose |
| --- | --- | --- |
| `OBSERVERS_FILE` | `data/observer.json` | Persistent observer profile map with `name`, `lat`, and `lon`. |
| `OBSERVER_ACTIVITY_FILE` | `data/observer-activity.json` | Rolling observer packet history for dynamic default observer ranking. |
| `RESULTS_FILE` | `data/session-results.json` | Retained session result store for `/share/:sessionId` links. |
| `OBSERVER_RESEED_ENABLED` | `false` | Run the CoreScope seeding pass in-process, once a day. Removes the need for an external scheduler and for stopping the app to write `OBSERVERS_FILE`. |
| `OBSERVER_RESEED_HOUR` | `4` | Local-time hour after which the daily pass runs. Checked every ten minutes, once per calendar day, so a restart cannot make the day's pass skip. |
| `OBSERVER_RESEED_SCRIPT` | `seed-observers.py` | Script the refresh runs, resolved against the app directory. |
| `OBSERVER_RESEED_PYTHON` | `python3` | Interpreter used to run it. |
| `OBSERVER_RESEED_LOG` | `data/reseed-log.jsonl` | One JSON line per pass: counts, newly located and still-unlocated observers, hash-width moves, duration. |
| `OBSERVER_RESEED_TIMEOUT_MS` | `240000` | Hard timeout for the script. |
| `OBSERVER_RESEED_BOOT_DELAY_MS` | `60000` | Delay before the boot pass that fires when the region inputs (`REGIONS_FILE`, or in tree mode the scope tree, shape manifest and overrides) or `UPLINK_CODES_FILE` no longer match the fingerprint recorded by the last successful pass. Ignores `OBSERVER_RESEED_HOUR`, needs `OBSERVER_RESEED_ENABLED`, and does not consume the day's scheduled run. |
| `ADMIN_TOKEN` | blank | When set, exposes `POST /api/admin/reseed` and `GET /api/admin/reseed`, authenticated with an `x-admin-token` header, so an outside scheduler can drive or inspect the refresh. Both routes 404 while it is blank. `GET /api/reseed-status` is always public and read-only: whether the last pass ran and succeeded, with counts and observer names but no paths or error text. |
| `SESSIONS_TOKEN` | blank | When set, exposes `GET /api/sessions`, authenticated with an `x-sessions-token` header. Read-only: full stored sessions, including sender names, messages and saved node positions, with their scores. The route 404s while it is blank. Use a long random value (`openssl rand -hex 32`), different from `ADMIN_TOKEN`. |
| `SEED_BACKUPS_KEEP` | `14` | Backups of `OBSERVERS_FILE` the script keeps; older `.bak-*` files are pruned after each write. |

Keep these paths under the mounted `data/` directory if data should survive
container rebuilds.

## MQTT

| Variable | Default | Purpose |
| --- | --- | --- |
| `MQTT_HOST` | `mqtt.example.net` | MQTT broker hostname when `MQTT_URL` is not set. |
| `MQTT_PORT` | `443` | MQTT broker port. |
| `MQTT_USERNAME` | blank | Optional MQTT username. |
| `MQTT_PASSWORD` | blank | Optional MQTT password. |
| `MQTT_TOPIC` | `meshcore/SITE/#` | Topic filter the app subscribes to. |
| `MQTT_TRANSPORT` | `websockets` | Use `websockets` or a TCP transport. |
| `MQTT_WS_PATH` | `/` | WebSocket path for MQTT-over-WebSocket brokers. |
| `MQTT_TLS` | `true` | Enables TLS for MQTT connections. |
| `MQTT_CLIENT_ID` | blank | Optional fixed MQTT client ID. |
| `MQTT_URL` | blank | Optional full broker URL override, such as `wss://host.example:443/mqtt`. |
| `DASH_BROKER_HOST` | blank | UI-only public broker label. Does not affect the MQTT connection. |
| `FEED_HEALTH_URL` | blank | `/health` address of a relay that merges several feeds, such as `http://127.0.0.1:8099/health`. Read every 5 seconds. Observers carried only by a feed that was down when a message was sent are left out of that check's score. Blank turns this off. If the app runs in its own container, `127.0.0.1` is the container: use the relay's address on a shared Docker network. |
| `FEED_LABELS` | blank | Public names for the relay's feeds, as `name=Name` pairs with commas between them, such as `wcmesh=West Coast Mesh`. The first part is the feed's name on the relay (`SOURCE_<n>_NAME`). GoMesh and SacMesh are built in; a feed with no entry shows its relay name. Used only on the page and in the log, and a change also applies to saved results. |

## Channel

| Variable | Default | Purpose |
| --- | --- | --- |
| `CHANNELS_FILE` | blank | Optional repo-local channel file. Leave blank to use the direct channel env vars. |
| `TEST_CHANNEL_NAME` | `test-channel` | Channel name users send the health-check code to. |
| `TEST_CHANNEL_SECRET` | blank | Channel secret used to decode the configured channel. |
| `TEST_CHANNEL_HASH` | blank | Optional explicit channel hash when secret-based hash calculation is not desired. |

The backend keeps packet handling scoped to the configured test channel.

## Sessions

| Variable | Default | Purpose |
| --- | --- | --- |
| `SESSION_TTL_SECONDS` | `600` | Active code lifetime. |
| `RESULT_RETENTION_SECONDS` | `604800` | How long the app itself keeps results. Share links stop working then, unless the results service below is set. |
| `RESULTS_STORE_URL` | blank | Address of the read-only results service, a small Cloudflare Worker over the D1 copy of finished checks. With this and the token set, a share link the app no longer holds is read from there. Blank keeps links to `RESULT_RETENTION_SECONDS`. |
| `RESULTS_STORE_TOKEN` | blank | Secret sent to the results service in an `x-results-token` header. Must match the Worker's `RESULTS_TOKEN`. Use a long random value (`openssl rand -hex 32`). |
| `SAVED_RESULTS_DAYS` | `365` | How long share links work, from when the code was created, when the results service is set. Checks nobody heard are not in it and keep `RESULT_RETENTION_SECONDS`. |
| `MAX_USES_PER_CODE` | `3` | Maximum sends per generated code. Copies of one send (same sender timestamp, sender and text) count once. |
| `SESSION_HASH_ALIAS_WINDOW_SECONDS` | `180` | Fallback only: a copy without a matching sender timestamp still counts as the same send if its sender and text match within this window. |
| `BRIDGE_SENDER_MARKERS` | `↔` | Comma-separated prefixes a bridge adds to the sender name. Stripped (repeatedly) before senders are compared and from the sender shown. |
| `BRIDGE_NODE_PREFIXES` | empty | Comma-separated path-hop prefixes (2 bytes or more) of the far-side nodes that re-send bridged copies, e.g. `BD6E` (💧Bridge-sacmesh.org, the Sacramento bridge). In a bridged copy's path, the leg arriving at the first such hop, from whichever repeater precedes it, is the bridge: it is left out of the receipt's distance and drawn in long dashes on the map. If the bridge node is the first hop, the bridge leg is not known. When empty, bridged receipts are still labelled, but their distance is not estimated. |
| `SESSION_RATE_WINDOW_SECONDS` | `600` | Rate-limit window for creating sessions. |
| `SESSION_RATE_MAX` | `30` | Max session creations per rate-limit window. |

## Observers

| Variable | Default | Purpose |
| --- | --- | --- |
| `KNOWN_OBSERVERS` | blank | Comma-separated full observer pubkeys for a fixed default target set. |
| `OBSERVER_TOP_WINDOW_DAYS` | `7` | Lookback window for dynamic top-observer ranking. |
| `OBSERVER_TOP_COUNT` | `10` | Number of observers auto-selected when `KNOWN_OBSERVERS` is blank. |
| `OBSERVER_HASH_DISPLAY_BYTES` | `1` | UI hash prefix width: `1` = `AB`, `2` = `ABCD`, `3` = `ABCDEF`. |
| `OBSERVER_ACTIVE_WINDOW_SECONDS` | `900` | Active observer fallback window when no ranking history exists. |
| `OBSERVER_LIVE_LIST_SETTLE_SECONDS` | `120` | With `OBSERVER_TARGET_MODE=active`, a code made while no observer was live (after a restart or a broker outage) is scored against the live list taken this long after packets resumed, not the `OBSERVER_TOP_COUNT` stand-in. Until then it shows who heard it and no percentage. |
| `OBSERVER_RETENTION_SECONDS` | `14400` | Age cutoff for dashboard/map observers (4 hours; values under 300 are raised to 300). Set `0` to disable pruning. |

`OBSERVER_HASH_DISPLAY_BYTES` only changes display labels. It does not restrict
which packets or path-hop sizes the app accepts.

Packet path distances are estimates based on observer coordinates and path-hop
hashes that can be matched back to known observers. Unknown or ambiguous hops
are skipped. If no hop-by-hop distance can be calculated, the longest packet
metric falls back to the farthest pair of receipt observers with coordinates.
When known observer anchors appear on both sides of unknown or no-coordinate
hops, the app still estimates that gap and marks it as estimated. Receipt cards
show path distance when available and fall back to observer-span distance when
only receipt observer coordinates are available. When a check closes, the matched
nodes and their positions are saved with it, so a finished result keeps its
distances if a node later moves or its ID becomes ambiguous.

## Regions

| Variable | Default | Purpose |
| --- | --- | --- |
| `REGION_SHAPES_DIR` | blank | 1.2.0 tree mode: the shape library (`regions/shapes`). Places come from `MESHCORE_REGION_SCOPES_FILE`, outlines from these shapes, and `REGIONS_FILE` is ignored. Blank keeps the 1.1.0 flat-file mode. |
| `REGION_OVERRIDES_FILE` | blank | Tree mode: coverage (which places are shown and scored), shape lists for places whose outline name does not match, and exclusions (`regions/region-overrides.json`). Blank means no coverage, so no places. |
| `REGIONS_FILE` | blank | 1.1.0 flat-file mode: GeoJSON FeatureCollection used to assign observer regions. Ignored when `REGION_SHAPES_DIR` is set. |
| `REGION_NAME_PROPERTY` | `name` | Feature property used as the child region label. |
| `REGION_GROUP_PROPERTY` | `group` | Feature property used as the parent group label. |
| `REGION_PARENT_PROPERTY` | `parentRegion` | Optional feature property naming a parent region above the group (e.g. Bay Area over North Bay). Shown as a labelled cluster of group chips that selects them all. Absent or empty: no parent level. |

Bundled examples include:

- `regions/us-states.geojson`
- `regions/us-places.geojson`
- `regions/uk.geojson`
- `regions/de-bundeslaender.geojson`

Leave both `REGION_SHAPES_DIR` and `REGIONS_FILE` blank to disable region
detection. The Bay Area deployment uses tree mode:

```env
MESHCORE_REGION_SCOPES_FILE=regions/us-ca-meshcore-scopes.json,regions/us-nv-meshcore-scopes.json
REGION_SHAPES_DIR=regions/shapes
REGION_OVERRIDES_FILE=regions/region-overrides.json
```

In tree mode the reseed fingerprint covers the scope tree, the shape manifest,
the overrides file and `UPLINK_CODES_FILE`, so switching modes changes it and
fires one boot pass when reseeding is enabled. `seed-observers.py` reads the
same three variables and asks `scripts/region-candidates.js` (run with
`SEED_NODE_BINARY`, set by the server to its own Node) which places a point
falls in, so the seed and the server cannot disagree about the boundary.

## MeshCore routing scopes

| Variable | Default | Purpose |
| --- | --- | --- |
| `MESHCORE_REGION_SCOPES_FILE` | blank | A matkam/meshcore-settings `regions.json` tree (format 2) whose codes are the MeshCore region scope names to recognise in matched receipts. Resolved against the app directory. 1.4.0: a comma-separated list of trees, loaded in order into one set of places and names (a root entry such as `us` may repeat; any other repeated code fails startup). The Bay Area lists the California tree, then `regions/us-nv-meshcore-scopes.json`. Blank turns name matching off; scoped receipts are still marked as scoped. A configured file that is missing or invalid stops startup. |

Each matched receipt records its transport code. A code that matches one listed
name shows that name, a code matching more than one shows `Ambiguous: a or b`,
an unlisted code shows `Scoped, name not listed`, and a flood or direct packet
shows `Unscoped`. Names follow the firmware rules: at most 30 bytes, no
duplicates, at most 1024 names, file at most 64 KiB. Written with or without the
leading `#`. The file is a [matkam/meshcore-settings](https://github.com/matkam/meshcore-settings)
`data/regions.json` tree (format 2): every `code` in its root chain, places and
tags is a name. The Bay Area file, `regions/us-ca-meshcore-scopes.json`, is that
file unchanged at the pinned commit (73 names). Its county outlines also give
each subregion its scope for the location opt-in's channel suggestion. It is not
part of the re-seed fingerprint. `npm run check:scopes` reports, read
only, whether that repo has moved on from the pinned commit.

| Variable | Default | Purpose |
| --- | --- | --- |
| `REGIONAL_TEST_CHANNELS` | on | Also read `#<region>-<TEST_CHANNEL_NAME>` for every scope name (`#slo-healthcheck`). Needs `MESHCORE_REGION_SCOPES_FILE`; without it, or with `false`, only the primary channel is read. |
| `MESHCORE_SCOPE_EVIDENCE_FILE` | `meshcore-scope-evidence.json` beside `OBSERVER_ACTIVITY_FILE` | Where per-repeater scope evidence is kept (7 days). Created on the first scoped or advert packet; an unreadable file is logged and ignored. |

Scope evidence needs no setting to run. It records each advertiser heard by an
in-area observer with the scope its own flood advert carried, and each path hop
of a scoped flood packet with the scopes it repeated. Names are matched with the
`MESHCORE_REGION_SCOPES_FILE` list; without one, scoped entries read `disabled`.
A code that matches no listed name is kept as `(unlisted)`. Read it at
`GET /api/meshcore-scope-evidence` (`?all=1` adds advertisers heard unscoped).

## Turnstile

| Variable | Default | Purpose |
| --- | --- | --- |
| `TURNSTILE_ENABLED` | `true` | Enables the Cloudflare Turnstile landing flow. |
| `TURNSTILE_SITE_KEY` | blank | Public Turnstile site key. |
| `TURNSTILE_SECRET_KEY` | blank | Secret Turnstile verification key. |
| `TURNSTILE_API_URL` | Cloudflare verify endpoint | Verification API endpoint. |
| `TURNSTILE_COOKIE_NAME` | `mesh_health_turnstile` | Signed access cookie name. |
| `TURNSTILE_TOKEN_TTL_SECONDS` | `86400` | Turnstile access lifetime. |
| `TURNSTILE_BOT_BYPASS` | `true` | Allows known link-preview bots to read public metadata. |
| `TURNSTILE_BOT_ALLOWLIST` | common social bots | Comma-separated lowercase user-agent fragments. |
| `TURNSTILE_VERIFY_RATE_WINDOW_SECONDS` | `600` | Rate-limit window for Turnstile verification. |
| `TURNSTILE_VERIFY_RATE_MAX` | `10` | Max verification attempts per rate-limit window. |

Turnstile is recommended for public deployments. Private/internal deployments
can disable it.
