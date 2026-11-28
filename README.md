# JITTTC

A small HTTP service that tells you the **latest you can leave** and still reach your destination on time by TTC (Toronto transit).

You give it an arrival deadline. It asks the Google Routes API for transit options and drops any route whose transfers are too tight to make. When live data is available, it re-times bus and streetcar rides with the TTC's real-time predictions. It returns the route that lets you leave last, plus a `leaveInMin` countdown. It was built to be polled by Home Assistant, but any HTTP client works.

- No npm dependencies. It uses only the Node standard library, including its own small GTFS-RT protobuf decoder and zip reader.
- Requires Node 24 or later.

## How it works

1. **Plan (Google Routes API).** The service requests transit routes that arrive by your deadline minus `ARRIVAL_BUFFER_MIN`. It falls back to the hard deadline if nothing fits.
2. **Repair tight transfers.** Google's itineraries sometimes leave seconds to change vehicles. Any transfer shorter than `MIN_TRANSFER_MIN` is repaired in one of two ways:
   - **backward:** re-plan the trip to that stop so you arrive earlier, which means leaving earlier.
   - **forward:** keep the first part of the trip and catch a later connection, which means arriving later.

   A repaired route is kept only if it could still be the winner.
3. **Re-time with live data (optional).** Each bus and streetcar ride departing within `LIVE_HORIZON_MIN` is matched to vehicles in the TTC's GTFS-Realtime feed, using stop positions from the TTC's BusTime schedule. Google's branch names (`63B`) are matched to the TTC's route numbers (`63`). The feed only predicts about 30 minutes ahead and leaves out each trip's last stop. When your stop isn't in the feed, the arrival time is estimated from the trip's schedule instead. When the bus you'd board ends its trip before your stop, as most northbound 63s do at Ossington Station, the ride continues on the first tracked bus on the same route that leaves that stop at least 2 minutes after you get there and goes on to your stop. The leg then says where to change. The route is then worked backward from the deadline, catching the latest tracked vehicle that still makes each connection. Subway rides aren't in the feed, so they keep their scheduled times.
4. **Choose.** The service picks the route that leaves latest and still meets the arrival buffer. If no route meets the buffer, it picks from routes that meet the hard deadline. Ties go to the earlier arrival.

The Google plan is cached for 3 minutes, and failed lookups are cached for 30 seconds. Step 4, and step 3 when enabled, run again on every request. That keeps the countdown current, drops routes that have already left, and keeps live predictions fresh without extra billed Google calls.

## Quick start

You need a Google Cloud API key with the **Routes API** enabled.

```sh
GOOGLE_API_KEY=... HOME_ADDRESS="..." WORK_ADDRESS="..." npm start
# commute service listening on :3000

curl "http://localhost:3000/commute?arrive=$(date -v9H -v0M -v0S +%s)"   # 9:00 today (macOS date)
```

### Docker

CI publishes an image to `ghcr.io/ornabmomin/jitttc` on every merge to `main`. The included [docker-compose.yml](docker-compose.yml) is set up as a Portainer stack:

```sh
GOOGLE_API_KEY=... docker compose up -d
```

To build the image locally instead:

```sh
docker build -t jitttc .
docker run -p 3000:3000 -e GOOGLE_API_KEY=... jitttc
```

The container includes a healthcheck against `/health`.

## API

### `GET /commute`

| Parameter     | Required | Description |
|---------------|----------|-------------|
| `arrive`      | yes      | Arrival deadline as epoch seconds (preferred, because it needs no URL encoding), epoch milliseconds, or ISO 8601. |
| `origin`      | no*      | An address, or `lat,lng`. Defaults to `HOME_ADDRESS`. |
| `destination` | no*      | An address, or `lat,lng`. Defaults to `WORK_ADDRESS`. |
| `refresh`     | no       | `1` skips the cached plan and queries Google again. |

\* Required if the matching environment variable isn't set.

