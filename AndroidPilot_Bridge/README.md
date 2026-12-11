# AndroidPilot_Bridge: ESP controller firmware and the control path

Browser (gamepad / keyboard) → WebRTC data channel `control` → phone app → USB-OTG serial → ESP8266 or ESP32-S3 → servo + ESC.
One firmware source, two targets: **Wemos D1 mini (ESP8266, baseline)** and **ESP32-S3**. Both use the board's UART-bridge USB port.
The ESP32-S3 can also be reached over **Bluetooth LE** instead of USB (firmware written, app side not yet): [Bluetooth LE link](#bluetooth-le-link-esp32-family-work-in-progress).

```
 browser control.js ──(unordered, no retransmit)──► app ControlFrame.decode ──► UsbControlLink (50 Hz tick)
                                                                                   │ USB serial 115200 8N1
                                                                                   ▼
                                                              ESP8266 firmware ──► steering servo (GPIO14/D5)
                                                                               └─► ESC / throttle (GPIO4/D2)
```

It is **off by default**: the app switch "Remote control via USB serial" must be on before Start (it adds the data
channel to the SDP, so the baseline negotiation is unchanged when it is off). In the browser there is no separate
control on/off step: the car only moves after you **arm** it (Enter / gamepad A).

## Frame (6 bytes, same everywhere)

The frame (`A5 seq steer throttle flags crc8`, CRC-8 poly 0x07), its reference vectors and the status line are defined once, for both ESP projects, in
[Shared/protocol/PROTOCOL.md](../Shared/protocol/PROTOCOL.md). The parser is `Shared/esp/src/protocol.h`.

## Safety rules (all enforced in firmware, the app and the browser add more)

* Outputs are neutral at boot and until the car is **armed**.
* Arming = a frame with ARM=0 first, then ARM=1 with throttle within ±5 %. After boot or any failsafe a deliberate
  disarm → arm sequence is needed again (the browser starts disarmed; **Enter** or gamepad **A** arms).
* No valid frame for 250 ms ⇒ neutral + disarmed. The phone app also sends neutral frames when no command arrived
  for 200 ms, when the data channel closes, or when streaming stops.
* Browser: **Space** / gamepad **B** = immediate disarm; losing window focus or hiding the tab disarms;
  `&maxthr=40` caps the throttle at 40 %.
* Firmware output limits (`STEER_RANGE_US`, `THROTTLE_RANGE_US` in `main.cpp`) are ±500 µs around 1500 µs (1000 to 2000 µs, the usable range
  of servo and ESC). For the first test on the car use a small throttle: the web page's `&maxthr=` cap or the phone's throttle limit.
* Anyone who can join the lobby can view **and** drive. Give the lobby a password before exposing the relay to the internet (the standard `Default` lobby has none).

## Car types

The firmware supports two kinds of cars; the **car type** decides what happens to the steering / throttle / lights commands ([`src/car.h`](src/car.h)).
Arming, failsafe, the status line and the web page are the same for both. Choose the type with the PlatformIO env (suffix `_hb` = H-bridge):

| | **R30-class** (default) | **H-bridge** |
|---|---|---|
| Car | steering servo + brushed ESC, lights on CH3 | two DC motors (drive and steering) behind driver chips with logic inputs (MX1919 / MX08L, the car of [ESPPilot](../ESPPilot/README.md)) |
| Envs (USB / OTA) | `d1_mini`, `esp32s3` / `ota`, `ota_s3` | `d1_mini_hb`, `esp32s3_hb` / `ota_hb`, `ota_s3_hb` |
| Output | RC pulses 1000..2000 us (50 Hz) | PWM 20 kHz, 10 bit; command 0..100 % becomes duty 50..100 % (the motors need about 50 % to move), dead zones 3 % / 5 %, steering releases at once on a quick fall (as in ESPPilot) |
| Driving lines | steering, ESC | **4**: drive INA / INB, steering INA / INB (INA PWM + INB low = one way, INB PWM + INA low = the other, both low = coast) |
| Lights | one logic level (CH3) | **2** low-side LED outputs, A and B, both follow the lights switch (on = pin low, off = pin open) |
| Analog inputs | none | **2**: shunt voltage (motor current, `cur=` in the status line) and battery voltage (`vbat=`) |
| Code | [`src/car_r30.h`](src/car_r30.h) | [`src/car_hbridge.h`](src/car_hbridge.h) |

H-bridge pins (override each with a build flag, e.g. `-DPIN_LED_B=-1`; none is a boot-strapping pin):

| | ESP32-S3 (DevKitC-1) | ESP8266 (D1 mini) |
|---|---|---|
| drive INA / INB | GPIO4 / GPIO5 | D1 (GPIO5) / D2 (GPIO4) |
| steering INA / INB | GPIO6 / GPIO7 | D5 (GPIO14) / D6 (GPIO12) |
| LED A / LED B | GPIO17 / GPIO18 | D7 (GPIO13) / D0 (GPIO16) |
| shunt / battery (analog) | GPIO1 / GPIO2 (ADC1) | none / A0 (**the ESP8266 has only one analog input**; `-DPIN_SHUNT=A0 -DPIN_VBAT=-1` reads the shunt instead) |

* **Wiring drawing and pin table for the D1 mini: [hardware/PINOUT.md](hardware/PINOUT.md)** ([SVG](hardware/d1mini-hbridge-wiring.svg)).
* Wire the inputs the way ESPPilot does (INA to the car's input A of each driver); `HB_STEER_INVERT` (default 1, as measured on that car) turns the steering direction, `HB_DRIVE_INVERT` the drive.
  `HB_PWM_HZ`, `HB_SHUNT_OHM` (0.05) and `HB_VBAT_RATIO` (0.2023) are build flags too.
* The LEDs sink their current into the pin (anode to the car's 3 V, resistor in series, 12 mA at most); the shunt and battery pins need the divider of the car board
  (battery 8.1 V gives 1.64 V). The ESP32-S3 reads 0.15 to 2.5 V; the D1 mini's A0 reads 0 to 3.2 V.
* The drive test of the status page (`/car`, debug mode) works for both types; for the H-bridge car the sliders act like the Cockpit's stick (see the note on the page).
* **Not run on hardware yet** (build-tested for the ESP8266 and the ESP32-S3): check the direction of both motors, the steering centre and the two analog readings first, with the wheels off the ground.

## Targets

All chip differences are in [`src/board.h`](src/board.h) (pins, servo output, status LED) and a few `#if` lines in `src/network.h`; the protocol,
arming and failsafe logic are shared. Override a pin with a build flag, e.g. `-DPIN_STEER=7`.

| | **ESP8266, baseline** | **ESP32-S3** |
|---|---|---|
| Board | Wemos D1 mini (ESP-12F, USB-C); NodeMCU v2 also builds | ESP32-S3-DevKitC-1 and similar |
| PlatformIO env (USB / OTA) | `d1_mini` (`nodemcuv2`) / `ota` | `esp32s3` / `ota_s3` |
| Steering / ESC / lights | GPIO14 (D5) / GPIO4 (D2) / GPIO5 (D1) | GPIO4 / GPIO5 / GPIO6 |
| Pulse generator | MobaTools `MoToServo` (timer interrupt, non-blocking; pinned to 3.0.0) | LEDC hardware PWM (no jitter from Wi-Fi) |
| Control link | `Serial` = USB-serial chip of the board | `Serial` = UART0 = the **UART-bridge USB port** (labelled UART / COM), **not** the native USB port |
| Status LED (heartbeat, patterns below) | on-board LED (active low) | none unless `-DPIN_STATUS_LED=<pin>` (the DevKitC LED is RGB) |
| Build size (Wi-Fi + OTA + web updater) | 347 KB | 774 KB; 960 KB with the BLE link (`-DBLE_LINK=0`: 774 KB) |
| Bluetooth LE link to the phone | not possible (no Bluetooth) | on by default, see below |

**Status LED patterns** (from the first loop pass after power-up, not blocking; priority from the top):

| LED | Meaning |
|---|---|
| fast blink, 4 Hz, first 3 s after power-up | starting |
| **solid on** | **ARMED** |
| two quick blips, then a pause | Wi-Fi mode, Wi-Fi wanted (secrets.h) but not connected: connecting, or lost |
| one short blip, then a pause | alive, Wi-Fi ok (or off), **no control frames arriving** (no phone, or failsafe) |
| even blink, 1 Hz | control frames arriving, disarmed: the link works, the car is not armed |

The ESP32-S3 is verified to **build** (both envs); it has **not** been run on hardware yet. Check on the first run: the phone opens the UART-bridge port
(CP210x / CH34x, DTR/RTS handling is the same as for the D1 mini), the `S armed=...` line arrives, and the three pins do what the table says.

## Bluetooth LE link (ESP32 family, work in progress)

The phone can drive the car over Bluetooth LE instead of the USB cable. That frees the phone's only USB port (for example for the USB webcam without a hub).
Code: [`src/blelink.h`](src/blelink.h), library NimBLE-Arduino 2.x.

* **Same protocol:** the phone writes the same 6-byte frames, the board sends the same `S ...` / `# ...` lines. Arming, the 250 ms failsafe and the
  limits are unchanged.
* **GATT layout** ("Nordic UART" style, so generic BLE terminal apps can be used for tests): service `6E400001-B5A3-F393-E0A9-E50E24DCCA9E`,
  RX `6E400002-...` (write / write without response: frames from the phone, one write may hold several frames), TX `6E400003-...` (notify: text lines in
  pieces of at most MTU - 3 bytes, the phone joins them at the line end). Name in a scan: `HOSTNAME` (default `rc-car`). The board asks for MTU 247 and a
  connection interval of 7.5 to 15 ms; the phone decides.
* **USB and BLE never drive together:** the link whose frames arrive first stays in control until it has been silent for 1 s; frames of the other link are
  ignored (counted as `ignored` on the status page, logged at most every 5 s). The board does not advertise while USB is in control, and only one phone can be
  connected over BLE. Wi-Fi mode works as for USB: Wi-Fi off while a phone link is in control, back 5 s after both went silent. BLE stays on in Wi-Fi mode.
* A new BLE connection gets the log so far with its first frame (the phone has subscribed to TX by then). The status line ends with `ln=usb`, `ln=ble` or `ln=-`.
* Switch: `-DBLE_LINK=0` leaves BLE out. The ESP8266 builds never have it.
* **Status:** builds for `esp32s3` and `esp32s3_hb`; **not run on hardware**, and the phone app has no BLE link yet.
* **To do:**
  * **Security:** any phone nearby can connect while the board advertises. Planned: LE Secure Connections pairing with a passkey, one bonded phone.
  * App: `BleControlLink` next to `UsbControlLink`, setting "Control link: USB / Bluetooth", reconnect after a drop, latency comparison on the debug tab.
  * Plain ESP32 target (board not chosen yet), and the board's 5 V from the car instead of the phone (with BLE there is no cable to the phone).
  * Measure: arm round trip and lost frames compared with USB; effect on the phone's video uplink (Bluetooth shares the phone's 2.4 GHz radio).

## Hardware (pins and power)

* Wemos D1 mini or NodeMCU v2 (anything with a CH340 / CP2102 USB-serial chip is supported by the app's library); ESP32-S3: see the table above.
* ESP8266: GPIO14 (D5) → steering servo signal, GPIO4 (D2) → ESC signal, **common GND** with servo/ESC.
* **Power plan (decided):** the board gets its 5 V from the **phone** through the USB-C OTG cable (about 70 to 170 mA, less with Wi-Fi off), and is **not** connected to the car's rail.
  Only **GND (common with the car) and the signal wires** go to the car. The servo, the ESC and any light bar take their power from the car's rail (the ESC's BEC), which must still be
  joined to the servo's + wire. Because the board and the rail are never connected, the BEC cannot back-feed into the phone's USB port.
* Wiring diagram with the pin mapping (D5 to CH1 S, D2 to CH2 S, D1 to CH3 S, G to a minus pin): [Hardware_Docu/esp-wiring.svg](../Hardware_Docu/esp-wiring.svg).
* No pull-downs on the signal lines: with no signal nothing happens on the car (checked by the user). If the phone's OTG power drops (some Huawei phones switch OTG off after a few
  minutes without a device) the board loses power: check on the bench what the ESC does when the signal disappears.
* Avoid GPIO0 / GPIO2 / GPIO15 (ESP8266) and GPIO0 / 3 / 45 / 46 (ESP32-S3) for outputs (boot strapping pins). The ESC may twitch while the
  board resets; connect the battery to the ESC last.
* The board resets once when the phone opens the serial port (auto-reset circuit); the firmware starts neutral.
* The phone needs power while it streams. Charging and USB host through one USB-C port needs a hub / adapter with
  power pass-through; whether the Huawei nova 5T supports that is untested.
* 3.3 V signal levels work with nearly all servos and ESCs. For a brushed motor without ESC use a motor driver
  board (e.g. TB6612FNG) and replace `throttleServo` by PWM + direction pins.

## Wi-Fi and OTA updates (optional)

The firmware can join your Wi-Fi and be updated over the air. It is **off until you create `AndroidPilot_Bridge/src/secrets.h`**
(copy `secrets.example.h`; the file is git-ignored): without it the Wi-Fi radio stays off and the firmware behaves as before.

```cpp
#define WIFI_SSID "name-of-your-wifi"          // 2.4 GHz only
#define WIFI_PASSWORD "password-of-your-wifi"
#define OTA_PASSWORD "choose-a-long-password"  // OTA stays off while this is empty
// #define HOSTNAME "rc-car"                   // the board is reachable as rc-car.local
```

* **First flash over USB** (a board without this firmware cannot be updated over the air): `pio run -e d1_mini -t upload` (ESP32-S3: `-e esp32s3`).
  The serial monitor then shows `# Wi-Fi connected: <ip> ... OTA ready`; the app's debug panel line gets `wifi=1`.
* **Later updates over Wi-Fi:** `pio run -e ota -t upload` (ESP32-S3: `-e ota_s3`; add `--upload-port <ip>` if `rc-car.local` does not resolve on your PC).
  The OTA password is taken from `secrets.h` automatically, it never goes on the command line or into `platformio.ini`.
* **Or from a browser (web updater):** open `http://rc-car.local/` (or `http://<ip>/`), login user `admin`, password = `OTA_PASSWORD`, choose
  `.pio/build/d1_mini/firmware.bin` (ESP32-S3: `.pio/build/esp32s3/firmware.bin`) and click *Update firmware*. The page checks the file before writing anything, shows the progress and reloads when the
  board is back. Same rules as OTA (served only while disarmed, plain HTTP with basic auth, home network only). Code: `Shared/esp/src/webupdate.h`, the same file
  that ESPPilot uses.
* **Safety:**
  * the Wi-Fi connection never blocks the firmware; USB control works while the network is down and the board reconnects by itself;
  * OTA requests are only looked at while the car is **disarmed**; an update start forces steering, throttle and lights to neutral / off;
  * OTA needs the password; without `OTA_PASSWORD` the board joins the network but does not offer OTA at all;
  * **driving commands are only accepted over USB serial.** The one exception is the debug-mode drive test of the status page (next section): off by default,
    refused while the phone link is active, throttle limited, hold-to-drive, same arming and failsafe rules.
* **Untested on hardware:** the Wi-Fi radio can disturb the servo pulses a little (the radio was switched off before for that reason).
  Test with the wheels off the ground and watch steering and throttle for jitter before driving; if the ESC or servo twitches,
  remove `secrets.h` to switch the radio off again.
* Flash use (ESP8266): about 359 KB with Wi-Fi, OTA, the web updater and the status page, 271 KB without (the 4 MB boards have room for the OTA image).
* The web updater refuses an image for the wrong chip where it can tell (ESP32 vs ESP32-S3 header); ESP8266 images carry no chip id, so do not
  upload an ESP8266 image to an ESP32 board or the other way round.

## The servo output must not block the loop (found on the bench)

A test with 50 frames per second from a PC showed the board handling only 554 of 1000 frames, 933 dropped bytes, status lines at 1.7 per second instead of 5, and the failsafe
2 s late. Cause: the ESP8266 core's `Servo` library (default PWM waveform generator, one mailbox for all pins) waits in an `esp_yield()` loop on every update of a running servo,
up to one 20 ms period per call, and the firmware made three calls per frame. The loop never left its serial-reading section while frames kept coming.
Fixes in the firmware: servo pulses come from **MobaTools `MoToServo`** (timer interrupt, `write()` only stores the position); unchanged values are skipped; the outputs are applied
once per loop pass; the serial-reading loop is bounded (256 bytes per pass). MobaTools is pinned to **3.0.0**: 3.1.0 to 3.1.2 do not compile for the ESP8266. The debug summary line
shows `servo=` (slowest servo update per second) to confirm it on the board. **Untested on the real board until flashed.**

## Wi-Fi and USB are exclusive

Found on the first test with the phone: with the web page open and the phone sending frames, the board's main loop stalled for seconds (first thought to be the web server, which
waits up to 5 s for slow requests; the servo wait above turned out to be the main cause). The board received only about half of the 50 frames per second, 21 % of the received bytes were
thrown away by the parser, and the failsafe fired after 2 s instead of 250 ms. While the loop stalls, the servo timer keeps the last command. The two never run together:

