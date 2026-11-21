# ESPPilot steering: decision and fallbacks

## Decision

**Baseline: a steering servo** (the donor car's, or a 9 g micro servo fitted to its steering linkage), driven by GPIO1 with the usual 50 Hz RC pulse.
Nothing else is needed in the firmware for this: steering is proportional, and the Cockpit already sends a proportional value.

## Why this needs a decision at all

Cheap toy-grade RC cars usually do **not** have a servo. They steer with a small coil or a tiny gear motor that only pushes left, pushes right, or
lets go, driven by an H-bridge on the car's own receiver board. That board is removed in this project, so its steering part would need another driver.
Hobby-grade cars (roughly 1/18 scale and up) normally have a real servo and ESC.

## First step with a donor car: which kind is it?

Disconnect the steering part from its board and touch it briefly to a battery (about 3-4.5 V, only for a moment or with a resistor):

* kicks to one side and **springs back** when released: a coil, or a motor with a return spring;
* runs to a stop and **stays** there: a gear motor with end stops and no spring;
* a normal three-wire servo with a small circuit board: use it as it is.

## Options

| Option | Cost | Steering | Effort |
|---|---|---|---|
| **A. Servo** (donor's or a 9 g micro servo) | about €2 | proportional | mechanical: a linkage; no firmware change. **Chosen as the baseline** |
| B. Keep the coil / motor, drive it from a small H-bridge (DRV8833 or MX1508) | about €1 | spring return: roughly proportional with PWM; end stops: left / centre / right only | 2 pins and a firmware mode (not written) |
| C. B plus a potentiometer on the steering for closed loop | about €2 | proportional | more mechanics and tuning |
| D. Choose a donor car that already has a servo | a few euros more | proportional | none |

## If the servo turns out not to fit (fallback B, not implemented)

A steering-mode setting in `config.h`: servo (today), H-bridge with PWM, or H-bridge with three states.

* two GPIOs to the H-bridge inputs (e.g. GPIO1 and GPIO14, both free on the supported camera presets);
* steering percent → PWM duty on one input, direction by which input is used; a dead zone of about ±10 %; in three-state mode a threshold of about ±30 %;
* **both inputs low = free-wheeling**: the failsafe and the safe-stop let a spring-centred steering return to the middle;
* the H-bridge must match the steering part's voltage and current (check with a meter: coils can draw 0.5-1 A); give it the 5 V rail with the capacitor, or the
  battery if the part is rated for it;
* PWM frequency: about 1-5 kHz for a coil, about 20 kHz for a small motor to avoid whine.

The Cockpit needs no change for any of these.

## Donor car findings (checked on the real car, 2026-11-17)

Reported by the owner after opening the cheap car:

* **Two brushed DC motors, no servo, no ESC.** The steering is a DC motor too (so the question "servo or coil" above is answered: it is a DC motor).
* **Drive motor:** driven by an **MX1919** on the car's board. The motor resistance measured **below 1 ohm with the IC still connected**, and a
  **R050 shunt (0.05 ohm)** sits on this bridge.
* **Steering motor:** driven by its own **MX08L** driver chip (the LCSC part C5119041 matches).
* **Both channels of the MX1919 drive the one motor in parallel.**
* **Steering motor resistance: about 6 ohm** (measured with the IC connected, so it includes the bridge's own 0.35 ohm). Stall current is therefore about 1.1 A
  at 7 V and about 1.4 A at 8.4 V (a full 2S pack), against the MX08L's 1.0 A continuous / 1.5 A peak and its recommended supply of at most 8 V (absolute
  maximum 8.5 V). Full duty is fine for short holds; plan a cut-off after a few seconds at full lock and a configurable duty cap (about 85 %). Battery
  voltage still to be confirmed (fully charged).
* **The steering has a return spring to the middle** (owner, 2026-11-17). So the motor only pushes against the spring and the steering centres itself when
  the motor is released (both inputs low = coast).
* **VCC (logic supply) is open on both driver chips.** The chips run from the logic level on their inputs (the datasheet of the MX08L says VCC may be left
  open if the inputs are above 2.4 V; the MX1919 datasheet does not say, but the car works that way).
* **Logic level of the original controller and its signals: 3.0 V.**
* **The car board itself survived the accident** (checked: the 3 V regulator output is fine, no excessive current on the pins). The car's 3.0 V regulator was made for the old control chip only and is **not** used for the ESP32 (3.0 V is below the comfortable range, and its current rating is unknown): the ESP32 board is powered from the battery through a 5 V buck converter, see the power budget in README.md.
* **Battery: two 3.7 V LiPo cells in series (2S): 8.4 V full, about 6 V empty.** Within the MX1919's recommended 9.6 V; slightly above the MX08L's
  recommended 8 V (absolute maximum 8.5 V), as in the original design (optional: a Schottky diode in the MX08L supply drops about 0.4 V). The 5 V buck converter must
  accept 8.4 V. A LiPo must not be run flat: read the battery voltage through a divider (for example 100 kohm / 47 kohm, 8.4 V gives about 2.7 V) on an ADC1 pin.
* **Signals on the right-hand pads of the destroyed control chip's footprint** (owner's list, 2026-11-17): `STEER_INA`, `STEER_INB`, `DRIVE_INA`, `DRIVE_INB`,
  `SHUNT_VOLTAGE` (analog), `LED_A`, `LED_B`. That is 4 motor outputs, 2 LED outputs and 1 analog input (7 GPIOs, plus one for the battery voltage); the GPIO
  numbers depend on the camera board.
* **The LEDs are wired low-side:** anode to a supply, cathode to the chip's pin, so the pin sinks the current (low = on). A GPIO can do that directly if the
  anode supply is at most about 3.3 V and the current is at most 10 to 20 mA (off = high or high-impedance, PWM dimming possible). If the anode is on the
  battery or the current is higher, use a small logic-level N-FET per LED (GPIO through about 100 ohm to the gate, 100 kohm gate pull-down, drain to the LED
  cathode, source to GND). To measure: the voltage at the LED anode and the LED resistor value.
* **LED anodes are supplied by the car's 3 V converter** (owner, 2026-11-17), so a GPIO can sink the LED current directly (low = on, input / high-impedance =
  off, PWM dimming possible); that converter therefore stays connected to the battery, but is still not used for the ESP32.