A successful response looks like this. The values are illustrative, and `legs` is trimmed to its first entry:

```json
{
  "ok": true,
  "leaveAtISO": "2026-11-27T13:31:00.000Z",
  "firstBoardISO": "2026-11-27T13:38:00.000Z",
  "arriveAtISO": "2026-11-27T13:55:00.000Z",
  "route": "505 → 2",
  "legs": [
    {
      "line": "505",
      "vehicle": "TRAM",
      "headsign": "East - 505 Dundas towards Broadview Station",
      "from": "Dundas St West at Ossington Ave",
      "departISO": "2026-11-27T13:38:00.000Z",
      "to": "Dundas West Station",
      "arriveISO": "2026-11-27T13:44:00.000Z",
      "live": true,
      "scheduledDepartISO": "2026-11-27T13:36:00.000Z"
    }
  ],
  "live": true,
  "summary": "Take 505 from Dundas St West at Ossington Ave at 8:38 AM, then 2 from Dundas West Station at 8:47 AM. Arrive 8:55 AM.",
  "arrivalBufferMet": true,
  "alternatives": [
    { "route": "29 → 2", "leaveAtISO": "…", "arriveAtISO": "…" }
  ],
  "leaveInMin": 12
}
```

- `leaveAtISO` already includes the walk to the first stop and `DOOR_CUSHION_MIN`.
- `live` is `true` when at least one leg was re-timed from real-time predictions. Those legs also include `scheduledDepartISO`.
- A live leg can also include `change: { at, departISO }`. This means the bus you board ends its trip at `at`, and you continue on another bus on the same line, leaving at `departISO`. The `summary` says so too.
- `arrivalBufferMet` is `false` when no route arrives `ARRIVAL_BUFFER_MIN` early, so the chosen route only meets the hard deadline.
- `alternatives` lists up to three runner-up routes.

**Errors** return **HTTP 200** with `ok: false`, so Home Assistant can still read the body:

```json
{ "ok": false, "error": "too late: every viable route leaves before now" }
```

Other errors include `no viable route found` and `missing or invalid ?arrive=`. A missing `GOOGLE_API_KEY` or a Routes API failure also returns its message here. HTTP 500 is used only for unexpected exceptions.

### `GET /health`

Returns `{"status":"ok"}`.

## Configuration

All settings come from environment variables.

| Variable               | Default            | Description |
|------------------------|--------------------|-------------|
| `GOOGLE_API_KEY`       | —                  | **Required.** Google Cloud key with the Routes API enabled. |
| `HOME_ADDRESS`         | —                  | Default `origin`. An address or `lat,lng`. |
| `WORK_ADDRESS`         | —                  | Default `destination`. An address or `lat,lng`. |
| `PORT`                 | `3000`             | Listen port. |
| `TZ`                   | `America/Toronto`  | Time zone for the human-readable `summary`. |
| `MIN_TRANSFER_MIN`     | `4`                | Minimum time at each transfer, after walking between stops. |
| `DOOR_CUSHION_MIN`     | `2`                | Time added before the first walk, for getting out the door. |
| `ARRIVAL_BUFFER_MIN`   | `3`                | Aim to arrive this many minutes early. `0` means arriving by the deadline is enough. |
| `WALK_TIME_FACTOR`     | `1`                | Multiplies Google's walking times. `1.2` means you walk 20% slower. |
| `MAX_FIX_ITERATIONS`   | `3`                | Repair attempts per tight route, per direction. |
| `REQUEST_TIMEOUT_MS`   | `10000`            | Timeout for each Google API call. Network errors, 429s and 5xx responses are retried once. |
| `TTC_LIVE`             | on                 | `0` turns off real-time re-timing and uses the schedule only. |
| `LIVE_HORIZON_MIN`     | `30`               | Rides departing further out than this keep their scheduled times. |
| `TTC_TRIP_UPDATES_URL` | `https://bustime.ttc.ca/gtfsrt/trips` | GTFS-RT TripUpdates feed. |
| `TTC_GTFS_URL`         | (auto)             | Static GTFS zip. It must be the BusTime schedule ("Surface Routes and Schedules for BusTime"), because the main "TTC Routes and Schedules" zip uses different stop and trip ids from the feed. If unset, the URL is looked up in Toronto Open Data's catalogue. That lookup keeps working when the TTC republishes the zip under a new URL. |