| Mode | When | What works |
|---|---|---|
| **USB mode** | control frames arrive over USB (any valid frame in the last second) | driving by the phone. **Wi-Fi is off**: no OTA, no web pages. Debugging goes over the serial line to the phone's USB debug tab. |
| **Wi-Fi mode** | no USB frame for 5 s and the car is not armed (also right after power-up) | OTA, web updater, status page and debug drive test. |

* The switch is automatic. USB mode starts with the first valid frame: the radio goes off at once and **the log so far is replayed on the serial line** (boot, Wi-Fi, OTA; the phone
  shows it in its debug panel). Wi-Fi mode comes back 5 s after the last USB frame and takes a few more seconds until the board has its address again.
* **To flash or debug over Wi-Fi, stop the phone's USB link** (stop the stream or the USB test, or unplug the board), wait about 10 s, then use OTA or the status page.
* Every `# ...` log line is printed on `Serial` as well as stored, so the phone shows the events live in USB mode. The `S` status line carries `bad=` (bytes dropped by the parser).
* Not covered: in Wi-Fi mode the web drive test can still stall the loop. It is limited to 25 % throttle for bench use, wheels off the ground; a timer-based failsafe that
  does not depend on the loop is not built yet.

## Debugging over Wi-Fi: status page, log and debug mode (Wi-Fi mode)

