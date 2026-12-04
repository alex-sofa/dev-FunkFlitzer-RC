# AndroidPilot_Phone: the app on the phone in the car

Kotlin app (package `com.example.remotestream`, label RemoteStream) with libwebrtc (`io.getstream:stream-webrtc-android`).
It streams the camera to the browser, sends accelerometer and GPS, and passes the driver's control frames over USB serial to the
ESP8266 in [AndroidPilot_Bridge](../AndroidPilot_Bridge/README.md). It talks to the [Relay](../Relay/README.md) for signaling.

```
AndroidPilot_Phone/
├── app/          the Gradle module (src/main: Kotlin + one Java helper; src/test: unit tests)
├── gradle/, gradlew, gradlew.bat, *.gradle.kts, gradle.properties     the Gradle project (wrapper 8.9, committed)
├── baseline/     local copy of the frozen baseline APK (not in git)
├── BASELINE.md   the frozen working camera path and the rules for new pipelines
└── local.properties   sdk.dir of this PC (not in git)
```

## Build and install (Windows, no Android Studio needed)

Prerequisites (JDK 17, Android SDK command-line tools, `local.properties`) are in [Docs/SETUP.md](../Docs/SETUP.md), section 1.

```powershell
cd AndroidPilot_Phone
$env:JAVA_HOME = "C:\Program Files\Eclipse Adoptium\jdk-17.0.20.101-hotspot"
$env:ANDROID_HOME = "$env:LOCALAPPDATA\Android\Sdk"
.\gradlew.bat testDebugUnitTest assembleDebug        # unit tests + APK in app\build\outputs\apk\debug\
.\gradlew.bat installDebug                           # with the phone attached (USB debugging on)
```

## What the switches do (all apply on the next Start)

| Setting | Effect |
|---|---|
| Camera dropdown | which camera films the main picture (car stream and track camera): **Regular (back)** (default), **Wide angle (back)**, **Rear (front-side camera)**. A choice the phone does not offer is marked "not on this phone" (e.g. wide angle on a phone with a single back camera). The wide lens is found three ways: as a camera of its own, by zooming out below 1x (Android 11+), or as a lens inside the main camera (Android 9+). If the chosen camera reports an error or delivers no picture within 5 s, the app falls back by itself, finally to the regular camera. With the front-side camera as main picture, "Rear-view camera" adds the back camera. Tested on the Huawei nova 5T (regular 88°, wide 105°, front 93°; the lens-inside route and the fallback were forced for a test); other models are covered by unit tests only. The log line `cameras: ...` (tag `WebRtcStreamer`) lists what a phone offers |
| Mode dropdown | Baseline (libwebrtc Camera2, 30 fps, default), low-latency 30 fps, high-speed 120 / 240 fps (sends 60). A wide lens without a camera of its own always uses the app's own capture code |
| Preview | camera preview on the phone screen (off saves GPU and heat) |
| Spectators | the app joins the relay with `sfu: true`: it sends **one** stream to the relay's media forwarder, which copies it to the driver and to every spectator (VIEW page, split screens); with nobody watching the encoders are off and nothing is sent. An older relay ignores this and the phone works peer to peer as before |
| Sensors (accel + GPS) | data channel `telemetry` to the browser; GPS fixes also go to the relay for the map of all cars |
| Remote control (USB) | data channel `control` and the USB serial link to the bridge |
| Rear-view camera | front camera as a second video track (not possible on every phone, see the root README) |
| USB webcam (2nd stream) | a UVC webcam on the USB-OTG port as the second video track, in place of the rear-view camera (only one of the two can be on). 640x480 at 20 fps wanted; the app tries raw (YUYV) modes with the library's USB bandwidth fix and keeps the first one that delivers complete pictures. The webcam's "auto exposure priority" is switched off, otherwise it halves its frame rate in room light (picture gets darker instead). Measured on the Huawei nova 5T with a Logitech C270: 640x480@20 and @10, 640x360@15, 432x240@30 and 320x240@30 arrive complete; 640x360@20 / @30, 640x480@15 and 864x480@15 arrive cut off; MJPEG delivered nothing. At most 1.2 Mbit/s, H.264 on the hardware encoder (the "USB webcam: H.264" switch; off = VP8 in software). If the phone cannot start a second hardware encoder next to the main picture, the app notices (camera frames but nothing encoded for 8 s), switches the setting off and restarts the stream with VP8 by itself; the cockpit shows it where it shows the rear view. The phone has one USB port: use a (powered) OTG hub for the webcam and the controller board together. Needs the camera permission (Android requires it for USB video devices) and the USB permission for the webcam on first use (tick "use by default"). The debug overlay shows a `usbcam` line with the state (`opening`, `running`, `no usb webcam`, ...) |