`GOOGLE_API_KEY`, `HOME_ADDRESS` and `WORK_ADDRESS` are read on each request. The other settings are read once at startup.

### Live data

With `TTC_LIVE` on (the default), the service does the following:

- It downloads the TTC's BusTime static GTFS (about 65 MB) at startup and again once a day. A failed download is retried after 10 minutes. The parsed schedule takes about 65 MB of memory.
- While requests are coming in, it fetches the real-time feed at most once every 20 seconds.
- It ignores predictions older than 3 minutes.

Live data only improves the schedule-based answer. If live data is missing, stale or broken, the service answers from the schedule. The same happens until the first schedule download finishes.

## Home Assistant

Here is an example [RESTful sensor](https://www.home-assistant.io/integrations/rest/) for a 9:00 AM arrival:

```yaml
rest:
  - resource_template: >-
      http://YOUR_HOST:3000/commute?arrive={{ as_timestamp(today_at('09:00')) | int }}
    scan_interval: 60
    sensor:
      - name: Leave for work in
        unit_of_measurement: min
        value_template: "{{ value_json.leaveInMin }}"
        availability: "{{ value_json.ok }}"
        json_attributes:
          - summary
          - route
          - leaveAtISO
          - arriveAtISO
          - live
          - error
```

Frequent polling is cheap. Requests within the 3-minute cache window don't call Google, and concurrent requests for the same trip share one lookup.

## Development

```sh
npm test             # runs test.js with node:test; no network or API key needed
npm run check:live   # checks live matching against the TTC's real data (downloads ~65 MB)
```

`check:live` confirms the feed and the schedule share stop ids, runs a sample of real rides through live matching, and lists the next live 63 buses from Ossington & Queen. It exits non-zero if live matching looks broken. Run it if `live` stays `false` when it shouldn't, or after the TTC changes its data. Pass the path of a saved schedule zip to skip the download.

| File | Purpose |
|------|---------|
| [src/index.js](src/index.js) | Entry point: starts the server, warms the live source and handles SIGTERM. |
| [src/server.js](src/server.js) | HTTP routing, plan caching, request coalescing and the `leaveInMin` countdown. |
| [src/commute.js](src/commute.js) | `planCommute` (Google lookups and transfer repair) and `chooseCommute` (live re-timing and picking a route). |
| [src/route-analysis.js](src/route-analysis.js) | Pure functions over Routes API steps: transfer gaps, summaries, splicing, live re-timing and deduplication. |
| [src/google.js](src/google.js) | Routes API client with a timeout and a single retry. |
| [src/live.js](src/live.js) | Fetches and refreshes the TTC feeds and matches Google rides to tracked vehicles. |
| [src/gtfs-rt.js](src/gtfs-rt.js) | Minimal GTFS-Realtime TripUpdates protobuf decoder. |
| [src/gtfs-static.js](src/gtfs-static.js) | Minimal zip and CSV reader for `routes.txt` and `stops.txt`, and a streaming reader for `stop_times.txt`. |
| [scripts/check-live.js](scripts/check-live.js) | `npm run check:live`: live matching against real TTC data. |
| [src/config.js](src/config.js) | Environment variables and waypoint parsing. |

### Releases

The image version is `MAJOR.MINOR` from [VERSION](VERSION), followed by the CI run number (for example `1.0.42`). Each merge to `main` publishes the tags `1.0.42`, `1.0`, `latest` and the short commit SHA. To bump the version, edit `VERSION`. Pull requests run the tests, check the `VERSION` format and confirm the image builds.