The log of the board (every `# ...` line, 40 lines in RAM) is shown over Wi-Fi at
**`http://rc-car.local/car`** (same login as the updater; also linked from the update page). Code: `src/log.h`, `src/carpage.h`.
A script prints the same (login from the environment variable `CAR_PASSWORD`, or asked for): `python tools/car_log.py` (`--follow` keeps printing).

* **Status (read-only, Wi-Fi mode only):** car state and the last command, frames received (USB and web) and their age, bytes received and **bytes the parser threw
  away** (garbage or bad CRC: a first hint at a wiring or baud problem), failsafe and arm counts, the **slowest loop pass in the last second** (shows whether the web
  server disturbs the servo timing), Wi-Fi signal, free memory, uptime, the **reason for the last restart** (a brown-out from servo current shows up here) and the log.
  The firmware upload and OTA stay **disarmed-only**.
* **Debug mode** (checkbox on the page): **off after every restart**, unless the build sets it (`pio run -e d1_mini_dbg`, flag `-DDEBUG_MODE_DEFAULT=1`). It cannot be turned on
  while the car is armed. On: more log lines (refused arming and why, lights, web drive start), a one-line summary per second (`D lm=.. heap=.. rx=.. drop=..`), and the `S`
  line to the phone gets `dbg=1 lm= bad= rx=` appended. It is also the precondition for the drive test.
