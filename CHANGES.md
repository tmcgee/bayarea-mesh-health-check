# Changes

From 1.0.0 this fork numbers its own releases with SemVer and carries the
upstream base as build metadata: `1.0.0+upstream.1.3.8` is fork release 1.0.0,
built on upstream `v1.3.8`. Major breaks existing setups, minor adds features,
patch fixes. Releases before 1.0.0 were `1.3.8+bayarea.1` to `1.3.8+bayarea.22`:
upstream `v1.3.8` plus a Bay Area build counter. Sections named `vX.Y.Z` alone are
upstream's own releases.

## v1.8.1+upstream.1.3.8

- Open pages get at most one live update a second. Each packet copy of a check
  used to send a full update to every open page, and each page then asked for its
  checks again. With the merged SacMesh and GoMesh feed a busy check has well over
  a hundred copies, which could leave pages waiting 20 seconds or more. The
  first change is still sent at once and the last one always arrives. Scores and
  what is saved are unchanged. No settings changed.

## v1.8.0+upstream.1.3.8

- Share links can work for a year instead of 7 days. When the app no longer holds
  a check, it reads the finished result from the D1 copy through a small read-only
  service, and shows the same page. Names, positions, the map and the list are
  as saved with the check, without observers that were not in it.
- Off until `RESULTS_STORE_URL` and `RESULTS_STORE_TOKEN` are set; until then
  links last 7 days, as before. `SAVED_RESULTS_DAYS` changes the year.
- Only checks that were heard, and that were copied with their names and
  positions, are kept longer. Links to codes nobody heard still last 7 days.
- A check sent while a feed was down keeps its note and its unscored observers on
  those pages too.
- If the service does not answer, the page says "This result can't be loaded
  right now. Trying again." and does so, rather than calling the result gone.
- An airtime the observer did not send stays "n/a", and a missing RSSI or SNR
  is left out. They were saved as 0, so they read "0 ms", "RSSI 0" and "SNR 0"
  after a restart, and would have on every older result. The Signal and Latency
  bars on a receipt are empty when there is no reading. They were drawn part full.

## v1.7.0+upstream.1.3.8

- Checks are saved in the background. The results file holds a week of checks
  and was rewritten whole after each batch of observers, with the server
  waiting. With more observers, as on a merged SacMesh and GoMesh feed, that
  could stop the pages and the MQTT feed for seconds at a time. Now a save
  builds only the checks that are still open and copies the finished ones from
  the last file, and the server carries on meanwhile. It also needs far less
  memory.
- The observer activity and scope evidence files are saved in the background
  too, because they waited on the disk behind the results file.
- A save that fails, for example on a full disk, is logged and tried again
  after 10 seconds. It used to stop the app.
- The files are the same as before, so going back to 1.6.1 needs no changes.
  While a save runs there is a second copy, `session-results.json.saving`, so
  the disk needs room for two.
- No other changes. Scores, pages and `.env` are the same as in 1.6.1.

## v1.6.1+upstream.1.3.8

- Security: `ws` 8.23.1 to 8.23.4. Closes two ways for a visitor to overload the
  server through the live-update connection: using up its memory
  (GHSA-rx28-c24h-x234) and stalling it with many tiny pieces of a message
  (GHSA-25qv-j4h4-x525). Two more fixes need message compression, which this app
  leaves off (GHSA-w7p6-25gg-jppr, GHSA-8862-65x6-997w).
- `mqtt` 5.17.0 to 5.18.1. Its security fixes concern MQTT 5, SOCKS proxies and
  field or topic names this app does not use.
- No other changes. Scores, pages and `.env` are the same as in 1.6.0.

## v1.6.0+upstream.1.3.8

- The app can run on a relay that merges several MQTT feeds, such as SacMesh and
  GoMesh, and score fairly when one of them drops. Set `FEED_HEALTH_URL` to the
  relay's `/health` address. A feed that was down at any time from 30 seconds
  before to 30 seconds after a message was first heard was down for that check:
  - Observers that only that feed carries are left out of the score, whether or
    not they heard it, because the ones that missed it cannot be told from the
    ones that could not report. The ones that heard it stay on the list and the
    map, marked "Not scored: its feed was down". Beside the score: "The SacMesh
    feed was down when this was sent, so 46 observers aren't scored."
  - With every feed down there is no percentage, only who heard it.
  - Which feeds were down is saved with the check (`feedOutcome`) and does not
    change later, except once while the code is open, if the relay finds out
    late that a connected feed had been silent.
  - Which feed carries an observer comes from the relay's `_relay.source` tag
    over the last 24 hours, kept in the observer activity file. An observer with
    no tag is never left out.
- The MQTT label on the app page covers the feeds too: "MQTT online", "1 of 2
  feeds down", "Feeds down" or "Feed status unknown". `/api/bootstrap` has the
  same under `mqtt.feedStatus`. The share page's label is unchanged.
- `FEED_LABELS` gives a feed its public name, such as `wcmesh=West Coast Mesh`.
  GoMesh and SacMesh are built in; any other feed shows its relay name.
- A packet that arrives without a message ID, as SacMesh packets do, now gets
  the 16-character ID that CoreScope uses, worked out from the packet. The
  app had used the decoder's 8-character ID, so the message packet link led
  nowhere. A result saved with the short ID keeps it.
- A packet ID sent as the full 64 characters, as two BD6E observers do, is cut to
  the usual 16, so its message packet link works. Saved results get this too.
- With `FEED_HEALTH_URL` blank, the default, or when it cannot be read, scores
  are worked out exactly as in 1.5.2.
- A stored (retained) status message updates an observer's name, code, frequency
  and position but no longer makes it live. A relay sends every observer's last
  stored status when the app connects, which would have put observers that had
  been silent for days on the live list. This applies on any broker.

## v1.5.2+upstream.1.3.8

- `GET /api/sessions` now returns everything a result page shows, so a copy of a
  finished check stays complete after the app deletes it. New on each session:
  `savedPositions` (the repeaters its paths matched and where they were when it
  closed, `null` while it is open), `observerDetails` (name, position, path ID
  width and extra-reach area of every observer the page lists, heard or not) and
  `score.regionCoverage` (Regions Reached for All). Pages of results are larger.
  The app page, the share page, the results file and `.env` are unchanged.

## v1.5.1+upstream.1.3.8

- A finished check keeps its distance. Until now the app page, the share page
  and `GET /api/sessions` measured a result again on every read, so its Longest
  Packet could change days later when a repeater moved or a newly heard one
  shared its short path ID. When a check closes, the repeaters its paths matched
  and their positions are now saved with it (`savedPositions` in the results
  file; `GET /api/sessions` returns the distance, not the positions). The total,
  the legs and the path map all use them. Repeater names still follow renames.
  The distance still grows while the check is open. Results from before this
  release are saved with the figures they have the first time the app starts
  on it.

## v1.5.0+upstream.1.3.8

- Private, read-only access to stored sessions, off unless `SESSIONS_TOKEN` is
  set in `.env`. `GET /api/sessions` returns the sessions created in a time
  range: `since` and `until` (epoch milliseconds or an ISO date; the last hour
  by default), `heard=true` or `false`, `limit` (50, up to 100), and `after`,
  which takes the previous page's `next`. `code=MHC-XXXXXX` finds one by its
  code. Each is the stored record plus the score its result page shows. Send the
  token in an `x-sessions-token` header. It is separate from `ADMIN_TOKEN` and
  cannot change anything. `GET /api/sessions/<id>` stays public, as before.
- A result sent with 1-byte path IDs says so beside the score (app page and
  share page): "Sent with 1-byte path IDs, the MeshCore default. Many repeaters
  share the same ID, so most can't be named or mapped. The score is not
  affected." MHC-3EBF85 showed 53 repeaters as bare IDs with no names,
  positions or path maps, which looked like a fault. The note does not suggest
  changing the setting. It is hidden for 2-byte and 3-byte sends, mixed widths,
  and messages heard with no repeater hop.
- On desktop, the notes beside the score (extra reach, and why there is no
  grade) no longer push the stats below the ring. Each has its own row under
  both. Phones are unchanged.

## v1.4.2+upstream.1.3.8

- An optional explainer video link, set with `EXPLAINER_VIDEO_URL` in `.env`.
  The app page shows "Watch how it works" beside the Three Easy Steps
  heading. The share page shows "New to MeshCore? Watch the explainer video"
  under the header, and under Run Your Own Check on a phone: someone opening a
  shared link may not know MeshCore. Both open the video in a new tab. Blank,
  the default, hides the link on both pages. The video is linked, not
  embedded, so no YouTube content loads with the page.
- Step 2 reads "Send the code MHC-AB6783 as a message in the #health-check
  channel." It said "to the #health-check channel", which can read as sending
  the code somewhere other than an ordinary message.

## v1.4.1+upstream.1.3.8

- On phones, Longest Packet moves into the four cards at the top and Sender
  moves into Message Details (app page and share page). The sender already
  knows their own node name; how far the message went is the news. Desktop
  shows all eight cards as before, with Longest Packet in Sender's old place.
- The share page heading names the sender once the message is heard:
  "Observer coverage from Tim's Node." Someone opening a shared link is not
  the sender, and on a phone the Sender card is now further down. Before the
  message is heard it still reads "Observer coverage someone shared with
  you." Long names without spaces wrap instead of running off the card. The
  link preview is unchanged.
- When no receipt carries a path distance, the card reads "Farthest
  Observers: 2.1 mi apart" instead of "Longest Packet: 2.1 mi span". That
  figure is how far apart the two farthest observers that heard it are, not
  how far a packet travelled. The tooltip names the pair. Previous checks
  uses the same label.

## v1.4.0+upstream.1.3.8

- Region chips show heard out of the check once it has a result (app page and
  share page). They used to show how many observers are listed now, so a
  check reading 66/85 sat beside "All regions 93" (MHC-417EE0): the live
  count moves during a check and includes observers that were not in its set.
  Now "All regions 66/85", "Bay Area 24/30" and so on; per place the numbers
  come from `scopeScores`, the same figures as that region's score, and All
  uses the check's expected set. The phone summary chip matches. A region
  with none of its observers in the check shows no count. Before a result the
  chips keep the live count.
- The Heard / Not heard row counts the check too once it has a result (app
  page and share page): All 85, Heard 66, Not heard 19 for MHC-417EE0, which
  read All 93, Not heard 27 (the 27 included 8 observers that were not in the
  check). Not heard now lists only the check's misses, on the list and on the
  map; observers that were not in the check are still listed under All, after
  the "Not scored" note, and extra-reach receipts under Heard after theirs.
  A region chip narrows both rows the same way (Bay Area 30 / 24 / 6). Before
  a result the row counts the listed observers as before.
