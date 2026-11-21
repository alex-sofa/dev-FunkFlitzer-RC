# RemoteStream – Know-how and decisions

Decisions and findings from planning, with the reasoning, so they are not re-derived later.

## Use case and constraints

- Fun setup: **at most 4 streams at once**, phones watching remote controlled cars.
- Phone sender is on **4G/5G** (often carrier-grade/symmetric NAT); the viewer is a normal user behind a home NAT.
  Direct peer to peer will often fail, so **TURN is required**, not optional.
- Everything is self-hosted at home: domain `game.malpy.de`, internal host `gamehost`, ports forwarded on the router.

## Network and hosting

- **Node is not in the video path.** The relay only forwards offer/answer/ICE messages at setup; media goes phone to browser (or via TURN). Node is fast enough.
- **Rooms:** the relay needs one room per car (`?room=car1`), max 4 (`MAX_ROOMS`). Original design was a single sender/receiver slot.
- **Caddy** terminates HTTPS/WSS for the relay and receiver page only (`reverse_proxy localhost:8080`). Bind the Node relay to `127.0.0.1` (`HOST`) so Caddy cannot be bypassed.
- **Caddy cannot front coturn** (TURN is UDP/TCP, not HTTP). Forward coturn's ports directly: 3478 UDP/TCP, an optional TLS port (5349), and a narrow UDP relay range (for example 49152-49200). Caddy and coturn cannot both use 443 on one IP.
- coturn behind NAT needs `external-ip=<public IP>`. coturn is not native on Windows: use Ubuntu, WSL2 or Docker.
- Use coturn `use-auth-secret` and let the relay mint short-lived credentials (`TURN_URLS`, `TURN_SECRET`, `TURN_TTL`); do not ship a fixed TURN password in the APK or page.
- Home internet requirements: a real public IP (not CGNAT) and upload bandwidth. Worst case, 4 relayed streams at the 4 Mbps cap is about 16 Mbps upload (about 7 GB/hour). If the ISP uses CGNAT, a small VPS is the fallback.
- WebRTC media is always encrypted (DTLS-SRTP); HTTPS/WSS protects signaling and the lobby password and avoids mixed-content blocking in the browser.

## Vehicle control hardware: conclusion

- **Chosen: plain microcontroller** (not a flight controller). ArduPilot Rover (Matek F405-Wing / H743, Pixhawk-class) was considered and rejected as overkill: it only pays off with GPS, autonomy or telemetry, and takes long to set up.
- Microcontroller options: Arduino Nano (OpenBot's supported board), ESP32 or RP2040/Pico, driving a steering servo plus ESC (or motor driver).
- Phone to board: **USB-OTG serial** with [mik3y/usb-serial-for-android](https://github.com/mik3y/usb-serial-for-android) (FTDI, CP210x, CH340, PL2303, CDC/ACM; LGPL 2.1). Use the upstream repo, not the forks. The Huawei nova 5T must support USB host mode, and the board needs its own power (battery/BEC), not the phone's.
- Commands travel from the browser (Gamepad API) over a **WebRTC data channel** (unordered, unreliable for steering/throttle) to the app, which writes them to the serial port. Same path as the video; no second connection.
- Protocol idea: a line such as `S<steer> T<throttle>\n`.
- **Failsafe is mandatory:** the firmware stops the motors if no command arrives for about 250 ms. (With ArduPilot the equivalent would be `FS_GCS_ENABLE`.)

## Existing projects to start from

- **OpenBot** (Intel ISL, MIT): Android app plus Arduino Nano firmware over USB serial (PWM motor output, wheel odometry, battery voltage, sonar). Best reference for the serial protocol and firmware structure. It is large and autonomy-focused: take only what is needed. It supports only the Arduino Nano firmware according to what was found; recheck the repo. It has no WebRTC video, so RemoteStream still carries video and control.
- Not suitable: ESP32 Marauder Mobile (a security tool), and the ESP32 Flutter (BLE) and ESP32 web-page (Wi-Fi) car projects, which do not fit a phone on 5G.

## Status when this note was written

*(Historical snapshot from the start of the project; the folder READMEs and the root README have the current state.)*

- `Relay/server.js` and `AndroidPilot_Cockpit/public/index.html` (then still under `server/`) were changed for rooms, TURN credentials from the relay, and `wss://` handling; not yet re-tested after the change (`Relay/test.js` still covered only the old single-room behaviour).
- Not done yet: app side (use `iceServers` from the `joined` message, room in the URL, USB serial and data-channel control), the coturn config, the Caddyfile, firmware, and updating `README.md` (it still says the app was never compiled; it now builds and installs).
- Open questions: car type (steering rack or tank, brushed or brushless), which microcontroller board, and whether the home connection is behind CGNAT.
