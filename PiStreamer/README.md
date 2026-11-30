# PiStreamer: camera and drive link for a Linux single board computer

Baseline hardware: **Raspberry Pi 4** and a **Logitech C920** webcam. The Pi captures the camera with the least possible delay, sends the picture to our relay, and drives the car
from its own GPIO pins with the commands that come back from the Cockpit. It is a third kind of car next to [AndroidPilot_Bridge](../AndroidPilot_Bridge) (a phone) and
[ESPPilot](../ESPPilot) (an ESP32 camera board), and it does not share files with them. It speaks the relay's existing Wi-Fi camera protocol
([Relay/README.md](../Relay/README.md): "Two kinds of car", "UDP video"), so the **Cockpit, the VIEW page and the split screen work with it unchanged**.

**Default: H.264 over WebRTC**, exactly like the Android app (the Cockpit needs no change): one or more cameras (a USB webcam and a CSI camera side by side, "main" and "rear" picture),
the data channel `control` for the drive, a status line back, and **quality adaptation** to a weak link ([docs/H264.md](docs/H264.md)). MJPEG over UDP is only the wired fallback (`--video udp`).

**Status:** tried end to end against the real Cockpit in a browser, with synthetic cameras standing in: video from two cameras, the control channel and the status line, and the adaptation (a simulated 500 kbit/s limit took the main picture
from 1280x720 to 640x360 within about 10 seconds, and it was back at 720p30 about 40 seconds after the limit was lifted). 36 unit tests. **On the Pi 4 (2026-11-30, host pipilot, Raspberry Pi OS / Debian 13):** the Logitech C270 through `usbenc` (MJPEG 1280x720 at 30 fps, encoded with libx264 on the Pi) played in the real Cockpit over Wi-Fi: 29 fps, one key frame per second,
round trip 9 ms, the Pi at 1.3 of its 4 cores and 63 C without throttling; the x264 cost alone is 26 % of one core at 720p30 (8.6 ms per frame). **Not yet tried:** a webcam with its own encoder (C920), a CSI camera, the GPIO outputs, the service, the latency. Cameras: `kind = "usb"` (webcam with H.264: C920, C922, C930e), `"usbenc"` (without: C270, C310; encoded on the Pi), `"csi"` (Pi camera, Pi 4 hardware encoder).

## How it works

```
C920 (MJPEG, compressed in the camera)
   |  USB, V4L2 memory-mapped buffers (v4l2.py): one copy, the buffer goes straight back to the driver
   v
LatestFrame (frames.py): one slot, newest wins, no queue
   |
   v  UDP datagrams of 1400 bytes (key | frame id | fragment i of n | data)           WebSocket (relay.py): join, status, control frames
Relay  ------------------------------------------------------------------------------->  Cockpit (browser)
   ^                                                                                       |
   |  6-byte control frames A5 | seq | steer | throttle | flags | crc8                      |
   +---------------------------------<-----------------------------------------------------+
   |
Controller (control.py): arm rules, failsafe  ->  outputs.py: GPIO (lgpio): H-bridge PWM or ESC / servo pulses
```

* **No decoding, no encoding on the Pi.** The C920 delivers complete JPEGs; they are forwarded as they are. CPU load is a few percent.
* **No queue anywhere** (a queue is delay): the capture thread drops a picture that is still waiting when the next one arrives; the relay drops an incomplete picture when a
  newer one starts. The status line shows `age` (camera timestamp to "handed to the network", ms), `skip` and `over` (pictures dropped on the way).
* **Streams only while somebody watches** (`peer-joined` ... `peer-left`), but the camera keeps running, so the next viewer sees a picture at once.
* **Safety as in the car:** ARM is only accepted after a frame without ARM and with the throttle at neutral; no valid control frame for 250 ms, a lost relay connection or the last viewer
  leaving puts everything to neutral, disarmed, lights off. If the process dies, lgpio frees the pins; they fall back to inputs with the driver's pull-downs.
* C920 settings at start: `exposure_dynamic_framerate=0` (otherwise the camera lowers the frame rate in the dark), no autofocus hunting, 50 Hz mains filter.

