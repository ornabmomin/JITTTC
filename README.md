# JITTTC

A small HTTP service that tells you the **latest you can leave** and still reach your destination on time by TTC (Toronto transit).

You give it an arrival deadline. It asks the Google Routes API for transit options and drops any route whose transfers are too tight to make. When live data is available, it re-times bus and streetcar rides with the TTC's real-time predictions and subway rides with its next-train times, skips ghost buses that no vehicle is running, and allows for subway delays and closures in the TTC's service alerts. It returns the route that lets you leave last, plus a `leaveInMin` countdown. It was built to be polled by Home Assistant, but any HTTP client works.

Once you're on your way, it can also follow the trip and keep a live ETA, for example to announce on a speaker at home when you'll arrive. You don't have to say which route you're taking: it works that out from your phone's location. See [Trips in progress](#trips-in-progress).

- No npm dependencies. It uses only the Node standard library, including its own small GTFS-RT protobuf decoder and zip reader.
- Requires Node 24 or later.

## How it works

1. **Plan (Google Routes API).** The service requests transit routes that arrive by your deadline minus `ARRIVAL_BUFFER_MIN`. It falls back to the hard deadline if nothing fits.
2. **Repair tight transfers.** Google's itineraries sometimes leave seconds to change vehicles. Any transfer shorter than `MIN_TRANSFER_MIN` is repaired in one of two ways:
   - **backward:** re-plan the trip to that stop so you arrive earlier, which means leaving earlier.
   - **forward:** keep the first part of the trip and catch a later connection, which means arriving later.

   A repaired route is kept only if it could still be the winner.
3. **Re-time with live data (optional).** Each bus and streetcar ride departing within `LIVE_HORIZON_MIN` is matched to vehicles in the TTC's GTFS-Realtime feed, using stop positions from the TTC's BusTime schedule. Google's branch names (`63B`) are matched to the TTC's route numbers (`63`). The feed only predicts about 30 minutes ahead and leaves out each trip's last stop. When your stop isn't in the feed, the arrival time is estimated from the trip's schedule instead. When the bus you'd board ends its trip before your stop, as most northbound 63s do at Ossington Station, the ride continues on the first tracked bus on the same route that leaves that stop at least 2 minutes after you get there and goes on to your stop. The leg then says where to change. Subway and light rail rides (Lines 1, 2, 4, 5 and 6) are timed by the TTC's next-train times instead; see [Subway next-train times](#subway-next-train-times). Rides that neither source covers keep their scheduled times. The route is then worked backward from the deadline, catching the latest tracked vehicle that still makes each connection.

   Predictions are checked against the TTC's vehicle positions. A trip predicted partway along its route, with no bus reporting on it or on the trip before it in the same block, is a "ghost bus" and isn't used. Neither is a trip whose bus hasn't reported for 10 minutes. A trip that hasn't started yet is kept, because its bus may still be on its way from the garage.
4. **Apply service alerts (optional, with live data).** The TTC's service alerts are read for the lines on each route. They are applied before step 3.
   - **Subway delay.** A delay on a stretch you ride makes that ride take longer, by the minutes the alert gives, or `ALERT_DELAY_MIN` if it gives none. This doesn't apply when next-train times cover the ride, because the gaps between trains already show the delay. The rides before it move earlier to match, so you leave earlier. Step 3 then finds real vehicles for those earlier rides where it can.
   - **Subway closure.** A closure on a stretch you ride ("No service between…", "Bypass… at" the station where you get on or off) marks the route `disrupted`.
   - **Bus and streetcar alerts** (detours, for example) are passed on but don't change any times, because the live predictions already reflect them.

   For Lines 1, 2 and 4, the service knows the order of the stations, so it can tell whether the alert's stretch of line and direction are yours. On other lines, a closure on named stations is passed on but doesn't mark the route disrupted, while a delay is still applied.
