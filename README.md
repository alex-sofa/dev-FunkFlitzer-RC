# AndroidPilot

Drive remote-controlled cars from a browser: a phone on the car streams its camera over WebRTC (hardware H.264, tuned for low
latency) and sends sensors, the browser shows the picture, GPS map and instruments and sends steering and throttle back through
the phone to an ESP8266 that drives the car's servo and ESC. (The Android app and its package are still called RemoteStream /
`com.example.remotestream`.)

## Folders: one per function

There are **two car variants and two separate ESP projects**: the phone variant (`AndroidPilot_Phone` + `AndroidPilot_Bridge`, a Wemos D1 mini
on the MJX Hyper Go) and the Wi-Fi-only variant (`ESPPilot`, an ESP32-S3 camera board on its own car). Both are driven from the same browser Cockpit
through the same Relay.

```
Android (phone variant)
  AndroidPilot_Phone/     Android app on the phone in the car (Kotlin, libwebrtc): camera, sensors, USB link to the bridge, USB debug tab
ESP firmware (two separate projects)
  AndroidPilot_Bridge/    Phone variant: ESP8266 (Wemos D1 mini; ESP32-S3 also builds), control frames over USB, drives servo, ESC and lights; Wi-Fi + OTA, web status and drive-test page
  ESPPilot/               Wi-Fi-only variant: one ESP32-S3 camera board on the car (JPEG over WebSocket, drives servo, brushed ESC, lights)
Browser and server
  AndroidPilot_Cockpit/   Web frontend served by the relay: lobby (music playlist, 3D show car), single cockpit, splitscreen, minimap (public/), tests, design studies
  Relay/                  Node signaling relay: rooms, TURN credentials, GPS positions, player names, Wi-Fi camera frames, serves the Cockpit
Common
  Shared/                 What the projects have in common: control frame definition and test vectors (protocol/), ESP library with the frame parser,
                          web updater and OTA script (esp/); see Shared/README.md
  Hardware_Docu/           Hardware documentation: the MJX Hyper Go of the phone variant (receiver interface, measurements, wiring diagram esp-wiring.svg) and the Amewi Drifter car
  Docs/                   Setup and deployment guide (host, coturn, Caddy), project notes
```

| Folder | State | Start here |
|---|---|---|
| `AndroidPilot_Phone` | Builds with the command-line SDK, runs on a Huawei nova 5T. Baseline path measured at about 250 ms glass-to-glass, the experimental high-speed path at about 110-120 ms | [README](AndroidPilot_Phone/README.md), [BASELINE](AndroidPilot_Phone/BASELINE.md) |
| `AndroidPilot_Bridge` | Runs on a D1 mini on the bench: USB link from the phone, Wi-Fi + OTA, web status and drive-test page (duty-cycle sliders); **not yet driven on the car** | [README](AndroidPilot_Bridge/README.md) (wiring, build, OTA, debug page) |
| `ESPPilot` | Firmware written and compiled; **not run on hardware yet**; relay and Cockpit side tested with simulated cameras. Baseline board ESP32-S3; the AI-Thinker ESP32-CAM is supported for early tests (builds, untested) | [README](ESPPilot/README.md) (setup, delay tuning, test plan), [hardware](ESPPilot/hardware/README.md) (selected parts, wiring, power) |
| `AndroidPilot_Cockpit` | Tested in the browser with simulated cars; unit tests for the logic | [README](AndroidPilot_Cockpit/README.md) |
| `Relay` | Tested (rooms, lobbies and passwords, TURN credentials, API, positions, names, static serving); runs on the LAN host | [README](Relay/README.md) |
| `Shared` | Frame definition with vectors checked by three test suites; ESP library built by both firmware projects | [README](Shared/README.md), [PROTOCOL](Shared/protocol/PROTOCOL.md) |
| `Hardware_Docu` | Car received and measured (CH1 servo, CH2 ESC with BEC 5.8 V, CH3 logic level, 98 Hz / 1000-2000 µs); header pin order still to confirm with a meter | [README](Hardware_Docu/README.md) |
| `Docs` | | [SETUP](Docs/SETUP.md) (install/deploy), [KNOWHOW](Docs/KNOWHOW.md) |

How the parts talk to each other:

```
 browser (Cockpit) ──WebSocket──► Relay ◄──WebSocket── phone (signaling, GPS fix)
        ▲  video, data channels "control" / "telemetry": WebRTC, direct or via TURN  ▲
        └────────────────────────────────────────────────────────────────────────┘
 phone ──USB serial──► ESP8266 (Bridge) ──PWM──► car servo, ESC, lights

 ESPPilot variant (no phone): ESP32-S3 camera board ──WebSocket (JPEG frames up, control frames down)──► Relay ◄──► browser
                              ESP32-S3 ──PWM──► car servo, brushed ESC, lights
```

## Features

