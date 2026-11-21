# Working baseline: `baseline-v1`

Frozen state of the camera-to-browser path that is known to work on the LAN test setup.
Experimental pipelines must be added **next to** this path (selectable at runtime) and must never replace it.

- Git tag: `baseline-v1`
- Debug APK of this exact state: `baseline/remotestream-baseline-v1-debug.apk` (not in git, `*.apk` is ignored)
- Restore the source: `git checkout baseline-v1` (or `git worktree add ../baseline baseline-v1`). The tag predates the folder reorganisation:
  there the Gradle project is at the repository root and the relay is in `server/`.

## What the baseline is

| Part | Choice |
|---|---|
| Camera capture | libwebrtc `Camera2Enumerator` / `Camera2Capturer` (back camera), 1280x720, **30 fps** (requested 30 so the fixed [30,30] AE range is used) |
| Encoder | Hardware H.264 (`OMX.hisi.video.encoder.avc` on the test phone) via `DefaultVideoEncoderFactory`, zero-copy GL texture path |
| Bitrate | start 2.5 Mbps, min 1 Mbps, max 4 Mbps, `MAINTAIN_RESOLUTION` |
| Network | libwebrtc **network monitor disabled** (`Options.disableNetworkMonitor`): on the test phone (Huawei nova 5T, EMUI 10) the monitor reports 0 networks and no ICE candidates are gathered |
| Signaling | Node relay with rooms (`?room=car1`), max 4 rooms, STUN + optional coturn credentials |
| Receiver | Browser page, jitter buffer target 0, optional ms timer (`&timer=1` / key `T`) |
| Phone UI | URL field, preview switch, stream and device debug panel |

## Measured with this baseline (LAN, `streamhost`)

- Resolution/fps: 1280x720 requested, camera delivers 30 fps.
- App: encode and send time below 10 ms. Browser: about 30 ms (jitter buffer + decode).
- Glass-to-glass (filming the browser ms timer): **about 250 ms**. The unexplained part (about 150 ms) is
  suspected to be the camera pipeline of the phone (exposure + ISP + vendor processing).

## Rules for future work

1. Do not change the default path in code paths used by this baseline without a new tag.
2. New acquisition pipelines go behind a switch (the app has one for the experimental camera; default = baseline).
3. When a new pipeline proves better, tag it (`baseline-v2`) instead of overwriting `baseline-v1`.