5. **Choose.** The service picks the route that leaves latest and still meets the arrival buffer. If no route meets the buffer, it picks from routes that meet the hard deadline. Ties go to the earlier arrival. A `disrupted` route is chosen only if every route is disrupted.

The Google plan is cached for 3 minutes, and failed lookups are cached for 30 seconds. Steps 3 to 5 run again on every request. That keeps the countdown current, drops routes that have already left, and keeps live predictions fresh without extra billed Google calls.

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
      "scheduledDepartISO": "2026-11-27T13:36:00.000Z",
      "occupancy": "few_seats_available"
    }
  ],
  "live": true,
  "summary": "Take 505 from Dundas St West at Ossington Ave at 8:38 AM, then 2 from Dundas West Station at 8:47 AM. Arrive 8:55 AM.",
  "arrivalBufferMet": true,
  "disrupted": false,
  "alerts": [],
  "alternatives": [
    { "route": "29 → 2", "leaveAtISO": "…", "arriveAtISO": "…" }
  ],
  "leaveInMin": 12
}
```

- `leaveAtISO` already includes the walk to the first stop and `DOOR_CUSHION_MIN`.
- `live` is `true` when at least one leg was re-timed from real-time predictions. Those legs also include `scheduledDepartISO`.
- A live leg can also include `change: { at, departISO }`. This means the bus you board ends its trip at `at`, and you continue on another bus on the same line, leaving at `departISO`. The `summary` says so too.
- A live leg can include `occupancy`, the TTC's report of how full that bus is: `empty`, `many_seats_available`, `few_seats_available`, `standing_room_only`, `crushed_standing_room_only`, `full` or `not_accepting_passengers`. It's given only when a bus is already on that trip. It's for information and doesn't affect the choice of route.
- `arrivalBufferMet` is `false` when no route arrives `ARRIVAL_BUFFER_MIN` early, so the chosen route only meets the hard deadline.
- `alerts` lists the service alerts about the chosen route's lines, as `{ id, line, effect, text }`. `effect` is `delay`, `closure`, `detour` or `other`, and `text` is the TTC's wording. The legs they concern have them too. The `summary` ends with their text.
- A subway leg delayed by an alert has `delayMin` and `scheduledDepartISO`. Rides before it that moved earlier have `scheduledDepartISO` too.
- `disrupted` is `true` when an alert closes part of the subway you'd ride, and no undisrupted route was left to choose.
- `alternatives` lists up to three runner-up routes.

**Errors** return **HTTP 200** with `ok: false`, so Home Assistant can still read the body:

```json
{ "ok": false, "error": "too late: every viable route leaves before now" }
```

Other errors include `no viable route found` and `missing or invalid ?arrive=`. A missing `GOOGLE_API_KEY` or a Routes API failure also returns its message here. HTTP 500 is used only for unexpected exceptions.

### Trips in progress

These endpoints follow a trip you've already started and keep an ETA for it. Home Assistant starts the trip, sends your phone's location on each poll, and reads the ETA back.

**How it works out your route.** When the trip starts, the service asks Google once for every reasonable route from where you are, and follows all of them. Each location update is checked against each route's path. A route you're more than 200 m from (plus the location's accuracy) is dropped. Until only one is left, the response gives a range (`etaEarliestISO` to `etaLatestISO`). If your location fits none of them, because you took something Google didn't suggest, the trip is re-planned from where you are (at most every 2 minutes, and 6 times per trip).

**Between location updates.** iOS sends a location only every few minutes. In between, the service assumes you're following the plan: walking at Google's pace, then catching the first vehicle once you're at the stop. Bus and streetcar times come from the TTC's live predictions. Each poll records which vehicles are due at the stops you might board at, so once a bus leaves, the service keeps following that bus's predictions to your stop. When a location update shows you on board, it works out which bus you're on from where you are and when. Subway rides use the schedule.

Trips are kept in memory, so restarting the service ends them. A trip also ends 15 minutes after you arrive, or 4 hours after it started.

#### `POST /trip/start`

| Parameter     | Required | Description |
|---------------|----------|-------------|
| `at`          | yes      | Where you are: `lat,lng`, or an address. |
| `destination` | no*      | An address, or `lat,lng`. Defaults to `HOME_ADDRESS`. |
| `id`          | no       | Names the trip, if more than one person uses the service. Defaults to `default`. |

Starting a trip replaces any trip in progress with the same `id`. It makes one Google call. It returns the same response as `GET /trip`.

#### `GET /trip`

| Parameter  | Required | Description |
|------------|----------|-------------|
| `at`       | no       | Your latest location, as `lat,lng`. Anything else (Home Assistant sends `None,None` when it has no location) is ignored. |
| `accuracy` | no       | The location's accuracy in metres. |
| `fixAt`    | no       | When the location was taken: epoch seconds, epoch milliseconds or ISO 8601. Defaults to now. A location that isn't newer than the last one is ignored. |
| `id`       | no       | As for `/trip/start`. |

Polling is cheap: it doesn't call Google unless your location fits none of the routes.

With no trip in progress, it returns `{ "ok": true, "active": false }`. Otherwise:

```json
{
  "ok": true,
  "active": true,
  "id": "default",
  "startedISO": "2026-11-27T22:01:00.000Z",
  "lastFixISO": "2026-11-27T22:09:30.000Z",
  "arrived": false,
  "etaISO": "2026-11-27T22:31:00.000Z",
  "etaEarliestISO": "2026-11-27T22:31:00.000Z",
  "etaLatestISO": "2026-11-27T22:31:00.000Z",
  "etaInMin": 21,
  "resolved": true,
  "route": "505 → 2",
  "stage": "riding",
  "status": "On the 505 to Dundas West Station",
  "live": true,
  "legs": [
    {
      "line": "505",
      "vehicle": "TRAM",
      "headsign": "West - 505 Dundas towards Dundas West Station",
      "from": "Dundas St West at Bathurst St",
      "to": "Dundas West Station",
      "departISO": "2026-11-27T22:05:00.000Z",
      "arriveISO": "2026-11-27T22:19:00.000Z",
      "live": true
    }
  ],
  "routes": [
    { "route": "505 → 2", "etaISO": "2026-11-27T22:31:00.000Z", "stage": "riding", "status": "On the 505 to Dundas West Station" }
  ],
  "offRoute": false,
  "summary": "On the 505 to Dundas West Station. Arriving about 5:31 PM.",
  "announcement": "On the 505 to Dundas West Station. Arriving about 5:31 PM.",
  "announcementId": 2
}
```

- `etaISO` and `route` are for the likeliest route: of those that fit your last location best, the quickest. `routes` lists every route still possible, quickest first.
- `resolved` is `true` once only one route is left.
- `stage` is `walking`, `waiting`, `riding` or `arrived`. `status` says the same thing in words.
- `legs` lists the rides still to come on the likeliest route, including the one you're on. A leg can include `change`, `occupancy`, `alerts` and `delayMin`, as in `/commute`. A subway delay from an alert is added to the ETA.
- `alerts` lists the service alerts about the rides still to come on the likeliest route, as in `/commute`.
- While you're walking to or waiting at a subway station, the ETA uses the next trains from the next-train times. Once you're aboard, the ride is assumed to take its scheduled time, because trains can't be followed.
- On a bus or streetcar, your location is matched to the bus that was there at the time, using the TTC's vehicle positions from the last 15 minutes. That bus's predictions then give the ETA. When no bus was close enough, the bus is worked out from the predicted times instead.
- `arrived` becomes `true` when a location is within 150 m of the destination.
- `offRoute` is `true` when your last location fit none of the routes and the service couldn't re-plan yet.
- `announcement` is a sentence worth saying out loud, and `announcementId` goes up by one each time it changes. A new one is made when the trip starts, when the route becomes known, when the ETA moves by `ANNOUNCE_SHIFT_MIN` or more, once when you're `ANNOUNCE_SOON_MIN` away, and when you arrive. A service alert about the rides still to come is announced once, either added to one of those announcements or on its own as "Service alert. Arriving about…", followed by the TTC's text.

#### `POST /trip/end`

Ends the trip. Returns `{ "ok": true, "active": false }`.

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
| `ANNOUNCE_SHIFT_MIN`   | `5`                | For trips in progress: make a new announcement when the ETA moves by this much. |
| `ANNOUNCE_SOON_MIN`    | `5`                | For trips in progress: announce once when you're this many minutes away. |
| `TTC_LIVE`             | on                 | `0` turns off real-time re-timing and uses the schedule only. |
| `LIVE_HORIZON_MIN`     | `30`               | Rides departing further out than this keep their scheduled times. |
| `TTC_TRIP_UPDATES_URL` | `https://bustime.ttc.ca/gtfsrt/trips` | GTFS-RT TripUpdates feed. |
| `TTC_VEHICLES_URL`     | `https://bustime.ttc.ca/gtfsrt/vehicles` | GTFS-RT VehiclePositions feed. |
| `TTC_ALERTS_URL`       | `https://bustime.ttc.ca/gtfsrt/alerts` | GTFS-RT Alerts feed. |
| `ALERT_DELAY_MIN`      | `5`                | Subway delay to assume when an alert reports delays without saying how long. |
| `NTAS`                 | on                 | `0` turns off subway next-train times. They're also off when `TTC_LIVE=0`. |
| `NTAS_URL`             | `https://ntas.ttc.ca/api/ntas/get-next-train-time/` | Next-train endpoint. The platform code is appended. |
| `TTC_GTFS_URL`         | (auto)             | Static GTFS zip. It must be the BusTime schedule ("Surface Routes and Schedules for BusTime"), because the main "TTC Routes and Schedules" zip uses different stop and trip ids from the feed. If unset, the URL is looked up in Toronto Open Data's catalogue. That lookup keeps working when the TTC republishes the zip under a new URL. |

