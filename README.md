# MediaTailor Ads Lab

A small local app for running an AWS Elemental MediaTailor HLS session with
`"reportingMode": "client"`. It does the following:

1. POSTs the session-init request (the URL and JSON body can be edited in the UI)
2. Reads back `manifestUrl` + `trackingUrl`
3. Plays the stitched stream with hls.js
4. Polls the tracking API and draws the ad breaks on a timeline
5. Fires each beacon (impression, start, quartiles, complete, plus pause/resume/mute/unmute/fullscreen
   during an ad) at the right playback time, and logs the HTTP status of every beacon

No npm install is needed. It needs Node 18+ (`node -v`).

```bash
cd mediatailor-ads-lab
node server.js          # → http://localhost:5173   (PORT=8080 node server.js to change)
```

Open http://localhost:5173 in Chrome or Safari and press **Start session**.

## Options

| Option | What it does |
|---|---|
| Session URL | Any `/v1/session/<hash>/<config>/<asset>.m3u8` URL |
| Request body | JSON sent to MediaTailor. `//` and `/* */` comments and trailing commas are stripped, so a Postman body can be pasted as-is. Valid JSON is saved in localStorage. |
| Fire beacons from | **Local server** (default): the Node server makes the GET request using your browser's User-Agent, so you see the real HTTP status. **Browser**: `fetch(no-cors)` from the page, which is closer to a real device but returns no status. |
| Tracking poll | How often to re-fetch the tracking URL. VOD only needs one fetch (0). For live, use about 5–10s. |
| Time offset | Added to `video.currentTime` before comparing it with tracking times. Leave it at 0 for VOD. |
| Seek threshold | A forward jump bigger than this counts as a seek, and beacons inside the jump are skipped (shown grey), unless "Fire beacons skipped by seeking forward" is checked. Seeking backwards never re-fires a beacon. |
| Proxy manifests & segments | Sends manifests and segments through `/proxy`, so CDN CORS settings don't block playback. Playlist URIs are rewritten to absolute URLs. |

Tabs: **Event log**, **Beacons** (every tracking event with its state and HTTP status per URL),
**Tracking JSON**, **Session response**, **Manifests** (the master playlist plus the first variant, with a
discontinuity count).

The server console also logs every session, tracking and beacon call.

## Tests

```bash
node test/run-tests.js                   # unit tests + end-to-end against a mock MediaTailor
node test/mock-mediatailor.js            # standalone mock on :5199
#   session URL: http://localhost:5199/v1/session/abc/Test/index.m3u8
```

## Notes

- With client-side reporting, the tracking JSON times (`startTimeInSeconds`) are relative to the start of
  the session's playback. For VOD that matches `video.currentTime` in hls.js directly.
- Live streams can return a `nextToken` for paging. This app re-fetches the base tracking URL on each poll
  and merges new events by `eventId`, which is fine for testing. A production player should follow `nextToken`.
- For production-like beacon behaviour (device IP), use **Browser** mode. Both modes send requests from
  your Mac's IP, though.

## Multiple ad breaks with VAST: `tools/add-cue-markers.js`

MediaTailor creates one ad break, and makes one VAST request, per `EXT-X-CUE-OUT`/`EXT-X-CUE-IN` marker
in the origin variant playlists. A stream without markers gets a single pre-roll. This script copies a VOD
stream and adds markers to it:

```bash
node tools/add-cue-markers.js https://test-streams.mux.dev/x36xhzz/x36xhzz.m3u8 --breaks 0,300,end --out ./marked
```

- `--breaks`: positions in seconds, plus `end` for a post-roll. Each position snaps to the next segment boundary.
- The master keeps its relative layout (`x36xhzz.m3u8` + `url_N/...m3u8`). Segment URIs become absolute
  URLs on the original host, so only the playlists need uploading.

Upload and point a test playback configuration at it:

```bash
aws s3 cp ./marked s3://<bucket>/mt-test/ --recursive --content-type application/vnd.apple.mpegurl
# Content source URL of the playback config: https://<bucket>.s3.amazonaws.com/mt-test/
# (or a CloudFront URL; MediaTailor must be able to GET it)
```

The session URL stays `.../v1/session/<hash>/<config>/x36xhzz.m3u8`. To let the ad server tell breaks
apart, add `[avail.index]` (and `[session.avail_duration_secs]` if needed) to the ADS URL template in the config.
