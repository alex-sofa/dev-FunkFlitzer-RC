# AndroidPilot_Cockpit: web frontend (lobby, cockpit, splitscreen)

Static files in `public/` (served by the [Relay](../Relay/README.md)), the logic tests in `test/` (`npm test`), and the design studies in `design/`.
Layout of this folder: `public/` (pages, scripts, `lobby-map.svg`, `media/` with the music, the start fanfare and the car model), `test/`, `design/`.

## Lobby, cockpit, splitscreen

The relay serves three pages from `AndroidPilot_Cockpit/public/` (this folder, `public/`):

| Page | Purpose |
|---|---|
| `index.html` (open `/`) | **Lounge**: choose a mode, see which cars are online, music player |
| `cockpit.html` | one car, full screen (the page described below) |
| `split.html` | 2-4 cars on one screen, one player per car |
| `view.html` | **VIEW**: watch every Wi-Fi camera car, every WebRTC car whose stream the relay copies (PiStreamer, see [Relay/README.md](../Relay/README.md) "Media forwarder") and track camera of the lobby, no control (button **VIEW** in the lounge) |

* **Online:** the lobby asks the relay (`GET /api/rooms?lobby=...&password=...`) which cars exist. A car is a room that has a sender (the phone) and whose name does
  not end in `-rear`; it is **free** while nobody receives from it. "Drive the next free car" opens the cockpit of the first free car (natural order
  car1, car2, car10) with control on and, if `<car>-rear` is online, with its rear view. If every car is taken the lobby waits and connects as soon as one frees up.
  If someone was faster, the relay refuses the second receiver ("receiver already connected"): the cockpit says so and returns to the lobby, which tries the next car.
* **Splitscreen:** 2, 3 or 4 players. The views get the free cars first; missing cars show "waiting for sender" and connect when a phone appears in
  that room. Player 1 can use the keyboard (WASD/arrows, Enter arm, Space stop) or gamepad 1, players 2-4 use gamepad 2-4 (one button press makes the
  browser see a pad). A arms, B stops, triggers drive. **F** fills/fits the pictures, **H** help. Control starts on, every car still has to be armed.
* **Split screen in the cockpit and the VIEW page:** the cockpit shows every Wi-Fi camera car (ESPPilot), every WebRTC car with the relay's media forwarder (PiStreamer: its one stream is copied by the relay, the car's Wi-Fi traffic does not grow with the number of viewers) and every track camera of the lobby, not only the own car. Phone cars (peer to peer) are not shown.
  Default is **2x2** equally sized tiles (two cameras sit side by side); the own car has a **red frame** and the tag "YOU". Key **V** (or the "Layout" button) switches to **1 + 3**: one large
  picture (80 % of the width) and the others as thumbnails in a column on the right (20 %); a click on a tile makes it the large one. The choice is remembered (`?layout=grid|focus` forces it).
  The other cars are received as **spectators** (relay role `viewer`): no control, no driver slot, and a reduced frame rate for small tiles (12 fps in a crowded grid, 6 fps for thumbnails, the large tile and your own car at full rate; every JPEG stands alone, so the relay thins the frames without transcoding).
  A Wi-Fi camera streams while anyone watches, driver or spectator. Phone cars (WebRTC) are not in the split screen yet. The cars and cameras are looked up every 3 s (`GET /api/rooms`, `/api/tracks`); tiles appear and disappear by themselves.
  The **VIEW** page (`view.html`) is the same screen without an own car and without any control.
* **ENTER to ARM:** while the car is linked and disarmed the cockpit shows a big green **ENTER to ARM** button in the middle (Enter, gamepad A or a click arms; it disappears while armed).
* **Phone / tablet cockpit:** on a touch screen (or with `?touch=1`) the cockpit switches to a compact layout with an on-screen **joystick** (up / down = throttle, left / right = steering; `touchpad.js`), **BOOST** (hold), **LIGHTS** and **STOP** buttons, a big **TAP to ARM** button, ? (help) and full-screen buttons; the panels are hidden. The stick is analog: full deflection is 75 % throttle, BOOST lifts it to 100 %. `?stick=right` moves the stick to the right side. The help popup does not open by itself on a touch screen, scrolls if it is too tall and closes with the large x or a tap outside. The screen is kept awake while driving (secure context only). Test: `test/test-touchpad.js`.
* **Rooms limit:** the relay's `MAX_ROOMS` now defaults to 12 (cars plus rear-view phones). Change the start script of an already running relay and restart it.
* **Music:** the lobby plays a playlist (`PLAYLIST` in `index.html`: `media/Funk Flitzer.m4a`, then `media/lobby.m4a`, then it starts again; play/pause, volume
  and title in the small player at the bottom). The files are part of the repository; a missing file is skipped, and if none loads the player says so. The player shows title and artist and has a next-song button. The music starts when the page opens; if the browser blocks sound before the first
  click, touch or key press, it starts muted ("CLICK FOR SOUND") and the first gesture turns the sound on. A pause is remembered.