`GOOGLE_API_KEY`, `HOME_ADDRESS` and `WORK_ADDRESS` are read on each request. The other settings are read once at startup.

### Live data

With `TTC_LIVE` on (the default), the service does the following:

- It downloads the TTC's BusTime static GTFS (about 65 MB) at startup and again once a day. A failed download is retried after 10 minutes. The parsed schedule takes about 65 MB of memory.
- While requests are coming in, it fetches the predictions and vehicle positions at most once every 20 seconds, and the service alerts at most once a minute.
- It ignores predictions and vehicle positions older than 3 minutes, and alerts it hasn't been able to refresh for 10 minutes.

- For each subway station on the routes being considered, with a ride leaving within `LIVE_HORIZON_MIN`, it asks for that station's platforms' next-train times at most once every 20 seconds, and ignores times older than 2 minutes.

Live data only improves the schedule-based answer. If live data is missing, stale or broken, the service answers from the schedule. The same happens until the first schedule download finishes. Each feed fails separately: without vehicle positions, every prediction is trusted, without alerts, none are applied, and without next-train times, subway rides keep their scheduled times. Alerts and next-train times don't need the schedule download, so they apply from the first request.

### Subway next-train times

Subway times come from the TTC's Next Train Arrival System (NTAS), the service behind the "next train" times on the TTC website. It isn't documented or officially supported. It could change or disappear without notice, as its predecessor at `api.ttc.ca` did. If it stops answering, subway rides simply go back to their scheduled times. `NTAS=0` turns it off.

