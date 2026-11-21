# Relay: signaling server and web host

One small Node process (only dependency: `ws`, Node 20/22 LTS). Video never passes through it; it carries the few signaling
messages that set up the WebRTC connection between phone and browser, keeps track of who is in which room, and serves the web
frontend from [`../AndroidPilot_Cockpit/public`](../AndroidPilot_Cockpit/README.md) (override with `PUBLIC_DIR`).

```
Relay/
├── server.js     the relay (WebSocket signaling, GET /api/rooms, static files with Range support)
├── test.js       tests: rooms, lobbies and passwords, TURN credentials, API, positions, player names, static serving
├── test-mjpeg.js tests: Wi-Fi camera senders (JPEG frames, control frames, status, backpressure)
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

## HTTP

`GET /api/lobbies` (no login) -> `{default, lobbies: [{name, protected}]}` for the drop-down; `GET /api/rooms?lobby=<Lobby>&password=...` -> `{rooms: [{room, sender, receiver, player, pos}], maxRooms}`; `pos` is the last GPS fix
(`lat, lon, acc, spd, brg, age` in seconds) or `null`. The lobby uses it to find free cars, the minimap to draw all cars.
Everything else is the static web frontend.