* **Show car:** a glossy red Ferrari 458 Italia turns slowly (one turn in 40 s) on the right of the lobby map (`car3d.js`, three.js r160 in `vendor/`,
  model and decoder in `media/models/` and `vendor/draco/`; all local, no CDN). The paint is a smooth clear coat lit by a studio of light panels (`studio()` in `car3d.js`), the rims are polished chrome, the windows are see-through glass and the floor shows a faint reflection (clipped to the floor with a stencil). Drag it with the mouse to spin it: it follows the pointer, and after the release the swing eases off like a spring (slight overshoot) back to the slow turn. It is decoration only: without WebGL or if a file is missing it is simply not
  shown. Hidden on narrow screens, paused while the tab is hidden; it turns also when the system has "reduce motion" on. **Credit:** the model is "Ferrari 458 Italia" by vicent091036
  from the three.js examples (three.js code: MIT). I could not verify the model's own license online (as far as I know Creative Commons Attribution): check it
  before publishing the site publicly; the credit line is shown under the car.
* **Lobbies and login:** a **lobby** is a named group of cars on the relay; cars and players only see and reach the cars of their own lobby. The standard lobby is
  `Default`, and it has **no password** (the relay owner can define more lobbies, each with an optional password: `LOBBIES` in the [Relay README](../Relay/README.md)).
  The first visit of a browser shows a **login popup**: user name, lobby (drop-down of the relay's lobbies, `GET /api/lobbies`) and an optional password. The choice is stored
  in the cookies `cockpit_lobby` and `cockpit_password` (one year) and the user name in the browser, and the button **LOBBY <name>** in the top bar opens the popup again to change
  lobby. If the relay refuses ("Password not accepted", "Lobby not found") the popup returns. `?lobby=...&password=...` in an address is still accepted and stored; without
  anything the relay's default lobby is used, so old links `/?room=car1` keep working. A car joins its lobby with `?lobby=<Lobby>&room=<car>` (phone app URL, ESPPilot `RELAY_LOBBY`).
* **Track cameras:** when a phone in the player's lobby runs in track camera mode, a **TRACK CAM** button appears (top left of the lobby page; in the cockpit and on the VIEW page the track cameras are tiles of the split screen).
  The window opens by itself when a camera appears (closing it with the x or the button keeps it closed until no camera is left); it has a drop-down of the lobby's cameras and the live picture (`trackview.js` decodes the H.264 frames with the browser's WebCodecs and draws them on a canvas;
  `trackui.js` is the widget). The picture is only received while the window is open. **WebCodecs needs a secure page: `https://` (or `localhost`).** Over plain `http://<lan-host>`
  the window says so instead of showing a picture, so use the HTTPS address (Caddy) for track cameras. The choice of camera is remembered.
* **Start fanfare:** cockpit and splitscreen play `media/start.mp3` once when they open, then stay silent. If the browser blocks sound before the
  page was used, it plays once with the first click, touch or key press. If the file is missing nothing plays.
* **Minimap** (bottom left of cockpit and splitscreen, key **M** hides it): every car with a GPS fix on a real map (OpenStreetMap tiles, darkened; needs
  internet in the browser). The cars you drive are amber, others are green (free) or red (in use). The view zooms to fit all cars. The positions come from the
  relay: a phone with the "Sensors" switch on also sends each fix over its signaling connection (`{type:'position', lat, lon, acc, spd, brg}`), the relay keeps the
  last one per room and lists it in `GET /api/rooms` (`pos`, with its age in seconds; dropped when the phone leaves). Anybody who can join the lobby can see these
  positions, like the video. Needs the new relay and app version.
* **Player names:** up to 5 characters (upper case letters, digits, space . _ -). Enter yours in the lobby (top bar, remembered in the browser); in a
  splitscreen every player has a field in the help popup at the start (slot 1 = the lobby name). The browser tells the relay when it connects (`join` with
  `name`, later `{type:'name', name}`); the relay keeps it per room and lists it as `player` in `/api/rooms` until the player leaves. Lobby pins and the legend show it.
* **Legend** next to the minimap: one row per car online (number, driver name or "free" / "in use" / "you", car name, speed when moving, dashed circle = no GPS fix);
  your cars first, in amber. It hides together with the map (key **M**).
* Old links `/?room=car1` open the cockpit directly (in the default lobby).
* **Look:** a black-and-white night map traced roughly from the Lake Constance shore (Hagnau, Immenstaad, Markdorf, Friedrichshafen: lake, B31/B33, L207, railway)
  in `lobby-map.svg`, with the cars as map pins (green free, red in use, grey no phone; amber = the next free car, with a dashed route from "YOU"),
  event cards at the bottom and the radio at the top right. Car n sits at map spot n (`ANCHORS` in `index.html`); the default slots car1-car4 always show,
  grey when no phone is connected. `/?demo=1` shows the page with made-up cars and needs no relay (a preview is in `design/lobby-preview.jpg`;
  the earlier design studies are in `design/mockups/`).