* **Drive test** (panel appears with debug mode): two sliders, steering and throttle, in **duty cycle** (5 % to 10 %, step 0.05 %; at 50 Hz the pulse width is duty % x 200, so
  7.50 % = 1500 us neutral, 5 % = 1000 us, 10 % = 2000 us; both values are shown), plus Arm, Lights, Disarm and "both to neutral"; Space disarms. By default the sliders spring back to
  neutral on release (checkbox). The usable range of both servo and ESC is 1000 to 2000 us (measured with these sliders), and normal driving now uses all of it (`STEER_RANGE_US` /
  `THROTTLE_RANGE_US` = 500 in `main.cpp`). Rules, all enforced **in the firmware**, not in the page:
  * only while debug mode is on;
  * **refused while the phone link is active** (a valid USB frame in the last second): the phone always wins;
  * pulses limited to 1000 to 2000 us (`PULSE_MIN_US` / `PULSE_MAX_US` in `board.h`); arming needs the throttle within +-25 us of 1500 us;
  * the same arming rules as USB frames, but a longer failsafe window: 600 ms (`WEB_FAILSAFE_MS`) instead of 250 ms, because HTTP over a weak Wi-Fi signal delivers commands with
    gaps (a 251 ms gap disarmed the car in a test). The page sends 10 commands per second, and when it stops (tab closed or hidden, Wi-Fi lost, "Send commands" unticked) the car
    stops and disarms. While it sends, the page asks for the status without the log (`/car/state?log=0`) except every 5th poll: the big answer stalled the board's loop;
  * wheels off the ground for the first test.
