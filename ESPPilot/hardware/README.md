# ESPPilot hardware

The hardware choices for the Wi-Fi-only car: what was selected, why, what is still open, how it is wired and powered.
The firmware side is in [../README.md](../README.md); the phone variant's car is documented in [Hardware_Docu](../../Hardware_Docu/README.md).

## Selected hardware (baseline)

| Part | Choice | Status | Why |
|---|---|---|---|
| **Controller + camera** | **ESP32-S3 camera board** ("ESP32-S3-CAM": ESP32-S3 with PSRAM and an OV2640 camera) | owned | camera port with DMA, PSRAM for frame buffers, Wi-Fi on the chip, hardware PWM for servo / ESC / lights, OTA; about €10-20 |
| **Drive** | **mini brushed ESC** (RC type: servo-style input, 1500 µs neutral, forward / brake / reverse) | to buy | cheap, standard signal, one PWM pin; the firmware's arming and failsafe logic is built for it |
| **Steering** | **servo** (the donor car's if it has one, otherwise a 9 g micro servo); **baseline decision**, fallbacks for cheap coil / motor steering in [STEERING.md](STEERING.md) | to check / buy | one PWM pin, no driver electronics, proportional |
| **Chassis, motor, battery** | **a cheap RC car, disassembled** (its original receiver / driver board is removed) | to buy | mechanics for a few euros; the electronics are replaced |
| **Power for the board and servo** | **5 V buck converter, 2-3 A** from the car battery | to buy | the ESC's own 5 V output is too weak and noisy for Wi-Fi + camera + servo |
| **Rail buffer** | **capacitor 470-1000 µF**, 10 V or more, across the 5 V rail near the board | to buy | absorbs servo current spikes (brown-outs stop the picture and reset the board) |
| **Lights** | LED bar or LEDs with a transistor on GPIO21 | optional | the firmware has a lights output (servo-style pulse; plain LEDs need a transistor) |

**Not in this variant:** GPS, accelerometer, rear camera, phone. (The ESP32-S3 has free pins for a GPS module and an I²C accelerometer if
they are wanted later.)

## Why this and not something else

| Considered | Verdict |
|---|---|
| **ESP32-S3 camera board** | **chosen**: best value per working video system, native camera interface, enough RAM, mature drivers |
| ESP32-CAM (the older AI-Thinker board) | works too and is cheaper (about €7-10) but older ESP32, little RAM per frame, few free pins, weaker camera link; a fallback |
| Raspberry Pi Pico W / Pico 2 W + camera | rejected for video: 264 KB RAM (520 KB on the Pico 2), no camera interface, slower Wi-Fi chip; it would be a good *controller* but not the camera |
| Raspberry Pi Zero 2 W + camera | the quality tier (hardware H.264, WebRTC, reuses the whole Cockpit unchanged) but about €45-60 and heavier on power; a possible later variant |
| Luckfox / OpenIPC style boards | very low latency possible, but less documented; not for a first build |

Expected picture: MJPEG, VGA about 20 fps. Delay estimate about 100-200 ms (**not measured yet**; measure with the Cockpit's timer, see the project README).

## Open items to fill in when the parts are in hand

| Item | Value |
|---|---|
| Exact camera board (vendor / model, flash + PSRAM size, camera sensor) | _?_ (decides the pin preset in `camera_pins.h` and the memory settings in `platformio.ini`) |
| Does the board's USB port go to a USB-UART chip or directly to the ESP32-S3? | _?_ (serial monitor / flashing; native USB needs `-DARDUINO_USB_CDC_ON_BOOT=1`) |
| Donor car (make, model, scale) | _?_ |
| Donor car battery (type, cell count, voltage, capacity) | _?_ |
| Motor (brushed DC; voltage, stall current if known) | _?_ |
| Steering of the donor car: servo, or a coil / small motor that only goes left-centre-right? | _?_ (baseline is a servo; if the donor has a coil / motor, fit a micro servo or see [STEERING.md](STEERING.md)) |
| ESC (make, model, voltage and current rating, has a BEC?, needs a neutral calibration?) | _?_ |

## Wiring

```
 car battery ──► ESC ──► brushed motor
      │           └─ signal wire ◄── GPIO2  (throttle)       ESC's red wire (BEC +5 V): leave UNCONNECTED
      │                                                      (two supplies on one rail fight each other)
      └──► 5 V buck ──► ESP32-S3 5V pin        ─┐
                   └──► servo +                 ├─ all grounds joined: battery −, ESC black wire, buck −, board GND, servo −
 steering servo signal ◄── GPIO1  (steering)    ─┘
 lights (LED bar / transistor) ◄── GPIO21
 capacitor 470-1000 µF across buck output (+ / −), close to the board
```

| Function | GPIO | Signal |
|---|---|---|
| steering servo | 1 | 50 Hz, 1500 µs centre, ±400 µs at full lock (`STEER_RANGE_US`) |
| brushed ESC | 2 | 50 Hz, 1500 µs neutral, ±250 µs at full throttle to start with (`THROTTLE_RANGE_US`) |
| lights | 21 | 1000 / 2000 µs pulse (assumption, `LIGHTS_OFF_US` / `LIGHTS_ON_US`) |

All three are free on both camera presets and are 3.3 V outputs. The camera uses GPIO 4-13, 15-18 (ESP32-S3-EYE layout) or 10-18, 38-40, 47, 48 (XIAO
Sense layout); GPIO 0, 3, 45, 46 are strapping pins, 19 / 20 are USB, the octal PSRAM and flash use 26-37. Change the pins in `config.h`.
**Check the camera pins against your board's schematic** before the first power-up of the camera.

## Power budget (typical, to be checked with a meter)

| Consumer | Current |
|---|---|
| ESP32-S3 + camera + Wi-Fi streaming | about 300-400 mA, peaks above 500 mA |
| steering servo | about 100 mA idle, 500 mA to 1 A when moving or stalled |
| LEDs (lights) | depends on the bar |
| **5 V rail total** | plan for **2 A**, hence a 2-3 A buck converter |
| motor | straight from the battery through the ESC, not through the buck |

The buck converter's input must match the battery (check its maximum input voltage; a mini ESC is often limited to 2S, 8.4 V). Use a fuse or a protected
charger, and disconnect the battery when working on the car.

## Bring-up order

1. Board alone on USB: flash, serial monitor, camera and Wi-Fi come up (no motor, no servo).
2. Add the buck converter and capacitor; power the board from the battery side, check the 5 V rail with a meter.
3. Servo on GPIO1: moves with the Cockpit's steering, centres at boot.
4. ESC on GPIO2 **with the motor disconnected or the wheels off the ground**: neutral tone at power-up, then throttle with the car armed.
5. Lights, then the whole car on the ground with a small `THROTTLE_RANGE_US`.

## Wiring diagram

Not drawn yet; the table above is the reference. The Wemos D1 mini variant (a different project, AndroidPilot_Bridge) has a drawing in
[Hardware_Docu/esp-wiring.svg](../../Hardware_Docu/esp-wiring.svg); a drawing for this board is worth adding once the exact board and ESC are known.