- Main camera stream (hardware H.264) with selectable camera mode: baseline, low-latency, high-speed 120/240 fps.
- Lobby with a music playlist (title, artist, next button) and a slowly rotating, draggable 3D show car: **Online** (next free car) and **Splitscreen** (2-4 players on one screen), player names, see the Cockpit README.
- Cockpit page: GPS and accelerometer, control inputs, rear-view mirror, minimap of all cars with legend, keyboard/gamepad driving, latency timer, stats.
- Remote control over a WebRTC data channel and USB serial to an ESP8266 (servo + ESC + lights).
- Track cameras: a phone in track camera mode sends one H.264 stream to the relay, which forwards it to every viewer of the lobby (TRACK CAM window in the lobby page and as picture-in-picture in the cockpit).
- Rooms (cars and rear-view phones), TURN credentials from the relay, lobbies (the standard is "Default"; a lobby may have a password) chosen in a login popup (user name, lobby drop-down, optional password), remembered in cookies.

## Phone compatibility: what depends on the device

These features use hardware the phone must support. They are **optional switches**, off by default; the baseline works
everywhere the app runs.

- **Rear-view camera from the same phone (front camera as a second video track) needs a phone that can open the front
  and back camera at the same time.** The **Huawei nova 5T cannot**: its camera service refuses with
  "too many other open camera devices", in every camera mode, so the app then sends no rear track (the debug panel shows
  `rear error: ...`). This is a limit of some phones, not of the app: many other phones, especially recent Android
  11+ devices, can run two cameras at once and should show the mirror, but that is **untested** on anything but the
  nova 5T. Workaround that works on any phone: run the app on a second phone in its own room
  (e.g. `room=car1-rear`, mounted looking backwards) and open the Cockpit with `&rear=car1-rear`.
- **High-speed camera modes (120/240 fps)** need the camera's constrained high-speed capability. The nova 5T offers
  720p up to 240 fps and 1080p up to 120 fps on its back camera; other phones list different modes or none, in which case
  the app reports that the mode is unavailable and the baseline mode still works.
- **Remote control over USB** needs a phone with USB host (OTG) support; whether it can charge through the same port
  while a USB device is attached is device specific and untested on the nova 5T.

## Run it (generic, see Docs/SETUP.md for the real setup)

1. Relay (on a PC on the same network, or a VPS for 5G):
   ```
   cd Relay
   npm install
   PORT=8080 npm start
   ```
2. Browser: open `http://<server-ip>:8080/` in Chrome/Edge (the lobby page; the first visit asks for a user name, the lobby and an optional password, and remembers them).
3. Phone app: `cd AndroidPilot_Phone`, then `.\gradlew.bat installDebug` with a phone attached (or open that folder in Android Studio).
   Enter `ws://<server-ip>:8080/?lobby=Default&room=car1`, tap Start.

If Gradle can't find `io.getstream:stream-webrtc-android:1.3.8`, bump to the newest 1.3.x on Maven Central.

## Latency decisions already in the code

- Camera2 -> GL texture -> `MediaCodec` hardware encoder (shared EGL context, no CPU copies).
- H.264 preferred via `setCodecPreferences`.
- 720p at 30 fps in the baseline (this phone's normal modes stop at 30 fps), 60 fps sent from the high-speed modes;
  `MAINTAIN_RESOLUTION`, so congestion costs frame rate, not resolution.
- Bitrate capped at 4 Mbps (`WebRtcStreamer.MAX_BITRATE_BPS`) so the encoder cannot outrun the link.
- `WIFI_MODE_FULL_LOW_LATENCY` Wi-Fi lock, screen kept on.
- Receiver: `jitterBufferTarget = 0`, `playoutDelayHint = 0`, hardware-accelerated `<video>` playout.
- Both ends show live stats (codec, resolution, fps, kbps, RTT, encode time, jitter-buffer delay).

## Known gaps / next steps

- **5G / restrictive NATs:** the relay hands out TURN credentials; the coturn server itself is not deployed yet.
- **TLS:** the manifest allows cleartext `ws://` for LAN dev. Put the relay behind HTTPS/WSS before exposing it.
- **Background streaming:** needs a foreground service (type `camera`); currently the screen must stay on.
- **Encoder tuning:** the Java `MediaCodec` wrapper in libwebrtc doesn't expose all low-latency keys
  (`KEY_LOW_LATENCY`, intra-refresh); next step is a custom `VideoEncoderFactory` if the encode time
  shown in the HUD is too high.
- **Car control** is bench-tested but not driven on the ground yet; see [AndroidPilot_Bridge](AndroidPilot_Bridge/README.md) and
  [Hardware_Docu](Hardware_Docu/README.md) for the open points (what the ESC does when the signal disappears, 50 Hz vs the stock 98 Hz, lights polarity).
- **ESPPilot** is not run on hardware yet; its two-motor car needs a motor bridge mode in the firmware (see [ESPPilot/hardware/STEERING.md](ESPPilot/hardware/STEERING.md)).
- **Measure glass-to-glass** by filming the Cockpit's ms timer (`&timer=1`) next to the phone; a 240 fps slow-motion
  recording from a second phone is more precise than a 30/60 fps one.