- NTAS is asked about one platform at a time, by a platform code. No published dataset has these codes, so [src/ntas-stations.js](src/ntas-stations.js) lists each station's codes. The table is built from the TTC website's station list by `npm run update:ntas-stations`. Run that when a station opens or is renamed, and check the diff.
- Each answer gives the next three or four trains in whole minutes, about 15 to 20 minutes ahead, and where they're heading ("Southbound to Finch via Union"). Your platform is the one whose trains go past where you get off. This also leaves out trains that turn back before your stop. On Lines 5 and 6, whose stations the service doesn't have in order, the direction word ("Eastbound") is matched to the direction of your ride instead.
- Trains have no ids, so a train can't be followed to your stop. The ride takes as long as Google's schedule says.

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
          - disrupted
          - alerts
          - error
```

Frequent polling is cheap. Requests within the 3-minute cache window don't call Google, and concurrent requests for the same trip share one lookup.

### Announcing your ETA on a speaker

This setup starts a trip when you leave work or tap a button, sends your phone's location with every poll, and announces updates on a speaker. Replace `device_tracker.YOUR_PHONE`, `notify.mobile_app_YOUR_PHONE`, `zone.work`, `tts.YOUR_TTS` and `media_player.YOUR_SPEAKER` with your own entities, and `YOUR_HOST` with the service's address.

```yaml
rest_command:
  trip_start:
    # destination is optional: without it, the trip goes to HOME_ADDRESS.
    url: >-
      http://YOUR_HOST:3000/trip/start?at={{ state_attr('device_tracker.YOUR_PHONE', 'latitude') }},{{ state_attr('device_tracker.YOUR_PHONE', 'longitude') }}&destination={{ destination | default('') | urlencode }}
    method: post
  trip_end:
    url: http://YOUR_HOST:3000/trip/end
    method: post

