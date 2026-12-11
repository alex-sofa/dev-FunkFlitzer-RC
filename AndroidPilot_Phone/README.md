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
| USB webcam (2nd stream) | a UVC webcam on the USB-OTG port as the second video track, in place of the rear-view camera (only one of the two can be on). 1280x720 at 30 fps wanted; the app tries MJPEG first, then raw (YUYV), then smaller sizes (640x480, 320x240, 160x120) and keeps the first one that delivers complete pictures. MJPEG works with the library AndroidUSBCamera 3.2.7 (it did not with UVCAndroid), see [USB webcam: what works and what does not](#usb-webcam-what-works-and-what-does-not). The webcam's "auto exposure priority" is switched off, otherwise it halves its frame rate in room light (picture gets darker instead). At most 2.5 Mbit/s, the picture keeps its size and the frame rate drops under load, H.264 on the hardware encoder (the "USB webcam: H.264" switch; off = VP8 in software). If the phone cannot start a second hardware encoder next to the main picture, the app notices (camera frames but nothing encoded for 8 s), switches the setting off and restarts the stream with VP8 by itself; the cockpit shows it where it shows the rear view. The phone has one USB port: use a (powered) OTG hub for the webcam and the controller board together. Needs the camera permission (Android requires it for USB video devices) and the USB permission for the webcam on first use (tick "use by default"). The debug overlay shows a `usbcam` line with the state (`opening`, `running`, `no usb webcam`, ...) |

All extras are off by default, so the negotiation is the same as in the frozen baseline while they are off.

## USB webcam: what works and what does not

**Known issue: MJPEG over USB is unreliable.** The app therefore uses raw (YUYV) pictures, which limits it to about 640x480 at 20 fps.
Measured only on a Huawei nova 5T (EMUI 10) with a Logitech C270 (`046d:0825`) and the library `com.herohan:UVCAndroid:1.0.13`.
Other phones and webcams are untested and may behave differently.

| Mode | Result | Frame rate delivered |
|---|---|---|
| YUYV 640x480 @20 (the app's choice) | works, complete pictures | 19.8 fps |
| YUYV 640x480 @10 | works | 9.9 fps |
| YUYV 640x360 @15, 432x240 @30, 320x240 @30 | complete pictures | |
| YUYV 640x360 @20 / @30, 640x480 @15, 864x480 @15 | **cut off** (lower part missing) | |
| MJPEG 160x120 @30 / @15 | complete, but too small for driving | 14 to 17.5 / 12.5 fps |
| MJPEG 320x240 @30 / @15 | **erratic**, mostly next to nothing | 0 to 7.8 / 0 to 1.2 fps |
| MJPEG 640x480 @30 | **erratic**: nothing in one run, a third to half of the checked pictures cut off in others | 0 / 18.4 / 20.5 fps |
| MJPEG 640x480 @15 / @5 | **fails**: nothing, or mostly cut off and black pictures | 0 or 14.9 / 0 fps |
| MJPEG 1280x720 @30 / @10 | **fails** | 1.8 / 0 fps |

Also needed to get this far: the library's low-level classes (its `CameraHelper` delivered no frames on this phone), the quirk `UVC_QUIRK_FIX_BANDWIDTH`,
"auto exposure priority" off, and a check that rejects cut-off pictures (a part that never arrived is flat black; real rows have noise, even in a dark room).

Side note, webcams with their own H.264 (not tested, prices seen 2026-12): the cheapest confirmed one was the 720p board camera
[ELP-USB100W04H](http://www.svpro.cc/product/svpro-h-264-hd-720p-usb-camera-module-usb2-0-ov9712-color-sensor-webcam-with-digital-audio-3-6mm-lens/) at about $33.
The app cannot use a camera's H.264 as it is.

### Likely cause

In the library source (`libuvc/src/stream.c`, function `uvc_fixup_video_ctrl`, read on its master branch) the bandwidth fix is applied **only to uncompressed
formats**. For MJPEG the USB payload size the webcam asks for is used unchanged; that probably selects a USB setting this phone cannot receive without losing data.
The library also passes incomplete pictures on without marking them. That the missing fix is the reason is **not proven**.

### Solved elsewhere? (read 2026-12, nothing tested yet)

* No report for Huawei / HiSilicon found.
* [saki4510t/UVCCamera](https://github.com/saki4510t/UVCCamera) and its descendant [AndroidUSBCamera](https://github.com/jiangdongguo/AndroidUSBCamera) (Apache-2.0)
  have a **bandwidth factor** (`setPreviewSize(..., bandwidthFactor)`, 0 to 1) that scales the payload size before the USB setting is chosen, whatever the format.
  This is the known version of step 1 below. AndroidUSBCamera has JitPack builds (3.2.7 is the newest successful one; contents not checked), so it may be testable without the NDK.
* UVCAndroid 1.0.13 queues at most 16 transfers of 4 packets (about 8 ms of USB time), the two older libraries up to 10 of 32. Whether that matters here is a guess.
* [Peter-St/Android-UVC-Camera](https://github.com/Peter-St/Android-UVC-Camera) ([F-Droid](https://f-droid.org/packages/humer.uvc_camera/), LGPL-2.1) is a test app with
  manual USB settings (alternate setting, packet size, packets per request, number of transfers).
* A [report on a MediaTek tablet](https://github.com/cornpip/flutter_ffi_uvc/issues/31) of broken MJPEG came from queuing 512 packets or more; UVCAndroid stays far below that.

### Test of the older library on the nova 5T (2026-12-11, scratch build, not in the app)

The AAR files of AndroidUSBCamera 3.2.7 (`libuvc`, `libuvccommon`, from JitPack, plus `com.elvishew:xlog`) replaced UVCAndroid in a copy of the app;
modes were run one after the other, 9 s each, complete pictures counted as before:

* **MJPEG arrived complete in every mode tried:** 320x240, 640x480, 800x600, 1280x720 and 1280x960, in two runs, 0 cut-off pictures. Raw 640x480 @30 was complete too
  (UVCAndroid cut it off even with its bandwidth fix).
* All modes came at about 15 fps, because that library cannot switch off the webcam's "auto exposure priority" (dim room). Not a USB limit.
* The **bandwidth factor made no difference** (1.0, 0.7, 0.5, 0.35, 0.25 gave the same result). So the factor is not what separates the two libraries.
  The queue sizes are: UVCAndroid queues 16 transfers of at most 4 packets, the older library 10 of up to 32. Not yet proven, it needs a build of UVCAndroid with other values.
* Not tested: the older library inside the real app (H.264 second track, restart, unplugging), other phones and webcams.

### Possible patch (not built)

1. `uvc_fixup_video_ctrl`: let the app force the payload size per transfer, for MJPEG too. It can travel in the upper 16 bits of the `quirks` value that
   `UVCParam` already hands down, so no Java or JNI signature changes (check the type and the other bits of `quirks` in `libuvc.h` first).
2. Log the negotiated payload size, the chosen alternate setting and the number of failed isochronous packets.
3. Drop MJPEG pictures that do not end with the JPEG end marker instead of showing them.
4. Try payload sizes (starting at 1024 bytes) per mode, each in at least three runs. Keep the patch only if MJPEG 640x480 @30 or better arrives complete every time.

Building it needs the Android NDK (not installed on the build PC) and the library source (Apache-2.0, native part built with `ndk-build`). The result would be a
locally built AAR in `app/libs`, with the patch file kept in this repository.

## USB link to the bridge

* **Plug-in and permission.** The app declares the USB-serial chips of the supported boards (CH340 / CH341 / CH343 / CH9102, CP210x, FTDI, PL2303, Espressif CDC;
  list in `app/src/main/res/xml/device_filter.xml`). Plugging such a board in offers to open the app, and the permission dialog can be set to *use by default*,
  so no tap is needed on the car after the first time. The activity is `singleTask`: a plug-in while the app runs returns to it and does not start a second copy.
  If a dialog is declined, the panel shows *USB permission denied* and the debug button **Ask USB permission** asks again (a replug does too).
* **Safety.** 50 frames per second to the board; neutral and disarmed when no command is fresh (200 ms); the firmware has its own 250 ms failsafe.

## The three tabs

* **Stream:** stopped, it shows the URL and the settings above. Streaming, it shows the **live view**: the camera preview with all the room there is (the Android system
  bars are hidden, a swipe brings them back). **Settings** in the top bar shows the settings page during a stream (only the preview and codec switches can be changed
  then), **Live view** returns. With the preview switched off, and in track camera mode, a note points to the Stats tab.
* **Stats:** the numbers, in two columns with sections and grey labels, refreshed once a second. Left: connection (peer, path, viewers, network) and the main camera
  (lens, capture mode, encoder, picture size, frame rates, bitrate, timing). Right: the USB webcam (**state, format and size, frames per second that really arrive from the
  webcam, auto exposure priority, pictures cut off**, what is sent, encoder), data channels, the USB link to the board, sensors and the phone (temperature, CPU, UI).

The top bar holds the three tabs, the status text and **Start / Stop**, and is there on every tab.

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