* **`SHUNT_VOLTAGE`:** the R050 shunt with an RC low-pass already on the board before the pad: about 50 mV per amp (steering stall about 55 mV, drive motor at
  3 A about 150 mV). An ESP32 ADC is poor at the bottom of its range: read it directly with oversampling and a zero-current baseline for rough overcurrent
  detection, or amplify it (about x10 op-amp or a current-sense chip) for better readings.
* **Battery divider pin:** 1.639 V at 8.1 V battery (ratio about 0.2023): 1.70 V at 8.4 V, 1.21 V at 6 V. Read with 12 dB attenuation on an ADC1 pin and calibrate
  on that point; add 100 nF at the pin if the divider resistors are above about 50 kohm.
* **Pin budget:** 4 motor outputs + 2 LED outputs + 2 analog inputs (shunt, battery) = 8 GPIOs. Both analog inputs on ADC1 pins (GPIO1-10 on the S3; ADC2 can fail
  while Wi-Fi runs). The AI-Thinker ESP32-CAM has too few free pins for this: an ESP32-S3 camera board is needed.
* **The original control chip is destroyed** (7 V from the battery was shorted onto one of its logic inputs while opening the car). It is removed anyway, but
  its PWM frequency and steering behaviour can no longer be measured; the frequency is chosen by us (see below).

What the datasheets say (read 2026-11-17: Mixic MX08L Rev1.02 from LCSC C5119041, MX1919 Rev1.0 from github.com/microrobotics/MX1919-DIP; both Chinese, translated).
Pinouts, truth table and limits are in the drawing below:

![MX08L and MX1919 pinouts and connection to the ESP32](driver-chips.svg)