rest:
  - resource_template: >-
      http://YOUR_HOST:3000/trip?at={{ state_attr('device_tracker.YOUR_PHONE', 'latitude') }},{{ state_attr('device_tracker.YOUR_PHONE', 'longitude') }}&accuracy={{ state_attr('device_tracker.YOUR_PHONE', 'gps_accuracy') | int(0) }}&fixAt={{ as_timestamp(states.device_tracker.YOUR_PHONE.last_updated) | int }}
    scan_interval: 60
    sensor:
      - name: Trip ETA
        unique_id: jitttc_trip_eta
        unit_of_measurement: min
        value_template: "{{ value_json.etaInMin if value_json.active else none }}"
        json_attributes:
          - active
          - etaISO
          - etaEarliestISO
          - etaLatestISO
          - route
          - status
          - summary
          - announcement
          - announcementId

script:
  start_trip:
    alias: Start trip
    fields:
      destination:
        description: Where to. Leave empty for home.
    sequence:
      - action: rest_command.trip_start
        data:
          destination: "{{ destination | default('') }}"

automation:
  - alias: Start the trip home when leaving work
    triggers:
      - trigger: zone
        entity_id: device_tracker.YOUR_PHONE
        zone: zone.work
        event: leave
    conditions:
      - condition: time
        weekday: [mon, tue, wed, thu, fri]
    actions:
      - action: rest_command.trip_start

  - alias: End the trip on getting home
    triggers:
      - trigger: zone
        entity_id: device_tracker.YOUR_PHONE
        zone: zone.home
        event: enter
    actions:
      - action: rest_command.trip_end

  - alias: Announce trip updates
    triggers:
      - trigger: state
        entity_id: sensor.trip_eta
        attribute: announcementId
    conditions:
      # Skip the sensor's first reading after Home Assistant starts.
      - "{{ trigger.from_state is not none and trigger.from_state.state != 'unavailable' }}"
      - "{{ trigger.to_state.attributes.announcementId is not none }}"
    actions:
      - action: tts.speak
        target:
          entity_id: tts.YOUR_TTS
        data:
          media_player_entity_id: media_player.YOUR_SPEAKER
          message: "{{ trigger.to_state.attributes.announcement }}"

  # Optional. iOS sends a location only every few minutes; this asks for
  # more while a trip is in progress, though iOS may not always comply.
  - alias: Ask for locations during a trip
    triggers:
      - trigger: time_pattern
        minutes: "/2"
    conditions:
      - condition: state
        entity_id: sensor.trip_eta
        attribute: active
        state: true
    actions:
      - action: notify.mobile_app_YOUR_PHONE
        data:
          message: request_location_update
