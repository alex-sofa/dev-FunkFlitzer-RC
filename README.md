# RemoteStream

Android app that streams the camera over WebRTC (hardware H.264, tuned for low latency)
to a single browser receiver. Native Kotlin + libwebrtc.

```
android-remote-stream/
├── app/        Android app (Kotlin, minSdk 26)
└── server/     Node signaling relay + browser receiver (1 sender <-> 1 receiver)
```

## Status

| Part | State |
|---|---|
| `server/` signaling + receiver page | Tested (relay, single-slot rule, token, and a headless-Chromium WebRTC round trip) |
| `app/` Android code | **Written but not compiled or run** (no Android SDK / Maven access where it was authored). Expect to fix small API/version issues on first sync. |

## Run it

1. Server (on a PC on the same network, or a VPS for 5G):
   ```
   cd server
   npm install
   TOKEN=changeme PORT=8080 npm start
   ```
2. Receiver: open `http://<server-ip>:8080/?token=changeme` in Chrome/Edge.
3. App: open the project root in Android Studio, let Gradle sync, run on a real device
   (emulator cameras are not representative). Enter `ws://<server-ip>:8080/?token=changeme`, tap Start.

If Gradle sync can't find `io.getstream:stream-webrtc-android:1.3.8`, bump to the newest 1.3.x on Maven Central.
If there is no `gradlew`, Android Studio will use `gradle/wrapper/gradle-wrapper.properties`
(or run `gradle wrapper` once).

## Latency decisions already in the code

- Camera2 -> GL texture -> `MediaCodec` hardware encoder (shared EGL context, no CPU copies).
- H.264 preferred via `setCodecPreferences`.
- 720p requested at 60 fps; `MAINTAIN_FRAMERATE` so congestion costs resolution, not responsiveness.
- Bitrate capped at 4 Mbps (`WebRtcStreamer.MAX_BITRATE_BPS`) so the encoder cannot outrun the link.
- `WIFI_MODE_FULL_LOW_LATENCY` Wi-Fi lock, screen kept on.
- Receiver: `jitterBufferTarget = 0`, `playoutDelayHint = 0`, hardware-accelerated `<video>` playout.
- Both ends show live stats (codec, resolution, fps, kbps, RTT, encode time, jitter-buffer delay).

## Known gaps / next steps

- **5G / restrictive NATs:** add a TURN server in `WebRtcStreamer` (`iceServers`) and in `index.html`.
- **TLS:** the manifest allows cleartext `ws://` for LAN dev. Put the server behind HTTPS/WSS before exposing it.
- **Background streaming:** needs a foreground service (type `camera`); currently the screen must stay on.
- **Encoder tuning:** the Java `MediaCodec` wrapper in libwebrtc doesn't expose all low-latency keys
  (`KEY_LOW_LATENCY`, intra-refresh); next step is a custom `VideoEncoderFactory` if the encode time
  shown in the HUD is too high.
- **BLE / ESP32 control:** not included yet; planned as a separate service so it never shares a thread with video.
- **Measure glass-to-glass** by filming a ms-timer on the phone next to the receiver screen.
