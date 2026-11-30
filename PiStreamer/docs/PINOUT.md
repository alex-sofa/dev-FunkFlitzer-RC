# PiStreamer pinout (Raspberry Pi 4, H-bridge variant)

**Status: written, not wired up or run on hardware yet.** Pin numbers are BCM (GPIO) numbers; change them in `config.toml` (`[drive]`).

The Pi drives the logic inputs of the car's two driver chips directly, the same way ESPPilot does (see [ESPPilot/hardware/PINOUT.md](../../ESPPilot/hardware/PINOUT.md)
and STEERING.md there for the chips and their limits): forward = PWM on input A with B low, reverse = the other way, off = both low (coast).

| BCM | Header pin | Signal | Goes to | Part |
|---|---|---|---|---|
| GPIO17 | 11 | `drive_ina` | MX1919 INA1 + INA2 (tied together) | 1 kohm in series, at the Pi end |
| GPIO27 | 13 | `drive_inb` | MX1919 INB1 + INB2 (tied together) | 1 kohm in series, at the Pi end |
| GPIO22 | 15 | `steer_ina` | MX08L INA | 1 kohm in series, at the Pi end |
| GPIO23 | 16 | `steer_inb` | MX08L INB | 1 kohm in series, at the Pi end |
| GPIO24 | 18 | `led_pins` | LED cathode pad (low side) | direct; pulled low = on, left open when off |
| GND | 14 | ground | battery minus side of the car's ground | |

All five signal pins sit in one block of the header (pins 11 to 18), with a GND at pin 14 in the middle of it.

* **Boot behaviour:** GPIO9 to GPIO27 are pull-downs while the Pi boots and until PiStreamer starts, so the driver inputs stay low and nothing moves. Do not use
  GPIO2 to GPIO8 for motor inputs: they are pull-ups at power-up. If PiStreamer dies, the pins fall back to inputs (driver pull-downs: coast).
* **Levels:** the Pi gives 3.3 V, the car's logic ran at 3.0 V: the 1 kohm series resistors protect both sides.
* **PWM:** software PWM from lgpio, at most 10 kHz (`pwm_hz`): audible whine from the motors, harmless. A 20 kHz hardware PWM would need two more
  wires and a driver board with a PWM + direction input (TB6612 style); not built.
* **Power:** the Pi 4 and the C920 want a clean 5.1 V at 3 A (a buck converter from the battery, 470 to 1000 uF across its output). An under-voltage makes the Pi
  throttle and the USB camera glitch: the status line shows it (`pwr=` is the firmware's throttle flags, 0 is fine; bit 0 = under-voltage now, bit 16 = since boot).
  Motor supply and Pi supply share ground only.
* **Servo / ESC variant** (`mode = "servo"`): ESC signal on GPIO12 (pin 32), steering servo on GPIO13 (pin 33), 50 Hz, 1500 us centre. Both pins can do hardware PWM
  later; today lgpio generates the pulses.
* On a Raspberry Pi 5 set `gpiochip = 4`.