```

To start a trip by hand, run the `start_trip` script from a dashboard button, the iOS app's widgets, or an iOS Shortcut. Pass `destination` to go somewhere other than home.

The speaker announces "Arrived." when you're within 150 m of the destination. On trips home, entering the Home zone may end the trip first, in which case it says nothing.

## Development

```sh
npm test             # runs test.js with node:test; no network or API key needed
npm run check:live   # checks live matching against the TTC's real data (downloads ~65 MB)
npm run update:ntas-stations   # rebuilds the subway platform codes from the TTC website
```

`check:live` confirms the feed and the schedule share stop ids, runs a sample of real rides through live matching, lists the next live 63 buses from Ossington & Queen, checks that vehicle positions are on predicted trips and counts the ghost buses, lists the current service alerts as the service reads them, and gets next-train times for sample subway rides. It exits non-zero if live matching looks broken. Run it if `live` stays `false` when it shouldn't, or after the TTC changes its data. Pass the path of a saved schedule zip to skip the download.

| File | Purpose |
|------|---------|
| [src/index.js](src/index.js) | Entry point: starts the server, warms the live source and handles SIGTERM. |
| [src/server.js](src/server.js) | HTTP routing, plan caching, request coalescing, the `leaveInMin` countdown, and the `/trip` endpoints. |
| [src/commute.js](src/commute.js) | `planCommute` (Google lookups and transfer repair) and `chooseCommute` (service alerts, live re-timing and picking a route). |
| [src/trip.js](src/trip.js) | Trips in progress: following several possible routes, placing each location on them, and the live ETA and announcements. |
| [src/geo.js](src/geo.js) | Distances, Google's encoded polylines, and placing a point on a path. |
| [src/route-analysis.js](src/route-analysis.js) | Pure functions over Routes API steps: transfer gaps, summaries, splicing, live re-timing and deduplication. |
| [src/google.js](src/google.js) | Routes API client with a timeout and a single retry. |
| [src/live.js](src/live.js) | Fetches and refreshes the TTC feeds, matches Google rides to tracked vehicles, drops ghost buses, follows a vehicle you're on, and places a location on the bus that was there. |
| [src/ntas.js](src/ntas.js) | Subway next-train times: fetching and caching each platform, and choosing the platform that serves a ride. |
| [src/ntas-stations.js](src/ntas-stations.js) | Generated: each subway station's NTAS platform codes. |
| [src/subway.js](src/subway.js) | Subway station names, station order on Lines 1, 2 and 4, and directions, shared by alerts and next-train times. |
| [src/alerts.js](src/alerts.js) | Reads the TTC's service alerts (from their text) and applies them to rides: subway delays, closures, and which stretch and direction they cover. |
| [src/gtfs-rt.js](src/gtfs-rt.js) | Minimal GTFS-Realtime decoder for TripUpdates, VehiclePositions and Alerts. |
| [src/gtfs-static.js](src/gtfs-static.js) | Minimal zip and CSV reader for `routes.txt` and `stops.txt`, and streaming readers for `stop_times.txt` and `trips.txt` (blocks). |
| [scripts/check-live.js](scripts/check-live.js) | `npm run check:live`: live matching against real TTC data. |
| [scripts/update-ntas-stations.js](scripts/update-ntas-stations.js) | `npm run update:ntas-stations`: rebuilds `src/ntas-stations.js`. |
| [src/config.js](src/config.js) | Environment variables and waypoint parsing. |

### Releases

The image version is `MAJOR.MINOR` from [VERSION](VERSION), followed by the CI run number (for example `1.0.42`). Each merge to `main` publishes the tags `1.0.42`, `1.0`, `latest` and the short commit SHA. To bump the version, edit `VERSION`. Pull requests run the tests, check the `VERSION` format and confirm the image builds.
