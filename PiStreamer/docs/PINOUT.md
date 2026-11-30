# PiStreamer pinout (Raspberry Pi 4, H-bridge variant, hardware PWM)

**Status: written, not wired up or run on hardware yet.** Pin numbers below are physical header pins with their BCM (GPIO) numbers; the BCM numbers are the defaults in
`config.toml` (`[drive]`).

![Raspberry Pi 4 header: wires in the order of the ESP32-S3 wires](pi4-wiring.svg)

The Pi drives the logic inputs of the car's two driver chips directly, exactly like ESPPilot (see [ESPPilot/hardware/PINOUT.md](../../ESPPilot/hardware/PINOUT.md)
and STEERING.md there for the chips and their limits): **20 kHz PWM on input A with input B low for forward, on input B with input A low for reverse**, duty 50 to 100 %
(the Cockpit's 0 to 100 % maps onto it), both low = off (coast). The PWM comes from the Pi 4's hardware PWM.

## How two hardware channels serve four inputs

The Pi 4 has two hardware PWM channels, and each of them can be connected to **two** header pins: channel 0 to GPIO12 and GPIO18, channel 1 to GPIO13 and GPIO19.
Only one input of a motor carries a signal at any time, so each motor owns one channel and **both of its pins**; PiStreamer connects the channel to input A (forward) or
to input B (reverse), and holds the other pin low. The signal moves like this (`GpioMem` in `outputs.py`, the pin function select register through `/dev/gpiomem`):
PWM off, the old pin low, the new pin connected to the channel, PWM on. The driver never sees both inputs high.

These four pins are the only header pins that can carry hardware PWM, so they are fixed: drive = channel 0 (GPIO12 + GPIO18), steering = channel 1 (GPIO13 + GPIO19).

## The wires

Hold the Pi with the header at the top edge and pin 1 (3V3) at the top left.

| Header pin | BCM | Signal | Goes to | Part |
|---|---|---|---|---|
| 12 | GPIO18 | `drive_inb` (PWM channel 0) | MX1919 INB1 + INB2 (pins 3 + 7, tied together) | 1 kohm in series, at the Pi end |
| 32 | GPIO12 | `drive_ina` (PWM channel 0) | MX1919 INA1 + INA2 (pins 2 + 6, tied together) | 1 kohm in series, at the Pi end |
| 33 | GPIO13 | `steer_ina` (PWM channel 1) | MX08L INA (pin 2) | 1 kohm in series, at the Pi end |
| 35 | GPIO19 | `steer_inb` (PWM channel 1) | MX08L INB (pin 3) | 1 kohm in series, at the Pi end |
| 36 | GPIO16 | `led_pins` | LED cathode pad (low side) | direct; pulled low = on, left open when off |
| 34 | GND | ground | battery minus side of the car's ground (any other GND pin works too) | |
| 2 | 5V | power | 5 V output of the buck converter (470 to 1000 uF across it) | the Pi's supply |
| 6 | GND | power | buck converter minus | |

The wire order top to bottom is as close to the ESP32-S3 harness (INB, INA, LED, STEER_INA, STEER_INB, GND) as the fixed PWM pins allow: the drive pair is INB on pin 12 and INA
on pin 32, the steering pair and the LED sit together at the bottom of the header (pins 33 to 36, GND in between).

Not connected on the Pi: the ESP32-S3's `SHUNT_VOLTAGE` and battery pads. The Pi has no analog input, so leave those two wires open (a later ADS1115 on the I2C
pins 3 and 5 could read them; not built).

## One-time setup on the Pi

The PWM peripheral has to be switched on in the device tree. `sudo bash deploy/install.sh` does this; by hand:

```
# /boot/firmware/config.txt
dtoverlay=pwm-2chan,pin=18,func=2,pin2=13,func2=4
```

then reboot. `ls /sys/class/pwm/pwmchip0` shows `npwm` = 2 afterwards. PiStreamer sets period and duty through the kernel's sysfs PWM (`/sys/class/pwm/pwmchip0/pwm0` and `pwm1`)
and moves the signal between the two pins of a channel through `/dev/gpiomem`; the user must be in the `gpio` group (the installer does that, and adds udev rules that hand
the PWM files to that group). The overlay only switches the PWM channels on; the pins themselves are handled by PiStreamer.

* **No overlay or no permission:** PiStreamer says so in its log and falls back to software PWM (lgpio, at most 10 kHz) on the same pins. `pwm = "software"` in `config.toml`
  forces that mode (it then also works with any other pins).
* **The hardware keeps running when the program dies** (a crash or `kill -9`; a normal stop switches everything off first). The service therefore switches both PWM channels
  off again after every stop (`ExecStopPost` in `deploy/pistreamer.service`). Started by hand (nohup), there is no such net: stop it with SIGTERM / Ctrl-C.
* **Raspberry Pi 5:** its PWM and GPIO block are different (RP1). Not set up: use `pwm = "software"` and `gpiochip = 4` there.

## Checks and notes

* **Boot behaviour:** GPIO9 to GPIO27 are pull-downs while the Pi boots and until PiStreamer takes over, so the driver inputs stay low and nothing moves. All five
  signals are in that range. Do not use GPIO2 to GPIO8 for motor inputs: they are pull-ups at power-up. If PiStreamer dies, the inputs of the PWM channels idle low
  (PWM off) or fall back to pull-downs.
* **Before connecting the car board:** with PiStreamer running and disarmed, each of the four motor pins (12, 32, 33, 35) must read about 0 V against GND. A pull-up on a driver input would make a motor run.
* **Levels:** the Pi gives 3.3 V, the car's logic ran at 3.0 V: the 1 kohm series resistors protect both sides.
* **Power:** the Pi 4 and the webcam want a clean 5.1 V at 3 A (a buck converter from the battery, 470 to 1000 uF across its output). An under-voltage makes the Pi
  throttle and the USB camera glitch: the status line shows it (`pwr=` is the firmware's throttle flags, 0 is fine; bit 0 = under-voltage now, bit 16 = since boot).
  Motor supply and Pi supply share ground only.
* **Servo / ESC variant** (`mode = "servo"`): ESC signal on GPIO12 (pin 32), steering servo on GPIO13 (pin 33), 50 Hz, 1500 us centre; generated by lgpio.
  (Do not combine it with the PWM overlay.)

The drawing is generated by `make_wiring_svg.py` in this folder (edit the table at its top, run it, commit the SVG).