## Cockpit page

`cockpit.html` + `control.js` + `telemetry.js` + `link.js`, e.g. `/cockpit.html?room=car1`.

**Wi-Fi camera cars ([ESPPilot](../ESPPilot/README.md)):** when the relay announces `sender-info` kind `mjpeg`, `link.js` switches that car to JPEG frames:
`mjpeg.js` draws only the newest decoded frame on a canvas (in the cockpit and in every splitscreen view), and the signaling socket itself becomes the
"control channel" (an object that looks like an `RTCDataChannel` to `control.js`, so the same controller, arming rules, lights and inputs panel work).
The car's status line from the relay shows in the control panel; there is no telemetry channel, so GPS / g-force stay empty. `test/test-mjpeg.js` tests the frame helpers.

| Where | What |
|---|---|
| centre | main video (phone back camera) |
| top left | GPS coordinates (+ accuracy, speed, bearing, altitude, provider) and three accelerometer bars |
| top centre | rear-view mirror (second, small video track) |
| top right | latency timer (`&timer=1` or key **T**) |
| bottom left | car control status (see [AndroidPilot_Bridge/README.md](../AndroidPilot_Bridge/README.md)) |
| bottom right | connection stats (codec, fps, jitter buffer, decode, RTT) |
| popup at start | keys and gamepad help (on a touch screen: touch help, only on request via ?); close with ×, **Got it**, **Esc** or a tap outside, reopen with **H**, "don't show again" is remembered (`&help=1` forces it) |

Driving: **W/A/S/D** or arrow keys, **Enter** arms, **Space** stops, **L** or **X** lights (gamepad **X**; on a PlayStation pad that is Square), gamepad see the popup. There is no separate control on/off step: control is always on and
**arming** (Enter / pad A) is the one safety step before the car moves.

**Control inputs panel** (bottom centre, same width and style as the g-force panel): the state (armed / disarmed), steering and throttle in percent as bars around the centre
(left / reverse in amber) and lights on/off. It shows what is actually being sent, so it stays at 0 until the car is armed.

URL options: `room`, `lobby`, `password`, `timer=1`, `maxthr=40`, `help=1`, `rearflip=1`.

## Phone app switches (all off by default, apply on next Start)

| Switch | Adds to the connection |
|---|---|
| Remote control (USB) | data channel `control` (browser → app) and the USB serial link |
| Sensors (accel + GPS) | data channel `telemetry` (app → browser); asks for location permission |
| Rear-view camera | second video track `rear0` (stream id `rear`) |

With all three off the SDP is the same as in the frozen baseline.

## Sensors

JSON text messages on the unordered, unreliable `telemetry` channel:

```
{"a":[lateral,vertical,longitudinal]}      about 20 per second, m/s², gravity included
{"g":{"lat":..,"lon":..,"alt":..,"acc":..,"spd":..,"brg":..,"prov":"gps"}}      one per location fix
```

Axes assume the phone is mounted **landscape with the back camera looking forward** (screen facing the rear):
lateral + = right, vertical + = up (about 1 g at rest), forward + = forward. The display rotation is applied, so either
landscape direction works. Bars are full at ±2 g. Indoors only the network provider (`prov: network`) answers, outdoors
the GPS provider gives the accurate fix.

## Rear-view camera

The phone's **front (selfie) camera** looks backwards when the back camera looks forward. It is sent as a second video
track at 320x240, at most 5 fps (frames are dropped before encoding), about 300 kbit/s maximum, coded as **VP8** so it never competes
with the hardware H.264 encoder of the main picture. libwebrtc mirrors front-camera frames, which is what a rear-view
mirror shows; if left and right look wrong add `&rearflip=1`.

**Device caveat:** this needs a phone that can open the front and back camera at the same time. The Huawei **nova 5T
cannot** (camera service error "too many other open camera devices", in every camera mode, not only high-speed); other
phones, especially newer ones, should be able to, but that is untested. When the second camera cannot start, the app
shows `rear  error: ...` in its debug panel, sends no rear track (so the Cockpit shows no mirror, not a black one), and the
main picture continues.

**Rear view from a second phone (works on any phone):** run the app on a second phone in its own room, mounted looking
backwards (switches off except what you need), e.g. `ws://<relay>:8080/?lobby=Default&room=car1-rear`, and open the Cockpit with
`&rear=car1-rear`. The Cockpit then holds a second connection to that room and shows its picture in the mirror, flipped
like a real mirror (a back camera is not mirrored; `&rearflip=0` turns the flip off). The status of that connection
appears under the stats at the bottom right. The relay allows 4 rooms by default, so the car and its rear phone use two of them.
