# AndroidPilot_Bridge pinout, H-bridge car on a Wemos D1 mini (ESP8266)

For a car whose DC motors sit behind driver chips with logic inputs (MX1919 drive, MX08L steering; the same car as [ESPPilot](../../ESPPilot/hardware/PINOUT.md)).
The D1 mini replaces the car's own control chip and drives the inputs of the two driver chips directly. The phone talks to it over USB serial, the board is powered by
the phone: **no 5 V wire to the car, only GND and the signal wires.**

Build and flash: `pio run -e d1_mini_hb -t upload` (later over Wi-Fi: `-e ota_hb`). The pins are defined in [`src/car_hbridge.h`](../src/car_hbridge.h).

**Status:** compiles for the D1 mini and the ESP32-S3, **not run on hardware yet.**

![Wemos D1 mini: pinout for soldering](d1mini-hbridge-wiring.svg)

Hold the board with the ESP-12F antenna at the top and the USB-C port at the bottom. Left row top to bottom: `RST, A0, D0, D5, D6, D7, D8, 3V3`.
Right row top to bottom: `TX, RX, D1, D2, D3, D4, G, 5V`. **Check the printed labels on your board before soldering.**

| D1 mini pin | GPIO | Signal | Goes to | Part |
|---|---|---|---|---|
| D1 | 5 | `DRIVE_INA` | MX1919 INA1 + INA2 (pins 2 + 6, tied together) | 1 kohm in series, at the ESP end |
| D2 | 4 | `DRIVE_INB` | MX1919 INB1 + INB2 (pins 3 + 7, tied together) | 1 kohm in series, at the ESP end |
| D5 | 14 | `STEER_INA` | MX08L INA (pin 2) | 1 kohm in series, at the ESP end |
| D6 | 12 | `STEER_INB` | MX08L INB (pin 3) | 1 kohm in series, at the ESP end |
| D7 | 13 | `LED_A` | LED cathode pad (low side, the LED resistor is on the car board) | direct |
| D0 | 16 | `LED_B` | LED cathode pad (low side) | direct |
| A0 | ADC | battery | pad of the battery voltage divider (1.639 V at 8.1 V) | direct |
| G | | ground | battery minus side of the car | |

Not connected: the **shunt** (motor current): the ESP8266 has only one analog input, which is used for the battery. `-DPIN_SHUNT=A0 -DPIN_VBAT=-1` reads the shunt
instead. The ESP32-S3 build has both (`esp32s3_hb`: shunt GPIO1, battery GPIO2).
Not used: D3 / D4 / D8 (GPIO0 / 2 / 15, boot strapping; D4 is the on-board LED, the Bridge's status LED), TX / RX (the USB serial chip), RST, 3V3, 5V.

## What the signals do

* One motor = two inputs: INA PWM + INB low = one way ("forward" / "right"), INB PWM + INA low = the other, both low = coast (the steering spring centres it).
* PWM 20 kHz, 10 bit. The Cockpit's command 0..100 % becomes duty 50..100 % (the motors need about 50 % to move), with dead zones of 3 % (drive) and 5 % (steering).
  A quick fall of the steering command releases it to zero at once, as in ESPPilot.
* Both LEDs follow the lights switch: on = pin driven low, off = pin open (never driven high).
* Status line to the app: `... cur=<mA> vbat=<mV>` (`-1` = no reading; on the D1 mini `cur` is always `-1`).

## Things to check on your board

* **The four motor pins must read about 0 V** (meter) while the board is powered and the car board is disconnected: a pull-up on a driver input would make a motor run.
  GPIO4, 5, 12, 13 and 14 are plain inputs at reset; GPIO16 (D0) is the LED output and idles open.
* **A0 loads the car's divider.** The D1 mini feeds A0 through its own 220 kohm / 100 kohm divider (0 to 3.2 V at the pin, 320 kohm to ground). Measure the pad voltage with and
  without the board connected and set `-DHB_VBAT_RATIO=<pad voltage / battery voltage>` (default 0.2023 is for an unloaded pad).
* The car's logic runs at 3.0 V and the ESP gives 3.3 V: the 1 kohm resistors protect the driver inputs.
* **Direction:** if a motor runs the wrong way swap its INA / INB wires, or build with `-DHB_STEER_INVERT=0` / `1` and `-DHB_DRIVE_INVERT=0` / `1`
  (default: steering inverted, as measured on the ESPPilot car, drive not inverted).
* **PWM quality:** the ESP8266 generates the PWM in software, so its edges can jitter. If the motors stutter or whine, try `-DHB_PWM_HZ=1000`.
* First run: wheels off the ground and the motor supply of the car board disconnected, so nothing can move; then connect it and test with the drive test of the status page
  (`http://rc-car.local/car`, debug mode).