- Regions Reached counts observers placed by uplink code at region level.
  Each listed code names one place, so an observer that heard the message
  but publishes no position now reaches its top-level region (MHC-417EE0:
  Reno area's only heard observer has no position, so it read 5 / 6). Below
  region level, such as a region's own Regions Reached over its sub-regions,
  only observers with coordinates count, as before. The map is unchanged.

- Feed connection logging. A dropped MQTT feed connection used to leave no
  log line: `close` and `reconnect` only flipped the connected flag, and
  mqtt.js swallows stream errors that have no code (the drop that lost
  MHC-71B42B on the test instance, 2026-12-09 14:11 UTC). New
  `lib/mqtt-state-log.js` writes, each with an ISO UTC timestamp:
  - `closed <broker> after <up> up, last message <age> before, reason: <reason
    | no reason given>` on the first close after being connected;
  - a warn line `<n> check(s) open while the feed is down` when a check was
    still listening;
  - `still down after <d>, <n> attempts[, last error: …]` every 5 minutes, not
    one line per 5 s retry;
  - `reconnected <broker> after <d> down, <n> attempts`, after the existing
    `connected` line;
  - `closed by the app` at shutdown, which is not counted as a drop.
  Logging only: reconnect period, timeouts, keepalive, client id, topics,
  subscribe and ingest are unchanged. 10 unit tests in
  `test/mqtt-state-logging.test.js`.

- Share page follows the app page's order. On phones (720px and below) Run
  Your Own Check now sits under the title, the header sentence is hidden, and
  Light and Bay Area Mesh move to the footer, as on the app page.
- The "Retained Session / Shared Control" card and its large code box are
  replaced by one line: "Result for MHC-XXXXXX · Link until …". The "This is a
  saved result" sentence is gone; it still shows "That shared result is no
  longer available." when a link has run out.
- Share moved below the map in its own panel and relabelled "Share this
  result".
- Share page: the Status item is now "Sent", the time the result was sent
  (e.g. "Dec 7, 4:53 AM"). Status describes the code, which is accepted for
  10 minutes, while a shared link lasts a week, so it nearly always read
  EXPIRED beside a good result. The app page keeps Status.
- Pages no longer get stuck on "Waiting" after switching apps (app page and
  share page). Copying the code and switching to the MeshCore app to paste it
  backgrounds the tab; a phone can freeze a request in flight, and because a
  refresh waited for the one before it, the page could show "Waiting" for
  minutes after the server had the result (MHC-D9A97A: all 40 observers in
  within 25 s, page waiting nearly 5 minutes). Now:
  - every API request has a deadline (12 s; 20 s for making a code);
  - returning to the tab cancels a refresh still pending and starts a fresh
    one, and after more than 2 s away replaces the WebSocket; coming back
    online does the same;
  - a WebSocket heartbeat: after 15 s with no frame the page sends `ping`, the
    server answers `pong`, and after 30 s of silence the socket is replaced.
    The server's WebSocket handler gains the one-line `ping` reply.
- Share page: a result whose code has expired is final, so the page loads it
  once and stops (no 5 s poll, no WebSocket). It used to download the whole
  session (about 150 KB for a busy check) every 5 s and after every socket
  snapshot, up to once a second, for as long as the tab stayed open. A result
  still inside its code's life keeps updating, and a result that is gone stops
  too.
- App page: previous checks whose code has expired are no longer downloaded
  again. Each tab tracks up to 8 checks and refetched all of them every 5 s
  and after every socket snapshot; an expired check cannot change on the
  server, so its copy is kept (still listed under Previous checks) and only
  live and exhausted checks refresh (an exhausted code still collects late
  receipts of its last send until it expires). Once a check's result
  retention passes (7 days) it is dropped locally without asking the server.
  The share page uses the same rule for its shared result.
- Both pages: the `/api/bootstrap` poll runs once a minute instead of every
  5 s while the WebSocket is open and has sent a frame in the last 15 s. The
  bootstrap is the socket's own snapshot plus the Turnstile flag (about 87 KB
  on production), and the server broadcasts it at least every 10 s, so the
  5 s poll was downloading it again. The minute poll stays as a safety net and
  still notices a lapsed Turnstile verification. A closed, connecting or quiet
  socket gets the 5 s poll back at once; returning to the tab still refreshes
  immediately.
- Run Your Own Check has an icon (radio arcs, matching the logo), like the
  app's other main buttons. The share page's header button column is 204px
  instead of 172px so the wider button fits.

- `ws` 8.21.3 to 8.23.1, fixing a high-severity memory-exhaustion DoS via
  unbounded automatic pong responses (GHSA-37g9-w4hg-h9qr). `mqtt` 5.16.1 to
  5.17.0 for secure-transport and malformed-packet handling fixes. No other
  lockfile changes; no settings or data migration.
- Docker image hardening, as in upstream v1.4.3: the build applies Debian
  security updates on top of `node:26-slim`, and npm, npx and Yarn are removed
  from the runtime image after `npm ci` (the container starts with `node`).
  Production runs under systemd and is unaffected.
- Observers that are not scored are no longer on the map. Once a code has a
  scoring target, the map shows that target plus any extra-reach observer that
  heard it; an observer that was not active when the code was first heard (and
  did not hear it), or a quiet extra-reach one, keeps its "Not scored" card in
  the list but gets no marker, and the map frame and counts follow the scored
  set. With no code yet, or while a live list is loading, every located
  observer is shown as before.
- Boundary smoke tests against the real server (`test/smoke/boundary.spec.js`,
  `scripts/start-boundary-test-server.js`, a fourth Playwright project on port
  3095 with a loopback control port 3195 for feeding it MQTT messages): three
  out-of-area observers (a code in `outOfArea`, an unlisted code, an unlisted
  code with a position outside the region) hear a code and never appear as a
  card, marker or count; an observer that is not scored is listed but has no
  marker. Both fail with the rule turned off.
- Docs: `OBSERVER_RETENTION_SECONDS` default in ENVIRONMENT.md corrected to
  14400 (was given as 0); `.env.bayarea.example` headline now matches
  production ("Check your mesh reach across the Bay Area and beyond...").
- The 5-second refresh no longer raises an unhandled error when it fails (a
  server restart or a dropped connection). It used to report "Failed to fetch"
  as an uncaught promise rejection on every tick; now the page keeps the last
  snapshot and the next tick retries. The same goes for the check refresh that
  follows a live (WebSocket) update.
- Heard markers draw on top. A not-heard (red) marker sat over a heard (green)
  one wherever they overlapped further south, since Leaflet stacks markers by
  screen position. Heard markers now always draw above not-heard ones, and a
  marker that turns heard moves up with it. Not-heard markers are 15px (were
  16px, slash 10px, was 11px): the red ring on a dark fill read larger than the
  filled green marker. Both stay in a 24px tap target.
- Smaller buttons with icons. New Code, Copy, Share and Run Your Own Check are
  38px tall with 14px text (were 46px, 16px); Light Mode, Install App and Bay
  Area MeshCore are 34px with 13px text; the filter chips are unchanged. Each
  keeps a 44px tap target. Icons: circular arrow (New Code), two sheets (Copy,
  a check while "Copied"), box with up arrow (Share, a check while "Shared"),
  sun or moon (theme), download arrow (Install App), outward arrow after Bay
  Area MeshCore (opens a new tab). Less padding around the active code.
- Install App shows in the phone footer whenever the browser offers an
  install (Chrome and Edge, never iPhone Safari); it stays out of the header.
- Shorter utility labels so the phone footer is one row down to 360px:
  "Light" / "Dark" (accessible name "Switch to light/dark mode") and
  "Install" ("Install app"). The community link reads "Bay Area Mesh": set
  `EXTERNAL_LINK_LABEL=Bay Area Mesh` in `.env` (production's is yours to edit).
- Install is hidden below 360px wide, so the phone footer stays on one row.
- A code made while no observer was live (just after a restart, a broker
  outage or a sleeping host) is no longer scored for its whole life against
  the 7-day top-10 stand-in, which put nearly any send at 100% (MHC-A0EEDE read
  58 of 58). The live list is taken once packets have been flowing for 2
  minutes after the gap (`OBSERVER_LIVE_LIST_SETTLE_SECONDS`, default 120; on
  the SacMesh feed about 95% of observers are back by then). Until then the
  result says "Heard by N observers" with no percentage, ring or Regions
  Reached, and a note explains why.
- The installed app is named "Bay Area Mesh Health Check" (manifest and the
  iPhone home-screen title). The browser bar colour starts at #07111d, matching
  the manifest, instead of switching from #0b1220 at load. The offline cache
  (now v15) no longer stores `/` (a redirect to /app) or the unused Turnstile
  landing files. The manifest lists separate normal and maskable icons, with a
  real 192px `logo-192.png`.
- One heading per section: the small "Recent Sessions" and "Control Center"
  labels are gone, leaving "Previous checks" and "System Telemetry" (the share
  page's "Shared Control Center" label too). "Message Details" is a heading the
  same size as "Previous checks".
- Back to top. While Show Additional Information is open and the page is
  scrolled at least one screen down, a round arrow button sits 16px from the
  bottom right corner (clear of the iPhone home bar). It scrolls to the top
  (instantly with reduced motion) and moves focus to the page title.
- Phones (720px and below): the map starts higher, 1,393px down instead of
  2,016px at 390px. The four Current Health cards that stay (Status, Observers
  Reached, Regions Reached, Sender) sit two to a row; Repeaters Found, Longest
  Packet, Message Packet and Matched Message move to a new "Message Details"
  section in Show Additional Information, just above Previous checks
  (both pages). On the app
  page the header sentence is dropped (the three steps say the same) and
  Light Mode, Install App and the Bay Area MeshCore link move to the footer;
  the share page keeps its header so "Run Your Own Check" stays at the top.
  Elements are moved, not copied, and go back when the screen widens.
  Desktop is unchanged.
- Full screen map. A button at the map's top right (diagonal arrows out;
  arrows in to exit, named "Full screen map" / "Exit full screen") uses the
  browser's Fullscreen API on the map. iPhone Safari has none, so there the map
  fills the browser window instead, closed by the button, Escape or the back
  gesture; the URL never changes. Use map center's icon is now a map pin, so the
  old corner brackets no longer look like full screen.
- Coverage map, less above it. The All / Heard / Not heard filter moved from
  the reports panel to under the region chips and now also filters the map's
  observer markers (outlines unchanged); the frame is fitted to every mapped
  observer, so toggling never moves it. At phone widths (720px and below) the
  region chips fold into one summary chip (current pick, count, status, caret)
  that opens the full tree; picking All, an "All <place>" chip or a place with
  no subregions folds it again, a place with subregions keeps it open. "Not
  heard" reads "Not" at that width so the three buttons fit one line (its
  name stays "Not heard"). Use my location and Use map center are icon buttons
  on the map under the zoom buttons; the sentence saying what was picked stays
  under the chips. The panel heading is one small "Coverage Map" line instead
  of label plus "Where the observers are". At 390px the map starts about 195px
  higher. Desktop keeps the full chip tree.
- The uplink code list is the boundary. An observer with no position inside
  the covered area is now in area only if its code is listed in `codes` or
  `extraReach`; any other code is out of area and excluded everywhere: list,
  map, counts, receipts and scores. Until now an unlisted code was kept, with
  no region, so 40 Southern California observers (927.875 MHz, never able to
  hear a Bay Area test) sat in the list, and on GoMesh an active one would have
  been scored as a miss. Coordinates inside the boundary still win; a record
  with no code (a repeater known from adverts) is not judged by code; a listed
  code whose place does not resolve keeps its observers. `observerStats`
  gains `unknownUplinkCodes` (`{ CODE: count }`), and unknown codes are still
  logged once. `outOfArea` becomes an override that also excludes observers
  located inside. Receipts from out-of-area observers are now dropped too,
  which closes a gap where one could have counted as heard.

