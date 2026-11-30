# Relay: signaling server and web host

One small Node process (only dependency: `ws`, Node 20/22 LTS). Video never passes through it; it carries the few signaling
messages that set up the WebRTC connection between phone and browser, keeps track of who is in which room, and serves the web
frontend from [`../AndroidPilot_Cockpit/public`](../AndroidPilot_Cockpit/README.md) (override with `PUBLIC_DIR`).

```
Relay/
├── server.js     the relay (WebSocket signaling, GET /api/rooms, static files with Range support)
├── sfu.js        the media forwarder: copies the one WebRTC stream of a car to the driver and to every spectator (needs the npm package werift)
├── test.js       tests: rooms, lobbies and passwords, TURN credentials, API, positions, player names, static serving
├── test-mjpeg.js tests: Wi-Fi camera senders (JPEG frames, control frames, status, backpressure)
├── test-viewers.js tests: spectators of a Wi-Fi camera (fan-out, no control, frame rate, camera start / stop)
├── test-sfu.js   tests: the media forwarder (signaling, key frames, spectators, control channel bridge, watchers)
└── package.json
```

The folder `AndroidPilot_Cockpit` must sit next to `Relay` (that is how the repository is laid out and how it is deployed).

## Two kinds of car

A room's sender is either an **Android phone** (kind `webrtc`, the default: the relay only passes the signaling messages) or a **Wi-Fi camera**
such as [ESPPilot](../ESPPilot/README.md) (`{"type":"join","role":"sender","kind":"mjpeg"}`): then the video itself passes through the relay as
binary WebSocket messages, one JPEG frame each, and the browser's 6-byte control frames go back as binary messages (at most 64 bytes, anything bigger is
dropped). The browser is told with `{"type":"sender-info","kind":"mjpeg"}`; the sender gets `peer-joined` / `peer-left` as usual and starts / stops
streaming on them. A browser socket with more than 512 KB unsent data gets frames dropped instead of queued, so the delay cannot grow. `GET /api/rooms`
lists the `kind` of every car. A `{"type":"status","text":...}` message from the camera is forwarded to the browser for the cockpit's status line.
`node test-mjpeg.js` tests all of this.

**Spectators:** `{"type":"join","role":"viewer"}` joins a room as a viewer (up to `MAX_VIEWERS`, default 20, per room; only the lobby password applies). The camera's frames (WebSocket or UDP) go to the driver and to every viewer;
a viewer can send nothing to the car, does not take the receiver slot and may send `{"type":"rate","fps":N}` to receive at most N frames per second (0 = all; JPEGs stand alone, so the relay just skips frames).
The camera gets `peer-joined` when the first viewer or the driver arrives and `peer-left` only when the last of them is gone, so it streams while anyone watches. `GET /api/rooms` lists the `viewers` count. Used by the split screen of the cockpit and by `view.html`. `node test-viewers.js` tests it.

## Media forwarder: one stream from a WebRTC car, many viewers (`sfu.js`)

A WebRTC car normally has one peer-to-peer stream to its driver, so nobody else can watch it without the car sending more streams over its Wi-Fi. A car that joins with
`{"type":"join","role":"sender","sfu":true}` (PiStreamer and the Android app do) sends **one** stream to the relay instead, and the relay copies it:

```
car --(one WebRTC connection)--> relay --(one WebRTC connection per browser)--> driver    video main + rear, data channel "control"
                                                                            \--> viewers   video main only (view page, split screens)
```

* The relay is the car's "receiver": it tells the car at once to make its offer (`peer-joined`) and answers it. For every browser it makes an offer of its own, so the
  **cockpit needs no change**: the driver gets the same offer a phone would send (stream ids `main` and `rear`, data channel `control`); a viewer gets the main video only, no channel.
* RTP packets are copied as they are (no decoding, no encoding; payload type and SSRC rewritten, header extensions dropped). A browser starts at a key frame: the relay waits for
  the next one and asks the car (picture loss request), at most once per 700 ms however many browsers ask; lost packets on a browser's leg are repaired from the relay's own history
  (128 packets), not from the car.
* The data channels `control` (driver -> car control frames, car -> driver status text) and `telemetry` (phone -> driver sensor data) are bridged. Viewers never get a channel.
* Codecs: H.264 for the main camera; VP8 is accepted too, for the Android app's small rear-view picture. The relay answers each m-line with the codec the car lists first and copies packets in that codec.
* The car is told how many browsers watch, `{"type":"watchers","count":n}`; with 0 it can stop sending (PiStreamer and the Android app do: **a car nobody watches sends nothing**).
* `GET /api/rooms` lists such a car with `"sfu": true`; the view page and the split screens show these cars next to the Wi-Fi cameras (relay role `viewer`, which now also gets
  `iceServers` in `joined` and an `offer` from the relay). A car without `sfu` (an older app version) is unchanged: peer to peer, no spectators, and a spectator's signaling never reaches it.
* An older relay (or one without werift) ignores the flag: the car then works peer to peer as before.

