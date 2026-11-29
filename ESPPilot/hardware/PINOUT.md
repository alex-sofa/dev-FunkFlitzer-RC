# ESPPilot pinout, DC motor driver variant (cheap car with MX1919 + MX08L)

For the car whose original control chip is replaced by the ESP32: the ESP32 drives the inputs of the car's two driver chips directly. Background, chip
limits and the reasons are in [STEERING.md](STEERING.md); the drawing of the driver chips is [driver-chips.svg](driver-chips.svg).

**Status:** the firmware mode that uses these pins is written (`-DOUTPUT_HBRIDGE=1`, pins in `camera_pins.h`, motor test page `/drive`, see the README); compiled for both boards, **not run on hardware yet**.

## AI-Thinker ESP32-CAM (the board we start with)

![AI-Thinker ESP32-CAM: pinout for soldering](esp32cam-wiring.svg)

| ESP pin | Signal | Goes to | Part |
|---|---|---|---|
| IO12 | `DRIVE_INB` | MX1919 INB1 + INB2 (pins 3 + 7, tied together) | 1 kohm in series, at the ESP end |
| IO13 | `DRIVE_INA` | MX1919 INA1 + INA2 (pins 2 + 6, tied together) | 1 kohm in series, at the ESP end |
| IO2 | `STEER_INA` | MX08L INA (pin 2) | 1 kohm in series, at the ESP end |
| IO15 | `STEER_INB` | MX08L INB (pin 3) | 1 kohm in series, at the ESP end |
| IO4 | `LED_A` | LED cathode pad (low side, the LED resistor is on the car board) | direct |
| IO14 | `LED_B` | LED cathode pad (low side) | direct |
| 5V | power | 5 V output of the buck converter (input: the 2S battery, 8.4 V max) | 470 to 1000 uF across the buck output |
| GND | ground | buck minus and the battery-minus side of the car's ground | |

Not connected on this board: `SHUNT_VOLTAGE` (the board has no usable analog pin: ADC1 pins are taken by the camera and ADC2 fails while Wi-Fi runs) and the
battery divider pad (the voltage protection is dropped for now). Leave IO16, IO0, U0R, U0T, 3V3 and VCC alone.

Why these pins (the ESP32-CAM has only six free GPIOs, and they behave differently at power-up):

* **IO12** must be low at power-up (strapping pin; a high level makes the module fail to boot). The driver input's own pull-down (12 to 15 kohm) keeps it low.
* **IO2** must be low or open for flashing: it is pulled down by the driver input as well. If flashing fails, lift the IO2 wire for the moment.
* **IO15** is high during boot and **IO14** shows a short PWM burst at boot. That is harmless on `STEER_INB` (the steering twitches, the spring brings it back) and
  on `LED_B`; it would not be harmless on a drive input, which is why the drive inputs are on IO12 and IO13 (IO13 has no boot activity at all).
* **IO4** also drives the very bright flash LED through a transistor. `LED_A` uses IO4 as an open input when off (never driven high) and pulls it low to switch the
  car LED on.
* The 1 kohm resistors protect the driver inputs and the GPIOs (the car's logic level was 3.0 V, the ESP32 gives 3.3 V); the 12 to 15 kohm pull-down inside the
  chip still leaves about 3.0 V at the input.
* Pin order on the board: the order in the drawing is the commonly documented one; **check the printed labels (IO2, IO4, IO12 to IO15, 5V, GND) before soldering.**

Checks before the first power-up with the ESP32 connected: both driver chips tested with 2 AA cells (see STEERING.md), the 5 V from the buck measured with a meter,
polarity of the battery and of the buck output checked, motor supply of the car board **disconnected** for the first run of the ESP32 alone (nothing can move).

## ESP32-S3 camera board (S3-EYE pin layout, e.g. Freenove ESP32-S3-WROOM CAM)

![ESP32-S3 camera board: pinout for soldering](esp32s3-wiring.svg)

Listed **in the order of the two header rows** (vendor pinout, [tinkered.ai](https://tinkered.ai/components/esp32-s3-wroom-freenove)): hold the board so that the **3V3 / TX end is at the top**.
Left row from top to bottom: `3V3, EN, IO4, IO5, IO6, IO7, IO15, IO16, IO17, IO18, IO8, IO3, IO46, IO9, IO10, IO11, IO12, IO13, IO14, 5V`.
Right row from top to bottom: `IO43 (TX), IO44 (RX), IO1, IO2, IO42, IO41, IO40, IO39, IO38, IO37, IO36, IO35, IO0, IO45, IO48, IO47, IO21, IO20, IO19, GND`.
The layout is the one in `camera_pins.h` (ESP32-S3-EYE camera pins, shared by the Freenove board). **Check the printed labels on your board before soldering**; the row order is taken from the vendor's list, not measured on the board.

| Row, position from the top | ESP pin | Signal | Goes to | Part |
|---|---|---|---|---|
| left, 20 | 5V | power | 5 V output of the buck converter (or the board's 5V / VBUS pad) | 470 to 1000 uF across the buck output |
| right, 3 | IO1 | `SHUNT_VOLTAGE` | analog pad of the R050 shunt (RC low-pass already on the car board) | direct (ADC1) |
| right, 4 | IO2 | battery | pad of the battery voltage divider (1.639 V at 8.1 V) | direct (ADC1) |
| right, 5 | IO42 | `DRIVE_INB` | MX1919 INB1 + INB2 (pins 3 + 7, tied together) | 1 kohm in series, at the ESP end |
| right, 6 | IO41 | `DRIVE_INA` | MX1919 INA1 + INA2 (pins 2 + 6, tied together) | 1 kohm in series, at the ESP end |
| right, 9 | IO38 | `LED_A` | LED cathode pad (low side) | direct |
| right, 16 | IO47 | `STEER_INA` | MX08L INA (pin 2) | 1 kohm in series, at the ESP end |
| right, 17 | IO21 | `STEER_INB` | MX08L INB (pin 3) | 1 kohm in series, at the ESP end |
| right, 20 | GND | ground | buck minus and battery minus side | |

(`LED_B` on GPIO39 is not used any more: nothing to solder. IO48, right row position 15, is the board's own RGB LED, the second LED, nothing to solder either.)
Every motor and LED wire is on the right row. Not used: camera GPIO 4-13 and 15-18, USB 19 / 20, strapping 0 / 3 / 45 / 46, flash and PSRAM 26-37, the SD-card D0 line GPIO40, the serial
port 43 / 44 and GPIO48 (the RGB LED of the Freenove board).

Why these pins, and what to check on your board:

* GPIO1 and GPIO2 are ADC1 pins (ADC2 can fail while Wi-Fi runs): shunt and battery.
* The motor inputs are on GPIO47, 21, 41 and 42, which nothing else uses on this layout. **Check with a meter before connecting:** with the car board disconnected, each of
  these four pins must read about 0 V while the ESP is powered. A pull-up on a driver input would make a motor run.
* The external LED is on GPIO38, which is the SD-card CMD line of the Freenove board (the search result at esp3d.io and Freenove's documentation list
  GPIO38 to 40 for the SD slot and GPIO48 for the RGB LED). A pull-up there is harmless for a low-side LED (the anode is at 3.0 V, so the LED stays off), but **do not insert
  an SD card**. Off = open input, on = pin driven low.
* The 1 kohm resistors protect the driver inputs (the car's logic ran at 3.0 V; the ESP gives 3.3 V).
* Other boards (for example the XIAO ESP32S3 Sense: free pins D0 to D5 = GPIO1 to 6; D8 to D10 are the SD lines of its expansion board) need their own numbers: tell me the
  exact board and I draw it.