- Extra reach. `regions/us-ca-uplink-codes.json` gains an `extraReach`
  block for metros a test can reach by radio but too rarely to expect, and
  lists Las Vegas (`LAS`, `VGT`) and Reno (`RNO`). Their observers are listed and their
  receipts shown, marked extra reach, with a note beside the score, but they
  are never in the scoring set. Until now they were unclassified, so all
  thirteen (seven Las Vegas, six Reno) were expected observers on every Bay
  Area test. Coordinates inside
  the covered area still win, and an explicit allowlist is scored verbatim.
  Reno has since become a region (below); Las Vegas stays extra reach.
  On screen the label reads "Heard outside area" (detail line "outside area",
  score note "Also heard by N observers in ..., outside the scored area"); the
  code, settings and API keep the name extra reach (`extraReach`,
  `extraReachLabel`).

- Reno is a region. A second scope tree, `regions/us-nv-meshcore-scopes.json`
  (ours: Nevada as proposed in MeshCore-Regions-North-America PR #1, root
  `us` > `imw`, place `nv` with its 17 counties, codes unchanged), is loaded
  after the California tree: `MESHCORE_REGION_SCOPES_FILE` now takes a
  comma-separated list. The shape library gains Nevada
  (`regions/shapes/us-32.geojson`, same Census file). Coverage adds Washoe,
  Carson City, Storey, Douglas and Lyon under `nv`, which reads "Reno area".
  `RNO` moves from `extraReach` to `codes` at `nv`. Clark (Las Vegas) is in
  the tree but not covered, so `LAS` and `VGT` stay extra reach. A place with
  a kind other than `state` no longer names a state by its name, so Nevada
  County CA stays in California. Nineteen more scope names are recognised
  (`us` is shared). The coarse outline thinning now re-thins any run whose
  edges cross (Lyon County's narrow arm near Fernley), at half the tolerance,
  until nothing crosses; California's outlines are unchanged.
- Frequency rule. `regions/us-ca-uplink-codes.json` gains a `radio` block:
  `reachableMHz` lists 910.525 (Bay Area) and 909.875 (Sacramento, by its
  radio bridge), `toleranceMHz` 0.01. An observer whose status reports any
  other frequency is outside radio reach and excluded everywhere, as an
  out-of-area observer is: list, map, counts, receipts and scores. Reno's
  911.0 observers are excluded; its 910.525 observers are scored. An observer
  that reports no radio stays in. The frequency comes from the status
  payload's `radio` (top level on GoMesh, under `status` on the Sacramento
  feed; MHz or Hz), is kept in `observer.json` as `radioMhz`, and an empty
  radio keeps the last value. `observerStats` gains `offFrequencyCount` and
  `reachableMHz`; `outOfAreaCount` now counts the boundary alone. Omit the
  block to turn the rule off.
- `CIC` (Chico) added to `codes` at `butte`, anticipated.

## v1.3.1+upstream.1.3.8

- Bridge leg fix. `BRIDGE_NODE_PREFIXES` now names the far-side node that
  re-sends a bridged copy (`BD6E`, 💧Bridge-sacmesh.org, for the Sacramento
  bridge), and the bridge leg is the one arriving at it, from whichever
  repeater the near side heard last (6236, 90FA and 6538 were all seen). In
  1.3.0 the leg leaving the configured hop was taken as the bridge, so
  setting `BD6E` would have dropped a real far-side radio hop and counted the
  bridge. If the bridge node is the first hop, the bridge leg is not known
  and no distance is estimated. Production ran 1.3.0 with the setting empty,
  so no stored receipt carries a bridge leg from the old rule.
- `.env.bayarea.example` sets `BRIDGE_NODE_PREFIXES=BD6E`. ENVIRONMENT.md's
  example was `6236`, which is not the bridge; it now says `BD6E`.

## v1.3.0+upstream.1.3.8

- Send grouping. A bridged copy of a test message (sender `↔ name`, same
  text and sender timestamp, new packet hash) no longer counts as another use
  of the code. Since #healthcheck was bridged to Sacramento on 2026-11-23,
  every send arrived twice, and the copy plus a late original could use up a
  brand-new code partway through a check (MHC-2FA19A). A send is now the
  sender's timestamp, sender (bridge markers stripped) and text. A matching
  timestamp groups copies at any time gap; without one, the existing
  sender-and-text window (`SESSION_HASH_ALIAS_WINDOW_SECONDS`) still
  applies. Its default rises from 90 s to 180 s.
- Earlier sends' packet hashes stay linked to their session. Late copies of
  an earlier send are ignored instead of clearing receipts and counting as
  another use. A copy of a used-up code's last send still adds receipts.
- The sender is shown without bridge markers.
- New setting `BRIDGE_SENDER_MARKERS` (default `↔`).
- Results files gain a `sends` list per session. Files written by 1.2.1 load
  unchanged, and `messageHashes` is still written, now with every linked
  hash.
- Bridged receipts. A receipt from a bridged copy (sender carries a bridge
  marker) counts as heard and its card says "Heard via bridge". With the new
  `BRIDGE_NODE_PREFIXES` set, the leg from the bridge node to the next hop is
  left out of the receipt's distance (named on the card as "Bridge leg ... not
  counted"), there is no crow-flies line across it, and the map draws it in
  long dashes. Without it, a bridged receipt's distance is not estimated.
  Longest Packet uses radio-only receipts. If an observer hears both the
  original and the bridged copy, the original's path and reading are kept.
- Duplicate deliveries. An exact repeat (the same raw packet bytes) from the
  same observer changes nothing, so a packet reported twice, by a relay or by
  two brokers, is not counted twice. The same packet over another route or
  under another scope still adds to "Heard N times", but the first path and the first real
  RSSI/SNR/duration are kept (before, the last copy's path and the last
  finite reading replaced them, despite the comment saying the first was
  kept). Receipts store the deliveries they have counted.
- The matched message link is updated in place when the five-second poll
  re-renders it unchanged, instead of being rebuilt. Keyboard focus on it no
  longer resets, a click can no longer land on a replaced link, and the
  links smoke test is no longer flaky.
- Service worker cache `v14-bayarea`.

## v1.2.1+upstream.1.3.8

- Previous checks: each row's code links to that check's share page, opening
  in a new tab like the other links, so a running check stays put. The list
  is still this tab's own sessionStorage, filled only when this browser mints
  a code, so every row is a check the person at this browser ran. Opening
  someone else's share link does not add it. There is no lookup by code.
- The Matched Message links to the same packet page as the Message Packet
  hash, in a new tab. Placeholder text ("Waiting for...") stays plain.
- The packet hash, matched message and previous-check codes are styled like
  the "Testing within a region?" toggle: muted text, always underlined. The
  packet hash used to show no sign it was a link until hovered.
- The Matched Message card is now a plain metric card, so its value is bold
  like every other card's. It was the one card with a muted, smaller value.
  A long message still scrolls inside the card.
- Service worker cache `mesh-health-check-pwa-v13-bayarea`, so installed
  copies fetch the new pages. No `.env` or setup change.

## v1.2.0+upstream.1.3.8

- regions from the scope tree (docs/design-scalable-regions.md, phases 1 and
  2). With `REGION_SHAPES_DIR` and `REGION_OVERRIDES_FILE` set, places, names
  and nesting come from `MESHCORE_REGION_SCOPES_FILE`, outlines from a county
  shape library (`regions/shapes/`, US Census 1:500k 2024, built by
  `scripts/build-shapes.js`), and reach from the overrides file's `coverage`
  list. `REGIONS_FILE` is ignored in this mode and still works without it.
- coverage is unchanged: the shipped overrides reproduce the 1.1.0 boundary's
  33 counties exactly. Widening it is a separate decision.
- any-depth chips: a top row of places, then a row per level of the selected
  path, each led by "All <place>" and indented by depth. A chip above the
  selection on its path is marked within. Buttons carry `data-place` (the
  place code) and `aria-pressed`.
- the map draws one level in bold: the top-level places under All, and under
  a selected place its children, with counties that have no observers yet in
  gray. Selecting a county frames its own outline rather than its observers.
- faint next-level lines: inside every bold outline, its children are drawn
  as thin neutral lines (1px centred, 45% opacity on their own pane, no
  status colour), so a region shows how it divides without being selected.
- shared borders are drawn once. Outlines are 2px centred strokes; neighbours
  share exact vertices, so a border both sides agree on is a single 2px line,
  not the two 2px inner strokes side by side of 1.1.0. Where neighbours'
  statuses differ, a masked overlay splits that stretch 1px per side (green
  beside red), still 2px in all. Leaflet's own per-path thinning is off
  (smoothFactor 0), since it would give neighbours different pixels.
- overrides `names`, `order` and `expand`. `names` gives a place a display
  name (the Bay Area now reads "Bay Area"; shapes still match the tree's own
  names). `order` lists codes that sort first among their siblings; the rest
  follow by name. `expand` lists top-level places the map shows subdivided
  under All: the Bay Area opens as East Bay, North Bay, Peninsula, San
  Francisco and South Bay, as 1.1.0 did. Unknown codes in any of them are
  reported, not fatal.
