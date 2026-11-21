# Control frame (browser → car), the one definition

Used by the browser (`AndroidPilot_Cockpit/public/control.js`), the phone app (`ControlFrame.kt`) and both ESP firmwares
(`Shared/esp/src/protocol.h`, used by `AndroidPilot_Bridge` and `ESPPilot`). Change it here first, then in all four.

## Frame (6 bytes, same everywhere)

| Byte | Meaning |
|---|---|
| 0 | `0xA5` sync |
| 1 | sequence number (u8, wraps) |
| 2 | steering, int8, −100…+100 percent (+ = right) |
| 3 | throttle, int8, −100…+100 percent (+ = forward) |
| 4 | flags: bit0 = ARM, bit1 = LIGHTS (independent of ARM; switched off by the firmware on failsafe) |
| 5 | CRC-8, polynomial 0x07, init 0, no reflection, over bytes 0…4 |

Values outside −100…+100 are clamped by the encoder. The parser is tolerant of garbage between frames (for example the ESP8266 boot
message) and of lost bytes: it resynchronises on the next sync byte with a valid CRC.

## Reference vectors: [vectors.txt](vectors.txt)

One line per vector: `seq steer throttle flags : the 6 bytes`. Who checks them:

| Implementation | Check |
|---|---|
| independent reference | `python Shared/protocol/check_vectors.py` |
| browser | `AndroidPilot_Cockpit/test/test-control.js` (`npm test` in `AndroidPilot_Cockpit`) |
| phone app | `ControlFrameTest.kt` (`gradlew testDebugUnitTest` in `AndroidPilot_Phone`) |
| firmware | no host test yet (same algorithm in `protocol.h`; verified on hardware) |

## Status line (firmware → app/browser)

A text line about every 200 ms, for example `S armed=1 fs=0 steer=12 thr=40 lt=0 wifi=1 ok=1234 age=8 bad=0`
(`fs=1` = failsafe active, `age` = ms since the last valid frame, `bad` = bytes the parser threw away). In debug mode the line gets
` dbg=1 lm= rx=` appended. The AndroidPilot app shows it in its debug panel and forwards it to the browser HUD about once a second.