## Install on the Pi (Raspberry Pi OS Bookworm)

```bash
git clone https://github.com/alex-sofa/dev-FunkFlitzer-RC && cd dev-FunkFlitzer-RC/PiStreamer
sudo bash deploy/install.sh          # python3-lgpio, picamera2, v4l-utils, /opt/pistreamer with a venv (aiortc, PyAV), systemd service
sudo nano /opt/pistreamer/config.toml   # relay host and room, drive pins
sudo iw dev wlan0 set power_save off    # only on Wi-Fi: power save adds latency and jitter
sudo systemctl start pistreamer && journalctl -u pistreamer -f
```

Without installing: `python3 -m pistreamer --config config.toml` (Python 3.11+; WebRTC needs `pip install aiortc av`, the GPIO `lgpio`; the MJPEG fallback needs neither). Try the link without a camera and without wiring:
`python3 -m pistreamer --source test --output none --room pi1` with `test_image` set in the config. Then open the Cockpit with `cockpit.html?room=pi1`.

**Use Ethernet if you can.** A C920 JPEG at 720p is 60 to 100 KB: 30 fps is 15 to 25 Mbit/s, fine on a wire, too much for a car on Wi-Fi. On Wi-Fi lower `camera.width / height` (640x480 is about 25 KB), set `send_fps`,
and read [docs/H264.md](docs/H264.md). The lessons from the ESP32 Wi-Fi tests apply: a strong signal does not mean a good uplink.

## Files

```
PiStreamer/
├── pistreamer/
│   ├── __main__.py   wiring: WebRTC mode (cameras, signaling, adaptation, status) or the MJPEG fallback; signals
│   ├── cameras.py    H.264 cameras: usb (own encoder), usbenc (C270: encoded on the Pi), csi (Picamera2), test; quality levels
│   ├── webrtc.py     WebRTC sender (aiortc, pass-through H.264, control data channel, link signals) and signaling.py (the relay socket)
│   ├── adapt.py      quality adaptation: link budget, ladders, hysteresis
│   ├── h264.py       Annex B helpers (NAL units, key frames, SPS / PPS in front of every key frame)
│   ├── v4l2.py       C920 capture over ioctl + mmap (ctypes), camera controls through v4l2-ctl, test source
│   ├── frames.py     LatestFrame (newest wins), UDP fragmenting, JPEG splitter
│   ├── relay.py      relay session: join as mjpeg sender, UDP / WebSocket video, status line, reconnect
│   ├── wsclient.py   WebSocket client (RFC 6455) in the standard library
│   ├── control.py    control frame parser (Shared/protocol), arming rules, failsafe
│   ├── outputs.py    H-bridge and servo outputs on lgpio, duty mapping and steering filter as in ESPPilot
│   └── config.py     defaults and TOML loading
├── tests/            36 tests, run anywhere (no camera, no GPIO): protocol, outputs, H.264, adaptation against a simulated link, the transcoding camera (needs PyAV)
├── deploy/           install.sh, pistreamer.service
├── docs/PINOUT.md    wiring (BCM pins, boot behaviour, power)
├── docs/H264.md      hardware H.264 plan, what ArduPilot setups do, three ways to our browser
└── config.example.toml
```

Tests: `python -m unittest discover -s tests -v` from this folder (checks the control frame vectors of `Shared/protocol/vectors.txt`, the WebSocket framing against the RFC examples,
the V4L2 ioctl numbers of a 64-bit kernel, arming and failsafe, the duty mapping, the pin logic with a fake GPIO).

## Open points

* First run with the real C920 and the GPIO wiring (nothing here has seen the hardware).
* First run with real cameras; the C920's bitrate and "key frame now" through its UVC extension unit; `request_keyframe()` on the CSI camera (Picamera2 version dependent). See [docs/H264.md](docs/H264.md).
* The motor PWM is the Pi 4's hardware PWM at 20 kHz (the two PWM channels, overlay `pwm-2chan`; each motor owns one channel and both its pins, the signal goes to input A for forward and input B for reverse, as on the ESP32; see docs/PINOUT.md). Without the overlay it falls back to lgpio software PWM (at most 10 kHz, audible).