- outlines load by level (`/api/region-boundaries?parent=A,B`, one request for
  every level a view needs) at two detail levels. The map loads them coarse
  (`&detail=coarse`, ~400 m): 86 KB uncompressed (19 KB gzipped) for every
  bold and faint line at startup, against 370 KB (98 KB) at full detail and
  211 KB in 1.1.0. From zoom 9 it fetches full detail (~50 m) for just the
  outlines in view (`?code=A,B`): selecting Sonoma fetches Sonoma, Marin, Napa
  and Solano, 38 KB. The location buttons fetch every level once, coarse
  (`/api/region-locator?detail=coarse`, 99 KB, 22 KB gzipped; full detail
  would be 432 KB, and 1.1.0's was 261 KB). Within 0.006 degrees (~650 m) of a
  coarse edge, where coarse outlines could put the point on the wrong side,
  the places on that edge are fetched at full detail by code before the point
  is tested; elsewhere nothing more is fetched.
- outlines are thinned together rather than one at a time
  (lib/outline-simplify.js): a border two outlines share, neighbours or a
  parent and its child, is the same line in both at either level, so the faint
  lines meet the bold ones exactly. test/region-outline.test.js checks every
  parent's outline is made of its children's edges.
- the payload's `regionHierarchy` is replaced by `regionTree`; observers carry
  `place` and `placePath`; `scopeScores` is keyed by place code;
  `regionCoverage` lists `places`. Regions Reached for All counts top-level
  places. Sessions store `activeObserverPlaces`.
- uplink codes file version 2: `place` is a place code. Version 1 `group`
  names are still read.
- the location opt-in picks the deepest place; a point in a county with no
  observers reads "No observers in X yet, so showing Y".
- `exclude` in the overrides now also removes an excluded place's counties
  from every other place.
- `seed-observers.py` decides the boundary with the server's resolver
  (`scripts/region-candidates.js`) in tree mode, so the two cannot disagree.
  The reseed fingerprint in tree mode covers the scope tree, shape manifest,
  overrides and uplink codes; changing modes fires one boot pass when
  reseeding is enabled.
- service worker cache `mesh-health-check-pwa-v12-bayarea`.

## v1.1.0+upstream.1.3.8

- regional scoring: the region chips now pick which scope the score is for.
  All, a parent region, a region or a subregion; the code and its receipts never
  change, and All is always the full score. Each scope's denominator is the
  observers placed in it when the code was created, plus any that reported, so
  a node that moves mid-test cannot change scopes. The session payload gains
  `scopeScores`, keyed `parent:`, `group:` and `region:`, each with the same
  fields as the top-level score. Sessions store `activeObserverRegions`;
  sessions from before this fall back to current placements.
- the score card says what it is scored for ("Scored for North Bay"). Regions
  Reached counts one level down: groups for All and a parent, subregions for a
  group, and is hidden for a single subregion.
- small samples: below `OBSERVER_MIN_SCORING_SET` (3) the count and percentage
  are shown with "Small sample: N observers" in place of the grade word, and
  the ring fills in the neutral colour. A scope with nobody active reads "No
  active observers". This applies to All too, which used to read "Not rated"
  with no percentage.
- links and the address bar never carry a region, for the sharer or the
  recipient: a shared link always opens on All, choosing a region changes only
  that view, and nothing a recipient does affects the shared session.
- location opt-in: "Use my location" and "Use map center" under the region
  chips, on the dashboard and on shared results. Either picks the subregion the
  point falls in and selects its chip as a click would (the URL never changes);
  nothing asks for location until the button is pressed. The point is tested
  in the browser against the new `GET /api/region-locator` (subregion outlines
  for the groups on the map, simplified to ~50 m: ~310 KB, ~75 KB gzipped) and
  is never sent to the server or stored. A subregion below the minimum offers
  "Widen to <region> (N observers)"; a point in no subregion falls back to the
  group outline, then to "outside the regions on the map" with the selection
  unchanged. A fix worse than 1 km is called approximate. On the dashboard, a
  subregion with a regional channel suggests it ("Testing Sonoma? Send to
  #sonoma-healthcheck."). `Permissions-Policy` is now `geolocation=(self)`.
- `regions/us-ca-meshcore-scopes.json` is now matkam/meshcore-settings
  `data/regions.json` at `7ec46658` byte for byte, replacing the flattened
  `{"regions": [...]}` copy of its 73 codes, which had dropped each place's name
  and county outline. `MESHCORE_REGION_SCOPES_FILE` must now be a format-2 tree;
  the flat list is no longer read. The setting and the shipped path are
  unchanged. Strictly a setup break, released as a minor version by decision
  (2026-10-30): no one else runs this fork, and the shipped file is replaced in
  the same release.
  The duplicate test fixture is removed; `check:scopes` checks the shipped file
  byte for byte (SHA-256 pinned with the commit) and shares `flattenTree` with
  the loader.
- each subregion's scope comes from that tree's own outlines
  (`scopeForSubregion`): the deepest place whose outline lists the county, else a
  place with the subregion's name. All 32 resolve (Sonoma `sonoma`, Santa Clara
  `southbay`, Alpine `eastsierra`, San Luis Obispo `slo` rather than the city
  `slocity`, Yuba-Sutter by name). No mapping table.
- `regionCoverageFor()` is replaced by `scopeRegionCoverage()`; All's Regions
  Reached is unchanged except that it now uses the creation-time placements.
- the observer list shows one line, "Not scored: these observers were not
  active when this test started, so they do not count toward its score.", just
  above the first not-scored card. The tooltip said the same but never shows on
  a phone. Region-button counts are unchanged (live directory).
- service worker cache `mesh-health-check-pwa-v11-bayarea`.

## v1.0.0+upstream.1.3.8

- versioning: the fork's own SemVer from here, `MAJOR.MINOR.PATCH+upstream.X.Y.Z`.
  `lib/version.js` gains `upstreamBase()`; `npm run docker:tag` prints
  `1.0.0-upstream.1.3.8` and docker-compose defaults to it. The version link's
  tooltip reads "Based on yellowcooln/meshcore-health-check v1.3.8 (MIT)".
- public repository: changes are made on GitLab and mirrored to
  github.com/tmcgee/bayarea-mesh-health-check. The footer's Version and Source
  link the GitHub mirror; README and HOWTO clone from it.
- removed upstream's `.github/FUNDING.yml` (its Sponsor button would appear on
  the mirror) and `.github/dependabot.yml` (it targets a `dev` branch this fork
  does not have). The workflows stay; Actions is off on the mirror and the Docker
  publish job only runs in upstream's repository.

- licensing and attribution. Upstream added an MIT license on 2026-10-29
  (commit `e9017b4`, in reply to issue #77). New `LICENSE` is upstream's MIT text
  with its copyright line, "yellowcooln and contributors", plus one for the Bay
  Area changes. New `NOTICE.md` credits upstream and Boston, and lists bundled
  data and dependencies: matkam/meshcore-settings (MIT, notice included) for
  the scope names and test fixture, Census TIGERweb county boundaries (public
  domain), and the npm packages' licenses. `package.json` and the lockfile gain
  `"license": "MIT"`; `package.json` gains `repository`.
- README rewritten as the Bay Area fork: what it is based on, where it branched,
  the Boston origin and Nick D credit, what changed, and a License section.
  README and HOWTO clone this repository and say the published Docker images are
  upstream's, not this fork's.
- footer: Version links to this fork's CHANGES.md (it linked upstream's, which
  has no `+bayarea` versions) and Source names this repository. Upstream is
  credited in the Version tooltip and in README, NOTICE and LICENSE.
- service worker cache `mesh-health-check-pwa-v10-bayarea`.

## v1.3.8+bayarea.22

- read-only scope drift check, `npm run check:scopes`
  (`scripts/check-scopes.js`). Fetches matkam/meshcore-settings
  `data/regions.json` at the pinned commit (`7ec46658`) and at `main` (or
  `--ref`), and reports whether the shipped 73-name list still matches the pin,
  codes added, removed or probably renamed (same outline counties), and kept
  codes whose parent, name, kind or outline changed. Exit 0 no drift, 1 drift,
  2 failed. Never run by the server or the test suites; writes nothing. New
  offline `test/check-scopes.test.js` with a byte copy of the pinned file as a
  fixture. `npm run check` also syntax-checks the script.

## v1.3.8+bayarea.21

- parent regions: Bay Area (San Francisco, Peninsula, South Bay, East Bay,
  North Bay), Sierra Nevada (Gold Country, Eastern Sierra) and San Joaquin Valley
  (San Joaquin North and South, still two regions; the scope tree calls it
  `centralvalley`). Each shows as a labelled
  cluster in the region row; the label selects all of its regions on the list
  and map. New feature property `parentRegion`, named by
  `REGION_PARENT_PROPERTY`; `regionHierarchy` entries gain `parent` where set.
  Scoring still counts regions.
- service worker cache `mesh-health-check-pwa-v9-bayarea`.
- Yuba and Sutter are one subregion, `Yuba-Sutter`, matching `yubasutter` in
  matkam/meshcore-settings. `regions/us-ca-bay-area.geojson` goes from 33 to
  32 features (still 33 counties): the two are dissolved along their shared
  vertices into one 827-vertex ring, `fips` 06101 with `counties` and `fipsAll`
  listing both. Region outlines are unchanged. The region fingerprint changes,
  so the boot pass re-seeds observer regions after start.

## v1.3.8+bayarea.20

