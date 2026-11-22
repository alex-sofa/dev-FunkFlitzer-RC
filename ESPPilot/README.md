# ESPPilot: the low-cost, Wi-Fi-only car

An **ESP32-S3 camera board on the car** replaces the phone *and* the ESP8266 bridge of the AndroidPilot variant: it streams the
camera as JPEG frames to the Relay, takes the driving commands back from the browser (Cockpit), and drives a **steering servo, a
brushed ESC and a lights output** itself. One cheap board (about €10-20), Wi-Fi only, no phone, no USB link.

```
 ESP32-S3 camera board ──WebSocket (JPEG frames up, control frames down)──► Relay ◄── browser (Cockpit: lobby, cockpit, splitscreen)
        │ PWM
        ├── steering servo
        ├── brushed ESC ── brushed motor
        └── lights
```

| | AndroidPilot (phone) | ESPPilot (this) |
|---|---|---|
| Car side | Android phone + ESP8266 bridge | one ESP32-S3 camera board |
| Network | Wi-Fi or 4G/5G (WebRTC, TURN) | Wi-Fi only (WebSocket to the relay) |
| Picture | H.264 720p up to 60 fps | MJPEG, VGA about 20 fps (tunable) |
| Delay (estimate, **not measured yet**) | 110-250 ms measured | about 100-200 ms, to be measured with the Cockpit timer |
| GPS / accelerometer / rear view | yes | no (could be added later) |
| Cost | phone + €5 | about €10-20 |

## What is in this folder

```
ESPPilot/
├── platformio.ini        board setups: ESP32-S3 (env esp32s3cam = USB, env ota = Wi-Fi), AI-Thinker ESP32-CAM for early tests (esp32cam, ota_cam)
├── hardware/README.md    the selected hardware, alternatives considered, open items, wiring, power budget, bring-up order
├── hardware/STEERING.md  steering decision (servo baseline) and the fallback for cheap coil / motor steering
└── src/
    ├── main.cpp          the firmware: camera, relay connection, control frames, PWM, safety, OTA
    ├── config.h          output pins, servo/ESC ranges, camera size/quality/fps, failsafe time
    ├── camera_pins.h     camera pin presets (ESP32-S3-EYE layout, XIAO ESP32S3 Sense, AI-Thinker ESP32-CAM) and that board's output pins
    ├── camsettings.h     live camera page (http://esppilot.local/cam): frame size, quality, fps cap, timing numbers, saved defaults
    └── secrets.example.h copy to secrets.h (git-ignored): Wi-Fi, relay address, lobby, room, OTA password

../Shared/esp/           shared with AndroidPilot_Bridge (PlatformIO library, see ../Shared/README.md):
                         protocol.h (6-byte control frame parser), webupdate.h (web updater page, http://esppilot.local/),
                         ota_password.py (OTA password from src/secrets.h)
```

The relay and the Cockpit understand this car type (see "How it talks" below); `Relay/test-mjpeg.js` and
`AndroidPilot_Cockpit/test/test-mjpeg.js` test that side.

## Hardware

The selected parts, the reasons, the open items, the power budget and the bring-up order are in **[hardware/README.md](hardware/README.md)**.
Short version:

| Part | Notes | Rough price |
|---|---|---|
| ESP32-S3 camera board | with PSRAM and an OV2640 (the usual "ESP32-S3-CAM", Freenove WROOM CAM, XIAO ESP32S3 Sense). 8 MB PSRAM is what the settings assume | €10-20 |
| Mini brushed ESC | the usual RC type: 3-wire servo-style input (1000-2000 µs, 1500 µs neutral), forward / brake / reverse | €5-10 |
| Steering servo | from the donor car, or a 9 g micro servo | €2-4 |
| 5 V buck converter (2-3 A) | **recommended**: powers the board and the servo from the car battery instead of the ESC's small BEC | €2 |
| capacitor 470-1000 µF | across the 5 V rail near the board | €0.5 |
| the donor RC car | chassis, motor, steering mechanism, battery | cheap |

### Wiring

```
 car battery ──► ESC ──► brushed motor
      │           └─ signal wire ◄── GPIO2  (throttle)         ESC's red wire (BEC +5 V): leave UNCONNECTED
      │                                                        (two supplies on one rail fight each other)
      └──► 5 V buck ──► ESP32-S3 5V pin        ─┐
                   └──► servo +                 ├─ all grounds joined: battery −, ESC black wire, buck −, board GND, servo −
 steering servo signal ◄── GPIO1  (steering)    ─┘
 lights (LED bar / driver) ◄── GPIO21           (servo-style pulse, see below)
```