* **Latency:** Wi-Fi modem power save is switched off (`WIFI_NONE_SLEEP` / `setSleep(false)`), because with it every incoming packet can wait one DTIM interval (100-300 ms)
  and an HTTP request needs several packets: a drive-test click would take seconds and the 250 ms failsafe would fire. The `S` line is also sent **at once** when arm / disarm
  changes (not only every 200 ms). The phone's USB debug tab measures the arm / disarm round trip to the board.
* **Untested on hardware** (the mode switch and the log replay; the page and its drive test were checked against a mock of the endpoints and, for the page, against the real
  board). To check after flashing: plug the board into the phone, start the USB test, and the debug tab shows the replayed log and status lines with `ok=` counting;
  stop the test, wait 10 s, and `http://rc-car.local/car` answers again.

## Build and flash the firmware

```bash
cd AndroidPilot_Bridge
pio run                            # D1 mini (default env d1_mini); other targets: -e nodemcuv2 | -e esp32s3
pio run -t upload                  # board on USB (first time, or if Wi-Fi/OTA is not set up)
pio run -e ota -t upload           # later, over Wi-Fi (ESP32-S3: -e ota_s3, see the section above)
pio device monitor                 # shows the "S armed=..." lines
```

Bench test without the phone: open the serial monitor at 115200 baud, no wheels on the ground, and send frames from a
script (the codec is in `AndroidPilot_Cockpit/public/control.js`).

## Gamepad / keyboard (browser)

| Input | Action |
|---|---|
| **Enter** / pad **A** | arm / disarm (the only step before driving) |
| **Space** / pad **B** | emergency disarm |
| **L** / pad **X** | lights on / off (CH3 output on GPIO5 / D1: a plain logic level, as the stock receiver gives; high = on is assumed, `-DLIGHTS_ACTIVE_LOW=1` inverts it, `-DLIGHTS_PULSE=1` brings back a servo-style pulse; see [Hardware_Docu](../Hardware_Docu/README.md)) |
| arrows / WASD | steer, throttle (smoothed ramp) |
| pad left stick X | steering |
| pad **RT / LT** (standard mapping) or left stick Y | throttle forward / reverse |

## Open points

* Car chosen: MJX Hyper Go 16212 (steering servo + brushless ESC, so the servo + ESC outputs of the firmware fit as is).
  Receiver interface and open questions: [Hardware_Docu/README.md](../Hardware_Docu/README.md).
* Reverse behaviour of hobby ESCs differs (many need a brake-then-reverse sequence); tune on the real car.
* Optional later: telemetry (battery voltage, wheel speed) in the status line, control-RTT echo.