- step 1's regional note is now one collapsed line, "Testing within a region?". The
  instructions ("Send the code to #region-healthcheck instead, for example
  #slo-healthcheck, scoped to that region.") and the region list sit inside it.
- service worker cache `mesh-health-check-pwa-v8-bayarea`.

## v1.3.8+bayarea.19

- regional test channels. `#healthcheck` stays the promoted channel; a code sent
  to `#<region>-healthcheck` (e.g. `#slo-healthcheck`), where `<region>` is any
  of the 73 scope names, is now heard too. The server cannot read a channel it
  has no name for (a packet carries only a 1-byte hash of the key), so every
  valid name is built at start-up from `MESHCORE_REGION_SCOPES_FILE`; 73 names
  over 66 hash bytes, the 2-byte MAC settles the seven shared bytes. Other
  channels, and names off the list, are still dropped unread. New
  `REGIONAL_TEST_CHANNELS` (default on; off without scope names).
- intended versus heard scope. A session on a regional channel carries
  `intendedScope` (`#slo`) and `scopeCheck` {verdict `as-intended`, `mixed`,
  `not-as-intended`, `unrecorded` or `waiting`; per-copy counts; other names
  heard}. Shown as an `Intended scope:` line under `MeshCore scope:` on the
  dashboard and share page; null and hidden on `#healthcheck`. Display only.
- step 1 adds "Testing a region? Send to #region-healthcheck instead, for
  example #slo-healthcheck" with a collapsible list of region names, from the
  snapshot's `testChannel.regional`.
- service worker cache `mesh-health-check-pwa-v7-bayarea`.

## v1.3.8+bayarea.18

- repeater scope evidence, passive, display only. Two sources from the packets
  in-area observers already publish: the default scope a node's own flood
  adverts carry (`region default`), and the hops in the path of a scoped flood
  packet, which each repeated that scope. Firmware before v1.10 repeats scoped
  packets without checking, so a forwarding hop is evidence, not proof. Hops
  are hash prefixes; candidates are repeaters whose adverts were heard here.
  Kept 7 days in `data/meshcore-scope-evidence.json` (new
  `MESHCORE_SCOPE_EVIDENCE_FILE`), written at most every 30 s. New public
  read-only route `GET /api/meshcore-scope-evidence` (`?all=1` also lists
  advertisers heard without a scope); the snapshot carries
  `scopeEvidence {retentionDays, advertisers, scopedAdvertisers, forwarderHops}`
  and the Observer Reports panel a `Repeater scopes:` line with a link to the
  route. Out-of-area observers contribute nothing. Never changes scoring.
- `mqtt` 5.15.2 to 5.16.1 (`package.json` `^5.16.1`). 5.16.0 fixes six
  broker-side advisories (four High, all reached through MQTT 5; this app
  connects with the library default, MQTT 3.1.1) and drops `number-allocator`
  and `js-sdsl`. Its behaviour changes do not touch this app: it never reads
  negotiated values back off `options`. 5.16.1 reconnects instead of ending a
  client whose stream is already destroyed.
- service worker cache `mesh-health-check-pwa-v6-bayarea`.

## v1.3.8+bayarea.17

- MeshCore routing scope recognition, ported from upstream `7b0fb8b9`,
  `61445069`, `70350c0d` and `ca02b86d`. Each matched receipt records its
  scope: a configured name, `Ambiguous: a or b`, `Scoped, name not listed`,
  `Unscoped`, or `Scoped (name matching off)`. The Observer Reports panel shows
  a `MeshCore scope:` summary with the observer count per label, and each
  receipt card a `Scope:` line. Scopes are kept in retained share results.
  New `MESHCORE_REGION_SCOPES_FILE` reads JSON, not upstream's YAML, so no new
  dependency. `regions/us-ca-meshcore-scopes.json` ships the 73 names of the
  California tree in matkam/meshcore-settings (`us`, `west`, `california`, then
  regions, areas and counties such as `bayarea`, `northbay`, `sonoma`).
  Upstream's change to expire a session on `seenAt >= expiresAt` was not taken.
- region groups renamed to the same tree; boundary and geometry unchanged.
  `Sacramento Valley` is now `Sacramento Foothills` without Butte, which is
  `North California`; `Sierra Foothills` is now `Gold Country` without Alpine,
  which is `Eastern Sierra`. `San Joaquin North` and `San Joaquin South` stay
  separate. The re-seed fingerprint changes, so the first boot re-seeds.
- `express` 5.2.1 to 5.3.0 (`package.json` `^5.3.0`), bringing
  `content-disposition` 2.0.1. `npm audit` reports 0 vulnerabilities.
- new GitLab CI `audit` job: fails on a moderate or worse advisory in
  production dependencies; dev-dependency advisories are printed only.
- service worker cache `mesh-health-check-pwa-v5-bayarea`.

## v1.3.8+bayarea.16

- new public, read-only `GET /api/reseed-status`, so a deploy's boot re-seed can
  be confirmed without `ADMIN_TOKEN`. It reports `enabled`, `hour`, `running`,
  `bootPassPending`, the boot-time region fingerprint, the last seeded
  fingerprint, `upToDate`, and the last pass: counts plus observer names
  (`newlyLocated`, `stillUnlocatedNames`, hash-width `changed` and `examples`,
  each capped at 200). File paths, `dayKey`, and a failure's `error` and
  `stderr` stay on the admin route. It cannot start a pass.
- `seed-observers.py` writes `stillUnlocatedNames` into its summary. Uplinks
  CoreScope places outside the boundary are counted in `stillUnlocatedOutside`
  and never named.
- dependency security update, lock file only (`package.json` unchanged):
  `body-parser` 2.3.0 to 2.4.0 (high: denial of service via trailing bytes after
  a compressed request body), `proxy-addr` 2.0.7 to 2.0.8 (critical: IP spoofing
  through an IPv4-mapped IPv6 trust subnet), `qs` 6.15.2 to 6.17.0 and
  `ip-address` 10.4.0 to 10.7.5 (moderate), with `content-type` 2.1.0 and
  `iconv-lite` 0.7.3. `npm audit` reports 0 vulnerabilities.
- from upstream `6126ea28`, adapted: once a message has landed, a code whose
  receipts carry no RSSI/SNR shows `Signal data unavailable.` instead of
  `Awaiting telemetry.`. The fork keys this on its own `healthMeasured`.
- from upstream `dc3fe057`: CARTO map tiles are requested with
  `referrerPolicy: 'strict-origin'`, so a website-restricted CARTO key receives
  the site origin and never the page path or query. The page-wide
  `Referrer-Policy: no-referrer` is unchanged and OpenStreetMap tiles still send
  no referrer.
- from upstream `9efe04a0`: the service worker no longer lets a failed,
  redirected or HTML response replace a good cached script or stylesheet, serves
  the cached copy on a 500/502/503/504, falls back to the dashboard shell only
  for page navigations (an offline script request now fails rather than receiving
  HTML), and treats cache storage errors as best effort. Cache name moves to
  `mesh-health-check-pwa-v4-bayarea`, so installed apps fetch the new worker.
- tests: `test/sw.test.js` (24 cases, adapted from upstream; 18 fail against the
  previous worker), five reseed-status cases, a signal-label smoke test, and
  referrer assertions on both basemap smoke tests.

## v1.3.8+bayarea.15

- Placer moves from Sierra Foothills to Sacramento Valley. All 22 of its active
  CoreScope repeaters sit west of longitude -121.0 (Roseville, Rocklin, Lincoln,
  Granite Bay), which is the Sacramento metro rather than the foothills. El
  Dorado stays in Sierra Foothills.
- Butte, Sutter and Yuba are added to `regions/us-ca-bay-area.geojson` in
  Sacramento Valley, taking the file from 30 to 33 counties. An observer outside
  the boundary is excluded without notice, and CoreScope now hears 14 repeaters
  in Butte (Chico) and 1 in Yuba. Sutter has none but is the only link between
  Yolo and Butte.
- geometry is TIGERweb `State_County` layer 1, GEOIDs 06007, 06101 and 06115.
  Every border with an existing county, or with one added earlier in this pass
  (order Sutter, Yuba, Butte), uses that neighbour's own vertices, so all seven
  new borders cancel in the dissolve: Sutter with Placer 19 segments, Sacramento
  6, Yolo 189; Yuba with Placer 52, Sutter 177; Butte with Sutter 8, Yuba 201.
  Every other edge is reduced with RDP at 0.0003 degrees, with junction vertices
  pinned. Sutter 586, Yuba 596, Butte 658 vertices, all wound clockwise, zero
  overlap with any county. The other 30 features are byte-identical apart from
  Placer's `group`. The file goes from 21,196 to 23,036 vertices.
- served outlines: Sacramento Valley goes from 1,142 vertices to 2,460 in one
  valid ring, and Sierra Foothills from 1,274 to 1,203 in one valid ring. The
  other regions are unchanged.
- no observer in the production directory changes region. Of CoreScope's
  located nodes, 27 move from Sierra Foothills to Sacramento Valley (Placer),
  and 15 that were outside every county now resolve (14 Butte, 1 Yuba).
- uplink code `AUN` (Auburn, Placer's county seat) moves from Sierra Foothills
  to Sacramento Valley in `regions/us-ca-uplink-codes.json`, so an Auburn
  observer lands in the same group whether or not it publishes a position. It
  stays `anticipated`.
- a changed `REGIONS_FILE` changes the region fingerprint, so the first boot on
  this release arms one observer re-seed pass 60 s after start.
- the comment above `dissolveRings` gives the new cancelling count, 17,524 of
  22,996 segments.
- checks: `npm run check` clean, `npm test` 80/80, `npm run test:smoke` 37/37.

## v1.3.8+bayarea.14

- the dashboard kept a laptop's GPU busy while idle. Three decorative CSS
  animations ran forever (`drift` on `.screen-glow` and `.splash-scene__mesh`,
  `pulse` on `.brand-orb::after`) under 12 panels with
  `backdrop-filter: blur(26px) saturate(140%)`, so every animation frame made
  the compositor re-blur each panel. Measured over 30 s idle in Chromium at
  1512x982, DPR 2, with the production observer directory (35 markers), mean
  of 3 rounds: total browser CPU 101.9% of one core before (GPU process 98.3%,
  11 frames/s reached), 4.7% after (GPU process 1.1%, 60 frames/s).
- the three decorative animations are gone; each element keeps its resting
  position. The status-pill dot `pulse` and the heard-marker `pulseRing` run 3
  times instead of `infinite`. Animations alone took the load to 12.4%.
- `backdrop-filter` is removed from `.command-dock`, `.toolbar`, `.hero-panel`,
  `.glance-card`, `.panel`, `.detail-drawer` and `.splash-scene__badge`, taking
  the load from 12.4% to 4.6%. The panels were already 86% to 88% opaque
  (`--panel`), so the blur behind them barely showed: before/after screenshots
  differ on 0.17% of pixels in dark mode and 0.14% in light, nearly all of it the
  random session code.
- each poll and socket snapshot called `setLatLng`, `setIcon` and `bindPopup` on
  every map marker, rebuilding each icon's DOM and restarting its animation every
  5 s. A marker is now touched only when its position, heard state or popup HTML
  changes.
- the receipts list was emptied and rebuilt on every render, even while
  collapsed inside Additional Information. It is now built off-DOM and swapped in
  with `replaceChildren` only when its markup differs (`commitReceiptList`).
  Clicks are delegated from `document`, so no listeners are lost. With the two
  marker and receipt changes, idle DOM mutations fall from 126.4/s to 26.0/s; the
  CPU difference while idle is within noise.
- `render()` returns early while `document.visibilityState` is `hidden`, keeping
  the snapshot current; the existing `visibilitychange` handler renders on
  return. The 1 s code-life clock is unchanged.
- not changed: `sw.js` and its cache name. `.css` and `.js` are served
  network-first, so open tabs pick up the new styles on the next load. No server,
  data or API change.
- tests: `outlineFraming()` in the dashboard smoke suite now treats a zero-size
  outline as not inside the map. Without the blur the map's pan momentum runs at
  full frame rate and carries the Europe outline wholly off-screen, where Leaflet
  clips it to an empty path whose zero-size box passed the "inside" check, so
  "a region chip zooms to the region outline, a county chip to its observers"
  failed on its last assertion though the map had not snapped back. The previous
  build passed only because the starved compositor cut the pan short; the
  corrected test passes on both builds.
- checks: `npm run check` clean, `npm test` 80/80, `npm run test:smoke` 37/37.
- nothing in this release touches the boundary file, so the region fingerprint
  is unchanged and the first boot arms no observer re-seed.

## v1.3.8+bayarea.13

- region outlines are 2px, down from 3px: `.region-shape` goes from `stroke-width`
  6 to 4, of which the half inside the boundary shows. Two neighbouring outlines
  now make a 4px band along a shared border, not 6px. An outline with no
  neighbour (a coast, the edge of the area) shows about 2.5px, because of the
  mask below.
- a dark hairline of map showed between two neighbouring outlines, often but not
  always, at either width. It is not the data: the served outlines have no gap
  and no overlap between regions, and 96% to 99.9% of each shared land border
  matches its neighbour to within 1 m (median deviation 0.00 m). It is two things at
  draw time. Leaflet simplifies each polygon on its own, at a 1px tolerance, so
  the two copies of a shared border are not quite the same line: at zoom 7 that
  leaves 203 px2 of gap and 185 px2 of overlap along 1,647 px of shared border,
  against 0.0 and 0.0 at tolerance 0. And each outline was clipped to its own
  polygon, and the two clip edges on one line are antialiased separately, so each
  covers part of a boundary pixel and neither all of it: along a diagonal border
  the weakest pixel was 0.786 of full stroke colour, with the geometry exact.
- each outline is now masked, not clipped: the mask is the polygon plus its own
  outline stroked 1px wide (`REGION_MASK_GROW_PX`), so it reaches 0.5px past the
  boundary. Neighbours overlap by a pixel and no pixel is left bare. The mask is
  a `<mask class="region-mask">` with id `region-mask-N`, kept in step with the
  outline's `d` by the same observer the clip used; `clipToInnerStroke` is now
  `maskToInnerStroke`. Before this, in a browser against the live map, the seam
  was gone in the blocks sampled with the mask in place of the clip; this build
  is covered by the tests below.
- not changed: Leaflet's simplification tolerance stays at 1px. Tolerance 0 cost
  nothing measurable (4.6 ms against 4.5 ms to re-project every outline at zoom
  7) but makes the outline paths about 13 times longer (85,111 characters against
  6,294) and, with the mask, is not needed. `shape-rendering: crispEdges` was
  tried and did not help. No server, data or API change.
- tests: new smoke test, at 1440 and 390px, for two same-status triangles
  sharing a diagonal border, sampling the pixels along it: weakest coverage 0.786
  on the previous code, 1.0 now, and 0.787 again with `REGION_MASK_GROW_PX` set
  to 0. The axis-aligned squares in the existing outline test fall on the pixel
  grid and could not show this. That test now checks each outline's `mask` (and
  that it has no `clip-path`), that masks are released with their outlines (3
  masks for 3 outlines, 1 after selecting one region), and probes 1px inside an
  outline, the middle of the 2px stroke, where it probed 1.5px, the middle of the
  3px one.
- checks: `npm run check` clean, `npm test` 80/80, `npm run test:smoke` 37/37.
- nothing in this release touches the boundary file, so the region fingerprint
  is unchanged and the first boot arms no observer re-seed.

## v1.3.8+bayarea.12

- Sierra Foothills drew as three shapes on the coverage map, and San Joaquin
  South carried stray lines through its interior. The server builds one outline
  per region by deleting every county border that two counties of the same region
  trace in opposite directions, so a border only disappears where both sides
  agree exactly. Seven counties in `regions/us-ca-bay-area.geojson` did not:
  Mariposa, Alpine, Fresno, Madera, Kings, Tulare and Kern were each simplified
  on their own, so their borders with neighbours kept different vertices, up to
  about 300 m apart, and they wound counter-clockwise where the other 23 wind
  clockwise. None of their borders cancelled. Mariposa and Alpine were the
  visible ones: their borders with Tuolumne, El Dorado, Amador and Calaveras
  cut them off from the rest of the region.
- each of the seven is now wound clockwise and every border it shares with an
  already-consistent neighbour uses that neighbour's own vertices, fitted in the
  order Fresno, Madera, Tulare, Kings, Kern, Mariposa, Alpine so each was fitted
  to counties already settled. The other 23 features are unchanged. No vertex
  moved more than 86 m (Mariposa) and no county's area changed by more than
  0.016%. The file goes from 21,293 to 21,196 vertices.
- the same mismatch left 407 slivers of gap between counties and 3.3 km2 of
  overlap. A node inside a gap counted as outside every county, and one inside an
  overlap went to whichever county was checked first. Both are now zero. None of
  the 899 located CoreScope nodes and observers tested changes county, so no
  observer's region changes with this release.
- served outlines: Sierra Foothills goes from 2,670 vertices in one invalid ring
  enclosing three areas to 1,274 in one valid ring; San Joaquin South from 1,954
  in an invalid ring to 1,887 in a valid one. The other eight regions are
  unchanged.
- a changed `REGIONS_FILE` changes the region fingerprint, so the first boot on
  this release arms one observer re-seed pass 60 s after start. That is the
  existing behaviour for any boundary edit, not new.
- `regionBoundaryCollection` is exported from `server.js` for the new test, and
  the comment above `dissolveRings` now says neighbours must also wind the same
  way and gives the current cancelling count, 16,220 of 21,160 segments.
- tests: `test/region-outline.test.js` checks every region group's served
  outline for a point visited twice, crossing edges, and edges with the region on
  both sides (an interior border that did not cancel) or neither (a gap). It
  fails on the previous boundary file for Sierra Foothills and San Joaquin South
  and passes on this one. It also caught each of four deliberately broken copies
  of the new file: Mariposa's ring reversed, Alpine restored to its old borders,
  a stretch of Mariposa's border with Tuolumne shifted by about 300 m, and an
  extra county drawn inside El Dorado. Smoke is unchanged at 35.

## v1.3.8+bayarea.11

- a region chip now frames the region's outline rather than the observers
  plotted inside it. A region can list observers with no coordinates, so a
  frame built from the mapped ones showed a fraction of the region, or nothing
  when none were mapped. `selectedRegionFrame()` returns the bounds of the
  selected group's boundary feature, and `boundsKey` names the frame
  (`region:<group>`), so the map refits when the selection changes and not when
  a poll adds or ages out an observer inside it. With no chip selected the frame
  is still the plotted observers.
- region outlines are drawn as inner strokes. Neighbouring regions share
  borders (17 pairs in the Bay Area set) and a stroke centred on the boundary
  painted both regions onto the same pixels, so a red region surrounded by green
  ones could lose most of its outline to whichever was drawn last. Each outline
  is now clipped to its own polygon and drawn at `stroke-width` 6, leaving 3px
  inside the boundary, so neighbours sit side by side along a shared border in
  their own colours at every zoom. The clip is a separate path kept in step with
  Leaflet's redraws by a `MutationObserver` on the outline's `d`; a `<use>` of
  the outline would inherit its `clip-path` and reference itself. Outlines are
  also stacked by status, unknown < all < some < none, instead of by rebuild
  order, so red is always on top.
- a heard receipt whose hops are all 2-byte hashes gets a `Show path on map`
  toggle that draws its path on the coverage map. Points are hops resolved to
  exactly one located node; legs between hops adjacent in the path are solid, and
  legs through hops with no known position are dashed, with the skipped count in
  a tooltip. The path uses the accent colour in its own pane, above the outlines
  and below the observer markers, and takes the map frame while shown. The card
  says the lines are straight lines between known positions, not the radio path,
  and that the sender's position is not part of the path. The selection is
  dropped when a filter or a new code hides the card.
- 1-byte receipts get no toggle, on measurement rather than preference. Over
  3083 receipt paths from the live broker (270 s, 33 observers), 97% of 1-byte
  hops matched several known nodes, and 36% of the 1-byte hops that did resolve
  share their prefix with a CoreScope node outside the app's known set, so a map
  would draw guesses as route. At 2 bytes 89% of hops resolved to a located node
  and 1% shared a prefix. 3-byte receipts are excluded too for now; every one in
  that sample had a gap.
- `receiptPathHops` carries `lat` and `lon` for a hop resolved to exactly one
  located node and `null` otherwise, so an unresolved or ambiguous hop can never
  be given a candidate's position. Hop resolution itself is unchanged.
- tests: smoke coverage at 1440px and 390px for the region-chip frame, the inner
  strokes (pixel samples either side of each shared border, before and after a
  zoom) and the path map (toggle rule, points, solid and dashed legs, framing,
  toggle off, filter drop); unit assertions for hop positions. Smoke is 35 tests,
  up from 30.

## v1.3.8+bayarea.10

- CoreScope moved to `corescope.bayareameshcore.org`. Two live references carried
  the old `corescope.stonekitty.net` host: the `CORESCOPE_URL` fallback in
  `seed-observers.py`, which applies only when the variable is unset, and the
  value in `.env.bayarea.example`. Both now name the new host.
- this changes nothing on a running site by itself. `server.js` reads
  `CORESCOPE_URL` with an empty default, so the dashboard's link base comes
  purely from the deployed `.env`; the served pages follow only once that file
  is updated on the droplet. The seed fallback matters only to a deployment that
  leaves the variable unset.
- `docs/bay-area-adaptation.md` updated in three places: the §4 config block, the
  sentence describing where matched packet hashes link, and the adaptation
  checklist entry. The §5 seeding walkthrough and the quoted `seed-observers.py`
  source keep the old host, being records of runs made against it.
- the new host serves the same data from the same backend: 885 nodes, 717 with a
  position, an identical set of 885 public keys and an identical `counts` block.
  A seed dry run against each host agreed on every figure — 712 inside the
  boundary, 6 discarded, 678 profiles merged, 365 hash widths newly recorded, 10
  cleared, 724 final profiles of which 713 located — differing only in one name
  within a capped sample list. The `#/packets/<hash>`, `#/observers/<KEY>` and
  `#/nodes/<key>` link families were each opened against the new host and render.
- one caveat, unresolved here because it lives in Cloudflare rather than in this
  repo: the new hostname is proxied and a bot rule challenges some clients. A
  plain `curl` receives `403` with `cf-mitigated: challenge` on every path,
  including `/api/nodes`. The seeding pass is unaffected today — `get_json` sends
  `User-Agent: bayarea-health-check-seed/1.0`, which passes, and a real fetch
  returned all 885 nodes — but nothing in the code marks that string as
  load-bearing, and a tighter rule would make the daily pass raise `HTTPError`
  on an HTML body. It would fail before writing, so the store is never at risk.
  A WAF skip rule for the droplet address or for that agent removes the
  dependency.

## v1.3.8+bayarea.9

- the `Copy` button now follows the code on screen rather than merely whether a
  session exists. `render()` set it from `!session`, so a dead code — expired or
  used up — kept a working `Copy` button for the rest of its readable window.
  Since bayarea.8 the page already said `Expired` directly above that button,
  which made the offer to copy read as a contradiction rather than an oversight.
- the rule is derived, not remembered: `isCodeSendable(session)` is true when a
  session exists and its life is neither `expired` nor `used-up`, and it is the
  single predicate behind both the button state and the handler. Nothing
  persists a flag and nothing re-enables the button except a live code being
  rendered, so the awkward cases fall out rather than each needing a branch.
- it is assigned in `renderCodeLife()` ahead of that function's four early
  returns, so every dashboard path reaches it and both callers — the 1s ticker
  and the 5s poll's render — keep it current. Driving it from `render()` alone
  leaves up to five seconds where the code reads `Expired` beside a live button.
- `copyCurrentCode()` repeats the check itself. The disabled attribute is a
  hint, and a stale or tampered one must not put an unsendable code on the
  clipboard. The share page is exempt from both: a shared result is a permanent
  record, and its copy controls are governed by whether there is a link to copy.
- two of the three rules this started from turned out to be wrong, and the
  derived form is what exposed them. `Copy` must not "always" re-enable when
  `New Code` is pressed — a failed mint leaves the dead code on screen — and it
  must not "stay disabled" after a reload, because an expired *unused* code is
  replaced before first paint and the fresh code is copyable. The third rule,
  disable on expiry, holds. A rule set omitting used-up codes covered about a
  third of the reachable states.
- smoke coverage goes 23 to 30. Five of the new tests pin cases a
  transition-based implementation gets wrong, including a used-up code that
  still displays its earned grade, and one samples the button and the countdown
  together across the moment of death so the two can never be seen disagreeing.
- four mutations were run against the new invariant and all four are now caught.
  One of them was not: the poll-only mutation initially passed, and the first
  mutation report calling it caught was wrong. An awaited `toBeDisabled()`
  placed ahead of the sampling loop blocked until the button settled and so
  swallowed the exact window the loop existed to observe; moving the loop before
  it made the catch real. The earlier pass was timing luck.
- three further mistakes were made in the test code and are worth recording
  because each produced a green or red result for the wrong reason. An
  assertion on a stubbed clipboard passed whether or not the stub worked, since
  the recorder starts empty. Twice a `toBeEnabled()` passed because the test had
  flipped the attribute by hand rather than because the session was live, so the
  click that followed correctly refused and the absent copy looked like a defect
  in the code. And a real clipboard write was used at first: Chromium leaves it
  pending on an unfocused document instead of rejecting it, which failed roughly
  half of runs for reasons unrelated to anything under test. The clipboard is
  now stubbed, both clicks are dispatched synchronously, and the test holds over
  ten consecutive runs.
- one incidental confirmation: the flake that first made the handler test hang
  was the ticker taking a hand-forced attribute back off within a second, which
  is the repair behaviour the derived rule is for.

## v1.3.8+bayarea.8

- the dashboard no longer presents a dead session code as a live one. The page
  restored `currentSessionId` from `sessionStorage` and only minted a new code
  when there was no session at all, while `refreshTrackedSessions` dropped a
  session only on HTTP 404 — and `GET /api/sessions/:id` keeps answering for
  `RESULT_RETENTION_SECONDS`. At the deployed settings that is a code accepted
  for 600s inside a window that stays readable for 604800s, so for about 99.9%
  of a session's readable life the old UI would happily show its code as
  current and tell the operator to send it. `MAX_USES_PER_CODE` was a second
  way to reach the same dead end.
- no server change was needed. `serializeSession` already shipped `expiresAt`,
  `status`, `useCount`, `maxUses` and `usesRemaining`, and `/api/bootstrap`
  already shipped `serverTime`; the client discarded all of it.
- the code block now carries its own remaining life: a countdown under the
  code, a warning state in the last 60s, and a dead state that strikes the code
  through and reads `Expired` or `Used up`. The label above the code moves with
  it — `Active Code` / `Expired Code` / `Used-Up Code` — because a tight crop
  during review showed `ACTIVE CODE` sitting directly above a struck-through
  expired code, which is worse than either state alone.
- **the code is never swapped underneath the operator.** Auto-minting on expiry
  and minting on focus were both considered and rejected: someone who has just
  typed the code into a companion app and is walking to a radio must not have
  it changed while their back is turned. The one exception is load time, where
  a code that is both expired and never used is replaced before it is shown,
  since nothing can be waiting on it.
- the remaining life is measured against the server's clock, not the browser's.
  `serverTime` sets a skew that is applied inside a 24h sanity bound, so a tab
  whose clock is minutes fast no longer declares a live code expired; beyond
  24h the skew is ignored rather than trusted.
- the health headline and matched-message line no longer contradict a dead
  code. They read `No result` and `No message was heard before this code
  expired.` instead of `Waiting` and `Waiting for your #health-check message.`
  — but only when nothing was ever measured. A used-up code has a real earned
  grade, and being dead is a fact about the code rather than about the
  measurement, so its grade, observer count, sender and message body all stand.
- the progress ring is deliberately left neutral rather than turned red. Red is
  this app's colour for a network that did not carry the message, and a stale
  code is not a network fault; colouring it would report a failure that did not
  happen.
- step 3 of the instructions, `Return to this page to see your results.`, is
  true again. It only read as a false promise because the dead step 2 stopped
  at the diagnosis, so step 2 now ends by pointing back at the send. No markup
  changed, which avoids keeping a second element in sync across two pages.
- smoke coverage goes 18 to 23. Two rounds of mutation testing each found a
  real hole the passing suite had missed: a mock that returned the same code
  forever hid an auto-swap, and a single-moment assertion on the headline hid a
  5s flicker between `Waiting` and `No result` caused by the 1s ticker racing
  the poll. The expiry test now samples the headline every 250ms across a full
  poll cycle, and `renderCodeLife()` runs last in `render()` so its corrections
  win — that ordering is load-bearing.
- verified end to end against a real server rather than only against route
  mocks: a tab held open across a genuine 60s expiry, a reload afterwards
  minting a fresh code, and a browser clock pushed ten minutes fast leaving the
  countdown correct.
- known limit: the warning threshold is an absolute 60s rather than a fraction
  of the TTL. At the deployed 600s that is the final 10%; at the 60s server
  floor a code would sit in the warning state for its entire life.

## v1.3.8+bayarea.7

- the observer card's hash-width note now reads `2-byte path hash` rather than
  `2-byte path`. Neither of the obvious words was right alone: the note only
  appears when the node's own advert confirmed the width, so it reports that
  node's `path.hash.mode` setting and not the route any message took, which
  argues against `path`; but `prefix` alone sits immediately after the truncated
  key on the same row and reads as an annotation on that string's display width
  rather than on a radio setting. `path hash` is upstream's own term — the
  MeshCore FAQ names `path.hash.mode 1` a 2-byte path hash, and the bytes are a
  public-key prefix a v1.14+ repeater appends before forwarding, not a digest of
  the route — so the card now matches what an operator sees in the app.
- no layout change. The span was already `white-space: nowrap; word-break:
  keep-all`, the exemption added when the break-anywhere rule on
  `.observer-detail` split `2-BYTE PATH` after the hyphen. Measured against the
  real stylesheet at 1440, 390 and 320px: the span grows 103px to 152px, the
  narrowest container is 286px, no horizontal overflow at any width, and the
  detail line's height is unchanged because it was already two lines at 390px.

## v1.3.8+bayarea.6

- the CoreScope seeding pass now also runs about a minute after boot when the
  region inputs have changed since the last successful pass, instead of only on
  the daily `OBSERVER_RESEED_HOUR` schedule. A boundary edit reaches observer
  positions only through a pass, so widening the map used to wait up to a day:
  the 04:00 pass on the day Kern was added ran against the old 28-county file
  and discarded both Kern repeaters, `TEH - Stallion Springs` and
  `The Dale Repeater`, even though CoreScope had coordinates for both.
- the fingerprint covers `REGIONS_FILE` **and** `UPLINK_CODES_FILE`. A code
  moved between the `codes` and `outOfArea` blocks changes which observers are
  in area, and re-running a pass that turns out to change nothing is cheaper
  than reasoning about which edits can matter.
- the boot pass ignores `OBSERVER_RESEED_HOUR` — the trigger is the edit, not
  the clock — but still requires `OBSERVER_RESEED_ENABLED`, so CI, the smoke
  run and sandbox copies never pull CoreScope on boot. It does not consume the
  day's scheduled run, and only a successful pass records its fingerprint, so a
  failure is retried on the next restart rather than marked done. An unreadable
  region file yields no fingerprint rather than a new one, which would otherwise
  fire a pass on every boot.
- `GET /api/admin/reseed` reports `regionFingerprint`, `lastSeededFingerprint`
  and `bootPassPending`. New `OBSERVER_RESEED_BOOT_DELAY_MS` (default 60000).
- on the first deploy carrying this change no log line has a fingerprint yet,
  so the pass fires once regardless of the boundary — the run that finally
  locates the two Kern repeaters, taking located observers 31 to 33.
- `test/reseed-fingerprint.test.js`: five tests over a stub seed script run
  through `/bin/sh`, so the suite needs neither python3 nor CoreScope.

## v1.3.8+bayarea.5

- removed the `Packet Detail` drawer and the click target on receipt cards.
  Everything in it except three fields was already on the card itself, and
  those three - the per-receipt message hash, the raw `A -> B -> C` path
  string, and the hop chip row - are all still printed in the Technical Logs
  drawer's Trace Lines, so nothing is lost from the page
- linked each observer's name on its card to that station's CoreScope
  observer page, and every named repeater in the leg list and the hop chips
  to its CoreScope node page. CoreScope routes the two identities
  case-sensitively for the same public key, so observer links are uppercase
  and node links lowercase; both were confirmed in the rendered UI, where the
  wrong case gives a `Node not found` page rather than a redirect
- a hop links only when its prefix resolved to exactly one station; an
  ambiguous or unknown prefix stays plain text rather than pointing at a
  guess. `pathHops`, `segments` and `skippedHops` now carry the resolved
  node's public key for this, empty when unresolved
- added Mariposa and Alpine counties to the boundary file, both in Sierra
  Foothills. Point-testing all 692 located CoreScope nodes against every
  California county found only six outside the boundary, two of them bad
  data; the rest were `Bullion Repeater` and `Bullion Room (hello)` in
  Mariposa and `SIERRA Lake Alpine` in Alpine, the latter part of the same
  Highway 4 chain that already fills Calaveras. Mariposa was enclosed on
  three sides by counties already in the file
- added `MPI` (Mariposa-Yosemite) as an anticipated code. Alpine County has
  no IATA airport and so gets no code; an unlocated Alpine observer stays
  unclassified rather than being guessed into a group
- left Santa Barbara out despite `Gravel Peak` being the busiest excluded
  node on the broker: Southern California runs MeshCore on a different
  frequency, so those repeaters are noise on this network for now

## v1.3.8+bayarea.4

- reworked the repeater path on receipt cards: the header now reads
  `Estimated path over 14 legs / 16 hops · at least 285 mi`, stating the hops
  spanned separately from the legs drawn whenever a hop in between has no
  known position
- qualified the path total as `at least`: every leg is a great-circle line
  between two located hops, so the sum is a floor on the distance covered and
  never an over-estimate
- added `pathCrowFlies` to receipts, the straight-line distance between the
  first and last located hop, shown on the card as `End to end 96 mi as the
  crow flies` with both endpoints named in its tooltip; it is deliberately not
  derived from the legs, which sum to far more on a path that doubles back
- numbered each leg, in a tabular column so the routes all start at the same
  point and the distances read as a column
- put each leg endpoint's path prefix inline as `Name (HASH)` and dropped the
  separate prefix chip row from the card when legs are present, since it was
  listing the same repeaters a second time; the chip row still renders when
  there are no legs, and the drawer keeps the full raw chain
- replaced the trailing `estimated over N unknown hops` text with a
  subordinate line reading `via N hops with no location:` followed by up to
  three of those hops by identity; segments now carry `skippedHops` with a
  hash and, where the prefix resolved to exactly one observer, a name
- removed the drawer's `Path Distance` stat, which repeated the path total
  without its `at least` qualifier and, when there was no distance, said only
  `not estimated` where the Path Trace section says which hops are missing
  position

## v1.3.8+bayarea.3

- added `locationUpdatedAt` to observer records: stamped only when an
  observer's coordinates actually change (re-announcing the same position
  never bumps it), `null` for an observer with no location, and `null` on
  profiles persisted before this field existed even if they do have a
  location