All extras are off by default, so the negotiation is the same as in the frozen baseline while they are off.

## USB link to the bridge

* **Plug-in and permission.** The app declares the USB-serial chips of the supported boards (CH340 / CH341 / CH343 / CH9102, CP210x, FTDI, PL2303, Espressif CDC;
  list in `app/src/main/res/xml/device_filter.xml`). Plugging such a board in offers to open the app, and the permission dialog can be set to *use by default*,
  so no tap is needed on the car after the first time. The activity is `singleTask`: a plug-in while the app runs returns to it and does not start a second copy.
  If a dialog is declined, the panel shows *USB permission denied* and the debug button **Ask USB permission** asks again (a replug does too).
* **Safety.** 50 frames per second to the board; neutral and disarmed when no command is fresh (200 ms); the firmware has its own 250 ms failsafe.

## The two tabs

* **Stream:** the settings above, the URL, Start / Stop, the stream statistics and the preview.
* **USB debug** (landscape: controls left, live panel right): everything about the link to the board, so the Stream tab stays clean.

### USB debug tab

* **Start USB test:** runs only the USB link and the panel (**no stream**: no relay, camera or WebRTC). For the bench: cable, permission, board, buttons.
  Disabled while a stream runs; then the stream's own link is used (switch *Remote control (USB)* on before Start).
* **Ask USB permission:** after a denied dialog.
* **Panel (refreshed 4 times a second):** link state, commands per second, last firmware line, and the **arm / disarm round trip**: time from pressing Arm or Disarm
  to the first status line from the board that shows the new state (last and worst value, or "waiting for the board" if it was refused).
* **Debug mode** (switch, off by default, remembered): adds the active command source, received bytes and lines, **every USB device the phone sees** with its driver
  (`1a86:7523(Ch34x)` or `no driver`), how many `S` status lines arrived, the last 40 `# ...` log lines from the firmware (newest first; when the board switches from
  Wi-Fi to USB mode it replays its log, so boot and Wi-Fi events show up too), and **enables the drive buttons** (greyed out otherwise).
  The board and the phone are exclusive users of the board's radio: while this link is active the board's Wi-Fi is off (see the [bridge README](../AndroidPilot_Bridge/README.md)).
* **Drive buttons**, hold to drive: **Left / Right** (full steering), **Fwd / Rev** (throttle 10 / 15 / 20 / 25 %, never more than 25 %, the limit is in `DebugDrive.kt`),
  **Arm** (toggle; the board still demands a disarmed frame first and the throttle at neutral), **Lights**, **Disarm**.
  The buttons take over from the browser while a button is held or Arm / Lights is on, and hand back 200 ms after they go idle. Unplugging the board, leaving the
  app or switching the tab drops the button state: after a replug a deliberate Arm is needed.
* Wheels off the ground for the first test. Everything the board does can also be watched over Wi-Fi: [bridge status page](../AndroidPilot_Bridge/README.md).

The unit tests `DebugDriveTest` cover the button mapping, the throttle limit and the source selection.

## Track camera mode

The switch **Track camera (one stream, many viewers)** turns the phone into a camera for the track instead of a car camera. Start then films with the back camera (hardware H.264, 1280x720 at 30 fps, about
2 Mbit/s, a key frame every second) and sends **one** stream to the relay, which shows it to every viewer of the lobby (lobby page and cockpit, see the Cockpit README). It is the same URL field as for a car:
`ws://<relay>:8080/?lobby=Default&room=Turn3` becomes the track camera **Turn3** (`room` is the camera's name, a password is not needed and not sent; without a name the camera is called "Track").
No WebRTC, no USB link, no sensors in this mode. While nobody watches, no frames are sent (the status shows the viewer count); the first viewer makes the encoder send a key frame at once.
Written but **not run on a phone yet**: the app builds and the frame and URL helpers are unit tested; the relay and the browser side were tested end to end with a browser-encoded H.264 stream.
