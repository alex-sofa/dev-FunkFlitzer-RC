# Shared

What more than one project uses, kept in one place.

| Folder | What | Used by |
|---|---|---|
| `esp/` | PlatformIO library `AndroidPilotShared`: `src/protocol.h` (control frame parser), `src/webupdate.h` (web updater page), `ota_password.py` (takes the OTA password from `src/secrets.h` for `pio run -e ota -t upload`) | `AndroidPilot_Bridge` and `ESPPilot`, via `lib_extra_dirs = ../Shared` in their `platformio.ini` |
| `protocol/` | [PROTOCOL.md](protocol/PROTOCOL.md): the control frame and the status line, defined once; `vectors.txt`: reference vectors; `check_vectors.py`: independent check | the browser test, the phone test, the firmwares |

The two ESP projects stay separate: `AndroidPilot_Bridge` is the Wemos D1 mini on the MJX Hyper Go with a phone on the car, `ESPPilot` is the ESP32-S3
camera car without a phone. Only code that is really identical lives here; everything chip- or car-specific stays in its own folder.

Rules for changes: after editing anything in `esp/`, build **both** projects (`pio run -e d1_mini` in `AndroidPilot_Bridge`, `pio run -e esp32s3cam` in `ESPPilot`).
After changing the frame, update `protocol/PROTOCOL.md` and `vectors.txt`, then run `python Shared/protocol/check_vectors.py`, `npm test` in
`AndroidPilot_Cockpit` and `gradlew testDebugUnitTest` in `AndroidPilot_Phone`.