- published `locationUpdatedAt` in the `/api/bootstrap` observer directory
  alongside each observer's `lat`/`lon`
- added the share page's "Show Additional Information" toggle (previously
  only on the main dashboard) and hid the copy-code button on the share page,
  since a shared result has no code left to copy
- added dedicated Playwright smoke tests for `share.html` in its own project
  and test server (port 3093), covering the new toggle, the hidden copy
  button, and a populated/heard session rendering inside the collapsed
  section

## v1.3.8+bayarea.2

- merged the observer roster into Observer Reports: heard observers keep their
  receipt cards and not-heard observers are appended to the same list, behind an
  `All` / `Heard` / `Not heard` filter
- deleted the standalone Observers panel from `index.html` and `share.html` and
  moved its roster note into Observer Reports
- moved the region filter above the coverage map and extended it to filter the
  map markers as well as the report list
- added named repeater paths and per-leg distances to receipt cards, and fixed
  the leg attribution that credited the wrong hop as the farthest observer
- changed region status dots to true green/yellow/red from `theme-bayarea.css`
  instead of reusing the score palette
- changed observer wording from `seen` to `heard` throughout the interface
- fixed a `share.html` layout regression: the page's `dashboard-grid` carries no
  section class, so it kept the two-column template and stranded 528px in an
  empty observers column at 1440px, plus a zero-height phantom row that doubled
  the panel gap below 1240px