Needs the npm package `werift` (pure TypeScript, MIT; a regular dependency, so `npm install` installs it: npm only warns that it declares Node 22, it works on Node 20; as an *optional* dependency npm would
skip it silently. The relay still runs without it, then without this feature). Environment: `SFU=off` switches it off, `SFU_PORT_RANGE=40000-40100` limits the UDP ports of the media connections (open them in a firewall), `SFU_HOST_ADDRESSES=1.2.3.4`
advertises extra addresses (a public IP). Resources: about 90 MB of memory and no measurable CPU for one car with two viewers (packets are only copied and re-encrypted). Not done: thinning the stream
per viewer (a weak viewer sees loss instead; temporal layers from the car would allow it), a key frame cache for faster joins, players outside the LAN (needs the UDP ports reachable). `node test-sfu.js` tests it, `node test-phone-offer.js` the answer to an offer shaped like the app's.

## Run and test

```bash
cd Relay
npm install
PORT=8080 npm start        # prints: signaling + receiver on http://0.0.0.0:8080, lobbies: Default (open), max 12 rooms per lobby, ...
npm test
```

Environment variables (`PORT`, `HOST`, `LOBBIES`, `MAX_ROOMS` (per lobby), `STUN_URLS`, `TURN_URLS`, `TURN_SECRET`, `TURN_TTL`, `PUBLIC_DIR`) and the
Windows / Ubuntu / systemd / Caddy / coturn setup are described in [Docs/SETUP.md](../Docs/SETUP.md).

## Rooms

Every car is one room (`?room=car1`), a rear-view phone another (`car1-rear`). A room holds one **sender** (the phone) and one
**receiver** (a browser). A room exists while somebody is in it; at most `MAX_ROOMS` (default 12) at once.

## Messages (JSON over WebSocket, `ws(s)://host/?lobby=<Lobby>&room=<name>[&password=<password>]`; the lobby defaults to `Default`)

| Direction | Message | Meaning |
|---|---|---|
| client -> relay | `{type:'join', role:'sender'\|'receiver', name?}` | join the room; receivers may give a player name (cleaned to at most 5 characters) |
| relay -> client | `{type:'joined', role, room, iceServers}` | STUN plus short-lived TURN credentials |
| relay -> client | `{type:'error', reason}` | `bad password`, `unknown lobby`, `bad room name`, `too many rooms`, `<role> already connected` |
| relay -> sender | `{type:'peer-joined'}` / both: `{type:'peer-left'}` | the other side arrived / left |
| both | `offer`, `answer`, `candidate` | relayed to the other side of the room |
| sender -> relay | `{type:'position', lat, lon, acc?, spd?, brg?}` | last GPS fix, stored per room (not relayed) |
| receiver -> relay | `{type:'name', name}` | change the player name |
| client -> relay | `{type:'join', role:'viewer'}` / `{type:'rate', fps}` | spectator of a Wi-Fi camera car or of a car with the media forwarder; frame rate limit for it (Wi-Fi cameras) |
| sender -> relay | `{type:'join', role:'sender', sfu:true}` | the car sends one stream to the relay, which copies it to everybody who watches (see "Media forwarder") |
| relay -> sender | `{type:'watchers', count}` | how many browsers watch (forwarder only); 0 = the car can stop sending |

## HTTP

`GET /api/lobbies` (no login) -> `{default, lobbies: [{name, protected}]}` for the drop-down; `GET /api/rooms?lobby=<Lobby>&password=...` -> `{rooms: [{room, sender, receiver, viewers, kind, player, pos}], maxRooms}`; `pos` is the last GPS fix
(`lat, lon, acc, spd, brg, age` in seconds) or `null`. The lobby uses it to find free cars, the minimap to draw all cars.
Everything else is the static web frontend.

## Track cameras (one stream, many viewers)

A phone that films the track instead of a car is a **track camera**: it sends **one** H.264 stream, and the relay forwards it to **every viewer** of its lobby.
No WebRTC and no server-side decoding: the relay only copies the frames.

* **Camera:** connects to `ws(s)://host/?lobby=<Lobby>&track=<Name>` (name: letters, digits, `_`, `-`, at most 32). **No password:** a track camera only has to name a lobby
  that exists (`unknown lobby` otherwise). One camera per name and lobby (`track camera already connected`), at most `MAX_TRACKS` (default 4) per lobby (`too many track cameras`).
* **Viewer:** `ws(s)://host/?lobby=<Lobby>&password=<password>&watch=<Name>`: the lobby's password applies as for everything else, and only the cameras of the viewer's own
  lobby can be watched (`no such track camera`). At most `MAX_VIEWERS` (default 20) per camera (`too many viewers`).
* **Frames** (binary messages, camera -> relay -> viewers): byte 0 = `1` for a key frame (SPS + PPS first) or `0` for a delta frame; bytes 1-8 = capture time in microseconds, unsigned
  big endian; the rest = one H.264 access unit in Annex B form. Frames over 512 KB or shorter than 10 bytes are ignored.
* **Text messages** (JSON): camera -> relay `{type:'info', width, height, fps}`; relay -> camera `{type:'joined'}` and `{type:'viewers', count}` (the app sends no frames while nobody watches);
  relay -> viewer `{type:'joined', name, lobby, width, height, fps}`, `{type:'track-left'}` (and the socket closes) when the camera leaves.
* **Late viewers** get the latest key frame at once. A viewer whose connection is backed up (more than 1 MB unsent) skips frames and resumes at the next key frame, so a slow viewer
  neither builds up delay nor slows the others.
* **List:** `GET /api/tracks?lobby=<Lobby>&password=...` -> `{tracks: [{name, viewers, width, height, fps, age}], maxViewers}`.
* Environment: `MAX_TRACKS` (per lobby, default 4), `MAX_VIEWERS` (per camera, default 20). Tests: `test-track.js`.