| Function | GPIO | Notes |
|---|---|---|
| steering servo | 1 | 50 Hz, 1100-1900 µs at ±100 % (`STEER_RANGE_US`) |
| brushed ESC | 2 | 50 Hz, 1500 µs neutral, ±250 µs at ±100 % to start with (`THROTTLE_RANGE_US`) |
| lights | 21 | 1000 / 2000 µs servo-style pulse (assumption, `LIGHTS_OFF_US` / `LIGHTS_ON_US`); a plain LED needs a transistor |

(Table for the ESP32-S3; the AI-Thinker ESP32-CAM uses other pins, see the section below.) All three are free on the supported camera presets and are 3.3 V outputs (fine for servos and ESCs). Change them in `config.h`.
**Check the camera pins** in `camera_pins.h` against your board's schematic: the presets are the vendors' usual layouts, not tested
on your board. A wrong mapping shows up as `Camera init FAILED` in the serial monitor.

Power: the board with Wi-Fi and camera draws about 300-400 mA with peaks above 500 mA; a mini ESC's BEC is often only 0.5-1 A and
also feeds the servo, which causes brown-outs (the picture stops, the board resets). Hence the separate buck converter.

### The donor car

* **Drive:** a brushed DC motor. The firmware assumes an **RC-style ESC** (servo-type input). A cheap car's own combined receiver/driver
  board is removed.
* **Steering:** the baseline is a servo. Cheap cars often steer with a coil or a tiny motor that only goes left / centre / right; that is *not*
  handled by this firmware. Replace it with a micro servo (simplest) or see [hardware/STEERING.md](hardware/STEERING.md) for the H-bridge fallback.
* Check the motor's stall current against the ESC rating and the battery voltage against the ESC's maximum (many mini ESCs are 2S / 8.4 V
  at most). Keep the donor battery, use a fuse or a charger with protection.

## Set up and flash