- removed the dead observer CSS left by the panel deletion, 31 rules deleted and
  13 trimmed, and the inert `grid-template-areas` and `grid-template-columns`
  declarations that still referenced the removed `observers` area

## v1.3.8+bayarea.1

- merged upstream `v1.3.8`
- renamed the fork's `CARTO_API_KEY` to upstream's `CARTO_BASEMAP_KEY` and kept
  the old name as a read-only alias so existing `.env` files keep working
- adopted upstream's keyless behaviour: with no CARTO key the dark basemap now
  falls back to OpenStreetMap instead of requesting a watermarked CARTO tile
- published `map.cartoBasemapKey` and `map.darkBasemapAvailable` in
  `/api/bootstrap` alongside the fork's existing per-theme tile URLs
- moved the container runtime to Node `26-slim` and CI to `node:26-bookworm`
- added `npm run docker:tag`, which maps the SemVer build metadata to a legal
  Docker tag (`1.3.8+bayarea.1` -> `1.3.8-bayarea.1`)

## v1.3.8

- added `CARTO_BASEMAP_KEY` support for authenticated CARTO Dark Matter map
  tiles and exposed the public project key through `/api/bootstrap`
- changed dark-theme map rendering to fall back to OpenStreetMap when no CARTO
  key is configured instead of requesting unavailable keyless CARTO tiles
- updated the Docker runtime from Node `22-slim` to `26-slim`

## v1.3.7

- changed the coverage map to follow the active session's expected observer set
  so geographic region and manual observer selections no longer leave unrelated
  directory observers visible on the map
- filtered invalid map coordinates, including the `0,0` no-position sentinel,
  non-numeric values, and coordinates outside valid latitude/longitude ranges
- added browser regression coverage for selected-region map scoping and `0,0`
  observer suppression
- updated `ws` to `8.21.3` and added weekly Dependabot monitoring for the
  Docker base image

## v1.3.6

- updated `@playwright/test` to `1.62.1`, `ws` to `8.21.2`, and
  `actions/setup-node` to `v7`
- updated transitive `ip-address` to `10.4.0` to resolve the npm audit
  advisories affecting IPv4 and IPv6 trust-boundary classification
- made client-address rate limiting honor Express `TRUST_PROXY` handling
  instead of trusting `X-Forwarded-For` independently