* **MX08L (steering): one H-bridge, SOP-8.** Motor supply 2 to 8 V, logic supply VCC 2 to 5 V, **1.0 A continuous, 1.5 A peak**, on-resistance 0.35 ohm,
  no short-circuit protection. Inputs INA (pin 2) and INB (pin 3) have a 15 kohm pull-down; input high is at least 0.6 x VCC.
* **MX1919 (drive): two H-bridges, DIP-16.** Motor supply 2 to 9.6 V, logic supply 1.8 to 5 V, **1.6 A continuous per channel with both channels in use, 2.3 A
  with one channel, 3.5 A peak**, on-resistance 0.32 to 0.41 ohm. Inputs INA1/INB1 (pins 2, 3) and INA2/INB2 (pins 6, 7); input high at least 2 V; the
  **absolute maximum input voltage is VCC**, so a 3.3 V GPIO on a chip whose VCC is below 3.3 V is over the limit (measure VCC on the car).
* **Truth table, same for both:** INA/INB = L/L standby (outputs open, motor coasts), H/L forward, L/H reverse, H/H brake.
* The resistance reading of the drive motor (<1 ohm with the IC connected) is not the motor alone: it includes the bridge transistors and the 0.05 ohm
  shunt. A low value still means a high stall current, which is why the chip's own limits (above) matter, not a small generic bridge.
* With both channels in parallel the drive stage can take roughly twice one channel (about 2 x 1.6 A continuous), but the datasheet gives no rating for
  parallel use and the package dissipation (2 W, 70 C/W) still applies: treat it as a guess and watch the chip temperature. Tie the inputs INA1 + INA2
  (pins 2 and 6) and INB1 + INB2 (pins 3 and 7) together as on the car; they are driven by the same GPIO.

**Decision (proposal): keep the car's two driver chips and replace only the car's receiver chip.** The ESP32 drives the drivers' logic inputs directly
(3.3 V logic, PWM on one input and the other low, both low = free-wheeling). The driver boards stay on the battery as they are; only GND is shared with the
ESP board, which gets its 5 V from the buck converter. This needs 4 GPIOs (2 per motor). Before wiring:

0. **Test each driver chip before the ESP32 is connected.** Use two AA cells (3 V, the car's own logic level) and a 1 kohm resistor in series: with the
   motor supply from the battery, touch INA to the 3 V (through the 1 kohm): the motor runs one way; INB instead: the other way; both: brake. Start with a
   low motor supply voltage if you can. This also shows whether the 7 V accident damaged anything beyond the control chip.
1. Identify the input pins of each driver (the drawing shows them) and remove what is left of the old control chip so nothing else drives INA / INB.
2. Logic level: the car used 3.0 V, the ESP32 gives 3.3 V: close enough for the datasheet limits (MX08L input high from 2.4 V, MX1919 from 2 V, both
   inputs tolerate more). Put about 1 kohm in series with each input; the 12 to 15 kohm pull-down inside the chip still leaves about 3.0 V at the input.
3. PWM frequency: the original is unknown now. The MX1919 datasheet specifies its switching at 20 kHz, so use about 20 kHz (no audible whine); lower it if
   the chip gets warm, since the switching losses grow with frequency.
4. Steering (spring return, known): the deflection grows with the PWM duty, so the steering can be **roughly proportional**: steering percent becomes PWM duty
   on INA (right) or INB (left), the other input low, and **both low centres it** (also on failsafe and when disarmed). Expect a dead zone (the motor needs a
   minimum duty to move the steering against friction, to be found by trial) and a non-linear curve (spring and friction): a calibration table or two
   settings (minimum duty, full-lock duty) in `config.h`. **At full lock the motor is stalled against its end stop:** check its stall current against the
   MX08L's 1.0 A continuous / 1.5 A peak, limit the full-lock duty if needed, and consider cutting the drive after a few seconds at full lock.

**Pinout for soldering (AI-Thinker ESP32-CAM first, ESP32-S3 pending): [PINOUT.md](PINOUT.md).**

The firmware mode (PWM + direction on 4 pins, dead zone, free-wheel on failsafe) is **not written yet**; the Cockpit needs no change.