1. `ESPPilot/src/secrets.example.h` → `ESPPilot/src/secrets.h` (git-ignored), fill in the Wi-Fi (2.4 GHz only), the **relay's address and
   port**, its **lobby** (the standard is `Default`, which needs no password; `RELAY_LOBBY`, `RELAY_PASSWORD`), the **room** (the car's name in the lobby, e.g. `esp1`) and an OTA password.
2. Flash over USB: `pio run -e esp32s3cam -t upload` (the first build downloads the ESP32 toolchain). Boards with 16 MB flash or quad PSRAM:
   see the comments in `platformio.ini`.
3. Serial monitor (`pio device monitor`) should show: `# camera ready`, `# Wi-Fi connected: <ip> ... OTA ready`,
   `# relay connected, joined room esp1`. Without `secrets.h` the board only keeps the outputs neutral and says so.
4. Later updates over Wi-Fi: `pio run -e ota -t upload` (or `--upload-port <ip>`); OTA only while the car is disarmed.

## Early testing with an AI-Thinker ESP32-CAM (ESP32-S, classic ESP32): legacy

**Status (decision 2026-11-22): the ESP32-S3 CAM is the only deployment target. The AI-Thinker is legacy.** Measured on the car: about 0.2 frames per second at -70 dBm,
the relay dropped the sender every 10 to 20 s while it was blocked in a send, OTA often failed, and the board has no usable analog pin (ADC1 is taken by the camera,
ADC2 conflicts with Wi-Fi) and only two spare pins. The environments stay buildable, but new work targets the S3.

The **baseline stays the ESP32-S3**; the same firmware also builds for the cheap AI-Thinker ESP32-CAM (ESP32-S, 4 MB flash, 4 MB PSRAM,
OV2640) so the whole chain (camera, relay, cockpit, control frames, failsafe, OTA) can be tested before the S3 board is there.

| | ESP32-S3 (baseline) | AI-Thinker ESP32-CAM (early tests) |
|---|---|---|
| env (USB / serial) | `esp32s3cam` | `esp32cam` |
| env (Wi-Fi OTA) | `ota` | `ota_cam` |
| Camera pins | `CAMERA_MODEL_ESP32S3_EYE` (default) | `CAMERA_MODEL_AI_THINKER` (set by the env) |
| Throttle / steering / lights | GPIO 2 / 1 / 21 | **GPIO 13 / 14 / 15** |
| Flash use | 998 KB of a 3.3 MB OTA slot | 1.06 MB of a 1.3 MB OTA slot (81 %, room for about 250 KB more) |
| Flashing | USB on the board | **no USB**: ESP32-CAM-MB base board, or a 3.3 V USB-serial adapter |

```
pio run -e esp32cam -t upload            # first flash (serial)
pio run -e ota_cam -t upload             # later, over Wi-Fi (board reachable as esppilot.local)
```

* **Flashing without the MB base board:** adapter TX → GPIO3 (U0R), RX → GPIO1 (U0T), GND → GND, **5 V** to the 5V pin (the 3.3 V pin is too weak
  for Wi-Fi plus camera), then **GPIO0 tied to GND**, press RESET, upload; afterwards remove the GPIO0 link and press RESET again. GPIO0 is also the camera clock,
  so with the link in place the board stays in download mode.
* **Outputs:** the free pins of this board are few. 13 / 14 / 15 are used; 12 must be low at power-up (strapping), 2 and 4 are the SD-card pins
  (4 is also the very bright flash LED), 16 is the PSRAM chip select. GPIO14 shows a short PWM burst at power-up and GPIO15 is high during boot,
  so they carry steering and lights, not the throttle. Change them in `camera_pins.h` or with `-DPIN_STEER=...`.
* **Flash LED = headlight:** the very bright white LED on GPIO4 is switched together with the lights (L in the cockpit), in parallel with the
  lights output on GPIO15, and goes off with the failsafe like the lights output. It draws a lot of current, so test it with a good supply; if the
  board resets when the lights come on, use a better 5 V source or switch the LED off with `-DPIN_LIGHTS_LED=-1`. (GPIO4 is the SD-card data pin, which this
  firmware does not use.)
* **Power:** this board is the brown-out king. A weak USB port or the 3.3 V pin of an adapter resets it as soon as Wi-Fi and camera run
  together (look for `Brownout detector was triggered`): use a good 5 V supply and a 470-1000 µF capacitor across it.
* **Antenna:** the on-board PCB antenna is weak; for range, move the 0 Ω resistor next to the connector to the external-antenna position
  (and use an IPEX antenna), or keep the access point close.
* **Expect a bit less:** the classic ESP32 is slower than the S3 (VGA at about 20 fps is the target; if the picture stutters, use
  `-DCAM_FRAME_SIZE=FRAMESIZE_QVGA`). Frame size, quality and fps defaults are in `config.h`.
* **Not verified on hardware:** the pin preset is the common AI-Thinker layout from the vendor's schematic, builds fine, and has never run on your board.
  A wrong mapping shows as `Camera init FAILED` in the serial monitor.

## Use

Start the Relay (`Relay/`), power the car, open the lobby. The car appears like any other (map pin tagged "wifi cam", legend, splitscreen);
**Online** hands it out as the next free car. In the cockpit the picture is drawn on a canvas, the control panel shows the car's status line
(`armed`, `fps`, `frame size`, `rssi`), steering / throttle / lights work as with the phone cars (W A S D, Enter arms, Space stops, L lights).
No GPS, accelerometer or rear camera in this variant; the minimap legend shows the car with "no fix".

## How it talks to the relay

The board connects as the **sender** of its room: `ws://<relay>:<port>/?lobby=<lobby>&room=<room>[&password=<password>]` and sends
`{"type":"join","role":"sender","kind":"mjpeg"}`.

| Direction | Message | Meaning |
|---|---|---|
| relay → board | `{"type":"peer-joined"}` / `{"type":"peer-left"}` | a browser is watching / left: start / stop sending frames (and stop the car) |
| board → relay → browser | binary, one **JPEG frame** per message | the picture (the relay drops frames for a browser that cannot keep up) |
| browser → relay → board | binary, **6-byte control frame** | `A5 seq steer thr flags crc8`, see [Shared/protocol/PROTOCOL.md](../Shared/protocol/PROTOCOL.md) (flags: bit0 ARM, bit1 LIGHTS) |
| board → relay → browser | `{"type":"status","text":"..."}` once a second | shown in the cockpit's control panel |

## Cheap car with two DC motors: motor driver mode and the motor test page

For a cheap RC car without servo and ESC (two DC motors with their own driver chips: MX1919 for the drive, MX08L for the steering), build with `-DOUTPUT_HBRIDGE=1`:
the AI-Thinker environments (`esp32cam`, `ota_cam`) set it, the ESP32-S3 has `esp32s3cam_dc` and `ota_dc`. The ESP32 then drives the **logic inputs** of the car's driver chips
(wiring and pins: [hardware/PINOUT.md](hardware/PINOUT.md), chips and limits: [hardware/STEERING.md](hardware/STEERING.md)) instead of making servo / ESC pulses.

* **Per motor two inputs:** INA PWM + INB low = one way ("forward" / "right"), INB PWM + INA low = the other way, both low = coast (the steering spring centres it). PWM 20 kHz, 10 bit.
* **Cockpit:** the same control frames as before. Steering and throttle percent become a duty cycle (dead zone, minimum and maximum duty per motor in `config.h`:
  `DRIVE_*`, `STEER_*`, `*_INVERT`); the lights switch both low-side LEDs (on = pin low, off = open input). Failsafe, arming and OTA rules are unchanged.
* **Motor test page: `http://esppilot.local/drive`** (same login as the update page, user `admin`, password `OTA_PASSWORD`; link on the update page): a slider **0 to 100 %** of the PWM
  duty cycle for each motor, direction buttons (Forward / Off / Reverse, Left / Off / Right), the two LEDs, "All off" (Space). The page sends 10 commands per second while "Send commands" is
  ticked; when it stops (tab closed or hidden, Wi-Fi lost) all outputs go off after 600 ms (`WEB_FAILSAFE_MS`). Sliders spring back to 0 on release (checkbox). It is refused while the
  Cockpit is driving, and firmware updates are refused while the page drives. **Wheels off the ground for the first tests.**
* **Readings** (shown on the page and in the status line, `hb drive=dir/duty steer=dir/duty web= cur=mA vbat=mV`): the motor current from the R050 shunt (about 50 mV per amp, with a
  zero-current baseline taken 3 s after boot) and the battery voltage from the divider pad (ratio 0.2023). They need ADC1 pins: on the ESP32-S3 `PIN_SHUNT` 1 and `PIN_VBAT` 2; the AI-Thinker has
  none (`-1`, "no reading", the voltage protection is dropped there). The readings are shown only: no protection acts on them yet.
* **Not done:** a cut-off or duty reduction when the steering is held at full lock; current-based protection; the XIAO ESP32S3 Sense pins (the build stops with a message until you define them).
* **Careful with the first update:** a board that still runs the older servo / ESC firmware puts 50 Hz pulses on GPIO13 / 14 / 15, which are now driver inputs. Keep the car board's
  **motor supply disconnected** until the new firmware is on the ESP32.

## Updating the firmware from a browser (web updater)

Besides `pio run -e ota... -t upload`, the board serves a small update page (needs the OTA password in `secrets.h`, like OTA):

1. Open **`http://esppilot.local/`** (or `http://<ip>/`, the IP is in the status line as `wifi=...`). Login: user **`admin`**, password = your `OTA_PASSWORD`.
2. Choose the **application image**: `.pio/build/esp32cam/firmware.bin` (or `ESPPilot/firmware/esppilot-esp32cam-app.bin`; for the S3 `.pio/build/esp32s3cam/firmware.bin`).
   **Not** the `...-merged.bin`; that one is only for the first serial flash at offset 0x0.
3. Click **Update firmware**. The page shows the progress; the board restarts and the page reloads when it is back.

The page refuses a wrong file before anything is written to flash: not an application image (merged image), an image for the other chip type
(ESP32 vs ESP32-S3), too big for the update slot, or the car is armed. The outputs go to neutral when an upload starts. Like ArduinoOTA it is only served
while the car is **disarmed**, and it is plain HTTP with basic auth: fine on a home network, not something to expose to the internet.
The same page exists in `AndroidPilot_Bridge` (`http://rc-car.local/`); the shared code is `Shared/esp/src/webupdate.h`.

## Camera quality and frame rate: how it is managed, and the live camera page

The OV2640 compresses to JPEG in its own hardware, so the board's CPU only collects the finished frame and sends it; a better quality costs no CPU, only
bandwidth. There is no bitrate control: the **quality number** (6 = best and biggest frames ... 63 = smallest; 12 is the default) fixes the compression,
so the frame size, and with it the bitrate (frame size x frames per second), depends on the scene. Three settings matter:

| Setting | Default (`config.h`) | Live on `/cam` |
|---|---|---|
| frame size | `CAM_FRAME_SIZE` = VGA 640x480 | QQVGA ... UXGA (160x120 ... 1600x1200) |
| JPEG quality number | `CAM_JPEG_QUALITY` = 12 | 6 ... 63 |
| frame rate cap | `CAM_MAX_FPS` = 25 | 1 ... 40 fps |

**Camera page:** `http://esppilot.local/cam` (link on the update page; same login and same rule: user `admin`, password = `OTA_PASSWORD`, served only while
the car is **disarmed**). Changes apply at once. The page shows a snapshot every second (so you can judge the picture without the Cockpit) and the numbers
that tell you what limits the frame rate: frames per second sent, KB per frame, kbit/s, **camera wait** (time spent waiting for the next frame from the
sensor) and **send time** (the blocking send to the relay). A high send time per frame means the Wi-Fi/relay side limits; a high camera wait means the sensor
(or the quality/size setting) limits. *Save as default* stores the three values in flash (they are loaded at the next start); *Reset to build defaults* deletes
them. The same numbers are in the status line (`wait=..ms send=..ms q=..`). The camera starts with the biggest frame buffers (UXGA) so every size can be selected later.

## Wi-Fi, reconnection and the serial log

* **Camera start is delayed by 30 s** (`CAM_START_DELAY_MS` in `config.h`, `-DCAM_START_DELAY_MS=0` for immediate): the camera's start-up current peak
  on top of the Wi-Fi start is a classic cause of brown-out resets on a weak supply. Wi-Fi, relay and OTA are already running in the meantime;
  the status line shows `cam=waiting`, then `cam=ok` (or `FAILED`).
* **Serial log while joining:** `# Wi-Fi: scanning ...`, then whether the network was seen (`channel`, `dBm`) or **NOT seen** (name wrong, 5 GHz only, too far),
  `associated`, `got IP`, or `not connected, reason <code> <text>` for every failed attempt (`201 NO_AP_FOUND`, `202 AUTH_FAIL` / `15` / `204`: password).
  The status line every second ends with `wifi=<ip>|down relay=0|1 cam=...`, so the state is visible at any time.
* **Wi-Fi lost** (weak signal, access point gone): the car is stopped at once (neutral, disarmed, lights off), the relay socket is dropped, and the
  driver reconnects by itself; an attempt that hangs is restarted after 30 s. When the network is back the relay connection is rebuilt within about
  2 s; the browser's next ARM frame is needed to drive again (arming always needs a deliberate disarm, then arm).

## Keeping the delay low

Glass-to-glass delay is what you measure with the Cockpit's millisecond timer (`&timer=1`), as for the phone. The knobs, in order of effect:

1. **Resolution and quality** (`CAM_FRAME_SIZE`, `CAM_JPEG_QUALITY` in `config.h`, or live on the camera page `/cam`): QVGA is much faster than VGA; a higher quality number = smaller frames.
2. **No queue anywhere:** `CAMERA_GRAB_LATEST` gives the newest frame, the send blocks until the frame is out (a slow link lowers the frame rate
   instead of adding delay), the relay drops frames for a stalled browser, the browser draws only the newest decoded frame.
3. **Wi-Fi:** modem sleep is off; use a fixed channel, put the access point close, avoid a crowded 2.4 GHz channel.
4. `CAM_MAX_FPS`: 25 by default; a lower rate leaves more air time for the control frames.

## Safety

* Outputs are **neutral at boot** and until the car is armed. Arming needs a disarm frame first, then ARM with the throttle within ±5 %.
* **No valid control frame for 250 ms**, a lost relay connection, the browser leaving, or an OTA start: neutral, disarmed, lights off.
* OTA needs the password and is ignored while armed. Driving commands are only accepted as control frames from the relay's browser side.
* `RELAY_TLS` uses `wss://` **without certificate checking** (the library default); fine on a home network behind your own Caddy, not a protection
  against an attacker in the middle.
* Anyone who can join the car's lobby can drive the car: give the lobby a password before exposing the relay (the `Default` lobby has none).

## Test plan (nothing here has run on hardware yet)

1. **Bench, no motor:** flash, watch the serial monitor, open the cockpit: picture, status line, fps. Arm and move the controls: the status line follows.
2. **Outputs:** scope or servo tester: 1500 µs neutral at boot, servo moves, ESC beeps its neutral tone; no twitch when the Wi-Fi connects.
3. **Failsafe:** pull the Wi-Fi / close the browser tab while the throttle is on: the ESC returns to neutral at once.
4. **Wheels off the ground**, then on the ground at low `THROTTLE_RANGE_US`.
5. **Delay:** timer test (QVGA and VGA), with the access point near and far.

## Not done / open

* Everything is **untested on hardware**; the firmware compiles (see the commit), the pin presets are unverified.
* The lights pulse is assumed (like in the other firmware); steering with a coil / tiny motor is not supported.
* Optional later: GPS and accelerometer modules (UART / I²C pins are free), battery voltage, a rear camera on a second board, a direct control link without the relay.