- added explicit boolean and numeric `TRUST_PROXY` parsing, including safe
  direct-access operation with `TRUST_PROXY=false`
- restricted the optional external hero link to HTTP(S) URLs before exposing
  it to browser navigation
- changed Docker production dependency installation to deterministic `npm ci`
  lockfile installs

## v1.3.5

- improved observer name learning from MQTT status metadata by using `origin`
  as a fallback name when explicit name fields are absent
- improved decoded MeshCore advert handling so advert names and coordinates are
  saved against the decoded public key, even when another observer received the
  packet
- allowed high-quality decoded advert names to refresh stale saved observer
  names without renaming the MQTT receiver observer
- made dynamic top-observer defaults honor observer retention so stale high-volume
  observers are not selected after they drop out of the dashboard window
- added optional `CORESCOPE_URL` support so matched message hashes can open
  CoreScope `#/packets/<hash>` routes
- added regression coverage with a synthetic Worcester observer advert for
  decoded advert name/location learning and receiver-topic safety
- updated dependency maintenance versions: `mqtt` to `5.15.2`,
  `@playwright/test` to `1.61.1`, and `docker/build-push-action` to `v7`

## v1.3.4

- added `SITE_URL` so Docker/reverse-proxy deployments can generate public
  absolute share links and social preview metadata instead of internal hostnames
- added Dependabot checks for npm and GitHub Actions updates against `dev`
- updated production dependencies: `dotenv` to `17.4.2` and Express to `5.2.1`
- updated the Express catch-all route for Express 5 route parsing compatibility
- updated browser test tooling with `@playwright/test` `1.61.0`
- updated GitHub Actions dependencies: `actions/checkout` to `v7`,
  `actions/setup-node` to `v6`, `docker/setup-buildx-action` to `v4`,
  `docker/login-action` to `v4`, and `docker/metadata-action` to `v6`

## v1.3.3

- fixed retained share links so `/share/:sessionId` pages and session API
  responses are not cached by the browser or service worker
- changed the share button payload to share only the retained result URL so
  paste targets do not prepend extra observer text before the link
- added packet-path distance estimates between known observer hops and a
  longest-packet distance metric, configurable with `DISTANCE_UNIT=mi` or `km`
- added an observer-span fallback for the longest-packet metric when packet
  path hops are not known observers with coordinates
- marked path-distance segments as estimated when they bridge unknown or
  no-coordinate hops between known observer anchors
- added distance labels directly to each `Who saw the message` receipt card,
  falling back to observer-span distance when per-path distance is unavailable
- escaped untrusted observer labels in the receipt timeline and Leaflet map
  popups to prevent CVE-2026-45323-style stored XSS from MeshCore/MQTT names
- updated safe same-major dependency versions for Playwright and MQTT
- updated the PWA service worker cache version and bypassed caching for dynamic
  `/share/` and `/api/` requests
- added API regression coverage for share/session `Cache-Control: no-store`
  behavior
- bumped the app version to `1.3.3`
- reworked the documentation by shortening `README.md`, tightening `HOWTO.md`,
  and moving the complete runtime variable reference into `ENVIRONMENT.md`
- added clone-from-source quick-start steps and published Docker image
  deployment instructions
- updated contributor guidance so env changes and release work keep
  `.env.example`, `ENVIRONMENT.md`, `HOWTO.md`, and `CHANGES.md` in sync

## v1.3.2

- added rolling observer activity tracking in `data/observer-activity.json` so
  the app can rank recent MQTT-connected observers over a configurable time
  window and auto-select the top default target set when `KNOWN_OBSERVERS` is
  blank
- added the observer activity env controls:
  `OBSERVER_ACTIVITY_FILE`, `OBSERVER_TOP_WINDOW_DAYS`, and
  `OBSERVER_TOP_COUNT`
- improved observer name handling so saved observer profile names stay stable
  instead of being too easily replaced by lower-quality live MQTT metadata
- stabilized the Observer Set list so routine live snapshot updates no longer
  reset the list content and scroll position while users are browsing nodes
- refreshed the status and telemetry palette to rely less on red/green
  contrast and work better for color-blind users
- added `OBSERVER_HASH_DISPLAY_BYTES` so the UI can show observer prefixes as
  1-byte, 2-byte, or 3-byte hash labels without changing packet decode rules
- aligned the remaining map-marker and "Scored Against" standby colors with
  the same accessible score-state palette used across the rest of the app
- added non-color seen vs not-seen treatment to map markers and score cards so
  observer state stays distinguishable even when hue alone is not enough
- fixed the `Scored Against` card layout so longer status labels do not
  overlap observer names
- included dependency maintenance updates for `qs` and `express`

## v1.3.1

- bumped `ip-address` from `10.1.0` to `10.2.0`

## v1.3.0

- thank you to @gadgethd for PR #14, which added the region-based observer
  filtering foundation for this release
- added server-side observer region detection from configurable GeoJSON
  boundary files so observers with saved coordinates can be assigned to named
  regions and optional parent groups
- added grouped region-filter controls above the observer selector so users can
  target an entire division such as `New England` or drill into a child region
  such as `Massachusetts`
- added bundled region boundary files for the UK, US states, US Census places,
  Germany, Australia, Canada, and France
- added the new region env vars:
  `REGIONS_FILE`, `REGION_NAME_PROPERTY`, and `REGION_GROUP_PROPERTY`
- added Docker image support for bundled region files so region detection works
  in container deployments, not just local source checkouts
- added flat/no-group fallback handling so custom GeoJSON files without a group
  property still render usable region buttons
- added region hierarchy test coverage for both grouped and flat region
  boundary files
- fixed the "Who saw the message" receipt timeline so the last observer marker
  stays inside the track instead of rendering half off-screen

## v1.2.5

- thank you to @mitchellmoss for the new web UI design that drove this release
- redesigned the dashboard, shared-result page, and landing flow into the new
  control-center UI with the new hero, command, and glance layout
- carried the repeater count feature from `v1.2.4` into the redesigned health
  score cards on both the live dashboard and shared-result view
- updated the shared-result experience to mirror the redesigned dashboard
  instead of using the older score-shell presentation

## v1.2.4

- added a repeater count metric to the health card by extracting unique relay
  hops from matched receipt paths
- exposed the repeater total in both the main dashboard and shared-result
  score cards

## v1.2.3

- fixed receipt-path handling so the app preserves and displays 2-byte and
  3-byte MeshCore hops instead of collapsing terminal observer hops to 1 byte
- added API coverage for both 2-byte and 3-byte path rendering so multi-byte
  route display stays locked in
- changed `OBSERVER_RETENTION_SECONDS=0` to disable stale-observer pruning
  instead of collapsing to the minimum retention window
- stopped decoded packet adverts from renaming observers and started ignoring
  bogus `0,0` coordinates so repeater self-announces do not pollute the
  observer directory
- stopped MQTT `/status` metadata from renaming other observers through
  `origin_id` or `origin`, so only the actual MQTT-connected observer topic
  can update its own identity
- stopped MQTT metadata with a mismatched embedded observer key from assigning
  another node's location to the topic observer, which prevents marker
  pileups at copied coordinates
- merged PR #8 to improve the current health score ring with status-based
  coloring and SVG stroke rendering, avoiding the previous conic-gradient
  artifact
- merged PR #9 to add the optional `data-map-observer-scope="expected"` page
  hook so custom deployments can make the coverage map follow the active
  session scoring set
- linked the footer version label to the repository changelog so users can
  click straight through to `CHANGES.md`
- fixed the shared-result page to use the same SVG score ring markup as the
  main dashboard, keeping the PR #8 score ring rendering consistent across
  both views

## v1.2.2

- changed the coverage map to show all known observers with saved coordinates,
  not just the current target observer set
- added `OBSERVER_RETENTION_SECONDS` so stale observers can drop out of the
  dashboard directory and map after a configurable age
- tightened the matched-message panel so long payloads stop dominating the
  score card while keeping the full message available on hover
- kept configured default observers visible in the selector even when they are
  no longer retained, so the default target set stays aligned with scoring
- updated the target preview and unused-session regeneration flow so changing
  the observer selection immediately updates the next code's scoring target
- expanded API and smoke coverage for retained default observers and
  observer-target retargeting
- fixed the dashboard smoke test to expect the retained empty-map note on a
  fresh boot, which restores GitHub Actions green status for this release

## v1.2.1

- switched runtime packet decoding back to `@michaelhart/meshcore-decoder`
- added a local postinstall compatibility patch so the published decoder still
  loads on Node 18
- fixed Docker build ordering so the decoder postinstall patch is available
  during image builds
- fixed the dashboard `Share` button so supported browsers use the native share
  sheet with the retained `/share/:sessionId` link
- kept clipboard copy as the fallback when the Web Share API is unavailable
- added smoke-test coverage for the browser share flow and retained share link
  payload

## v1.2.0

- added retained share links for session results via `/share/:sessionId`
- added `RESULTS_FILE` and `RESULT_RETENTION_SECONDS` for persisted result storage and expiry control
- added unique code generation across retained session results
- added automatic pruning of expired retained results from `session-results.json`
- added a dashboard `Share` button that copies a retained result link
- added retained result support to Docker with a bind-mounted `data/` directory
- updated docs and API coverage for retained results and share links

## v1.1.1

- added installable browser app support with a web manifest and service worker
- added an `Install App` dashboard button for browsers that expose install prompts
- added Apple touch icon and app-capable metadata to dashboard and landing pages
- added manifest endpoint coverage in API tests
- added `DASH_BROKER_HOST` so the dashboard can show a public broker label
  without exposing the internal MQTT connection host
- updated docs for installable app support and current feature set

## v1.1

- added observer coverage map with dark mode by default and a light-map toggle
- observer markers now show green for observers that saw the matched message and red for observers that did not
- observer coordinates are now learned from MQTT metadata and persisted into `observer.json`
- `observer.json` now supports saved observer profiles with `name`, `lat`, and `lon`
- added observer receipt timeline visualization by first-seen time
- linked matched message hashes directly to the packet analyzer
- added optional env-driven external hero link via `EXTERNAL_LINK_URL` and `EXTERNAL_LINK_LABEL`
- moved the repo reference to a footer note and hard-coded it to the project repository
- added local Leaflet-based map rendering without a CDN dependency
- fixed map tile loading under CSP and fixed tile-layer reload flicker on refresh
- fixed active-session hash alias handling so in-flight receipts do not reset coverage mid-run
- added API coverage for MQTT-learned observer coordinates

## v1.0

- initial standalone release of Mesh Health Check
- Docker-first deployment with `docker compose up`
- local `.env` runtime configuration only
- MQTT ingest and MeshCore packet parsing with `meshcore-decoder-multibyte-patch`
- channel message matching by generated code and message hash
- per-observer receipt tracking with path and radio metrics
- browser-session-only previous check history
- 10-minute code expiration and configurable max uses per code
- public browser UI with internal JSON endpoints for app state
- rate limiting for session creation
- optional Cloudflare Turnstile gate for new code generation
- dedicated Turnstile landing page with redirect into `/app`
- proxy-friendly deployment for Nginx and Cloudflare
- persistent `observer.json` mapping for observer names across restarts
- browser-side custom observer selection for the next generated code
- deployment-wide default observer target set via `KNOWN_OBSERVERS`
- decode scope limited to the configured test channel only
- `LOG_LEVEL=info|debug` runtime logging control
- Node unit tests and GitHub Actions CI for shared helper logic
- fixture-driven packet ingest tests and Playwright smoke tests
