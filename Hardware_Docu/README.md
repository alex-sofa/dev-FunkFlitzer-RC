# Car: MJX Hyper Go 16212 (1/16 brushless truggy) and its receiver interface

Decision: the car is the **MJX Hyper Go 16212**. The shop page used for the purchase shows "16213" in a variant field;
both numbers (and 16218) share one user manual, so the electronics are the same family.

Goal: our own controller (ESP8266 + phone) must be able to **take the place of the stock 2.4 GHz receiver**, so the
connector side must be compatible. This file separates what is verified from what is not. The car has arrived; so far
only the user's first report below exists, nothing has been measured yet.

## Verified in a readable source

Source: user manual "No.16212/16218/16213 1:16 RC HIGH SPEED CAR" on ManualsLib, pages
[6](https://www.manualslib.com/manual/4530671/Mjx-Hyper-Go.html?page=6) and
[7](https://www.manualslib.com/manual/4530671/Mjx-Hyper-Go.html?page=7) (text layer only; the drawings themselves were not seen).

| Part | Fact |
|---|---|
| Receiver | **R30**, a standalone 2.4 GHz receiver (not combined with the ESC). Antenna must stay vertical. |
| Receiver ports | labelled **VCC/FAN**, **CH3**, **CH2**, **CH1** |
| CH1 | steering servo |
| CH2 | ESC (throttle) |
| CH3 | LED (lights) |
| VCC/FAN | "Power Interface (VCC = 5-6 V)", also usable for the cooling fan |
| ESC | **E45A2** 45 A brushless ESC with power switch, a **VCC/BVD** port, motor wires yellow A, white B, blue C |
| Warning | "Please do not forcibly / reversely insert all sockets" (the plugs are keyed or polarised, check before plugging) |
| Transmitter | CH1 steering, CH2 throttle (the 16207 manual also lists CH3 as a function channel) |
| Battery | 2S Li-poly (7.4 V) |

Supporting, from related MJX cars, not the 16212 itself:

* The 16207-family manual describes the ESC's BVD port as the interface a receiver with battery voltage detection connects to
  through an adapter cable, "equivalent to connecting a battery" ([ManualsLib 16207, page 6](https://www.manualslib.com/manual/3220943/Mjx-Hyper-Go-16207.html?page=6)).
* A teardown write-up of a Hyper Go ([george-hawkins/mjx-donkey-car](https://github.com/george-hawkins/mjx-donkey-car)) says the ESC
  powers the receiver and the servo is powered **through the receiver** ("the ESC provides power to the servo via the RX"),
  and that RC-car receivers drive servo and ESC with plain PWM outputs. That author's car is another 162xx model; it names
  neither the receiver nor the connector pin order.
* A retailer lists the stock servo as a 17 g digital servo with three wires (not specific to the 16212).

## Not found (public text sources do not say)

* Confirmation of the header layout **on the 16212's own board**: the drawing below comes from a similar model's manual and
  has not been checked against the real car. The "6x3 pin header" mentioned when the car was chosen would be 18 pins; the drawing shows
  5 x 3 = 15, so count the pins on the real board.
* The ESC's BEC **current rating**, and its voltage under load (5.8 V measured, see "The car as received"; load condition not noted).
* The exact ESC signal range (assumed standard 1000-2000 us, 1500 us neutral, until measured).
* Whether the CH3 LED output is a PWM/digital signal or a switched supply.

The wiring drawings in the manuals are probably images; the text layer does not contain them.

## Receiver header, from the manual drawing of a similar model (supplied by the user)

The drawing shows the receiver board with a **5 rows x 3 columns** header (15 pins). Above the columns are the symbols
**⊖ ⊕ Ⓢ**, so every row is a servo-style port. Seen as in the drawing (antenna at the lower right), the columns run
left to right: **− (GND), + (V), S (signal)**. The rows, top to bottom, are labelled on the board:

| Row | Label | Plugs in | Role |
|---|---|---|---|
| 1 | VCC/FAN | cooling fan | power only, "Power Interface 5-6 V" |
| 2 | VCC/FAN | (second power port) | power only |
| 3 | CH3 | LED bar (front lights) | channel 3 |
| 4 | CH2 | ESC | throttle |
| 5 | CH1 | steering servo | steering |

Why this is probably the same board as in the 16212: the 16212 manual (text layer) uses the same four labels, the same
"VCC/FAN ... 5-6 V" wording and the same device-to-port assignment (fan, LED = CH3, ESC = CH2, steering servo = CH1);
only the drawing of the second VCC/FAN row is extra. Each device cable ends in a 3-pin plug that goes into one row.

Consequences for a replacement board (assuming the usual receiver wiring, not yet measured):

* The **+ and − columns are common rails** (all rows tied together). The ESC's BEC feeds them through its plug in row CH2, so on
  our board the + pin of CH2 is the **power input**, and the + pins of CH1, CH3 and the fan rows are power **outputs** from the same rail.
* The **S column** of CH1, CH2 and CH3 is driven by the receiver. Rows 1-2 (VCC/FAN) most likely have no signal.
* CH2 S = throttle PWM to the ESC (1500 us neutral). CH1 S = steering PWM to the servo. CH3 S = LED control: whether
  the LED bar wants a servo-style pulse or just reacts to a level is **not known**; measure what the R30 puts on CH3
  (the transmitter's Fn button) with a logic analyser or oscilloscope before choosing.

Proposed mapping for our ESP8266 board (all three are safe, non-strapping pins):

| Header row | Signal pin | ESP8266 |
|---|---|---|
| CH1 steering | S | GPIO14 (D5), as in the firmware today (wired to D5; D1 and D5 were swapped from the original plan) |
| CH2 throttle | S | GPIO4 (D2), as in the firmware today |
| CH3 LED | S | GPIO5 (D1): the lights bit of the control frame as a plain logic level (the stock R30 gives a level on CH3, measured); high = on is assumed, `-DLIGHTS_ACTIVE_LOW=1` inverts it |
| all rows | − | GND |
| all rows | + | the 5-6 V rail (input via the CH2 row) |

![Wemos D1 mini to the car](esp-wiring.svg)

A pin-compatible replacement is a small board with the same 5 x 3 header (same row order, same column order, same
2.54 mm spacing), the ESP8266 module, a Schottky diode and a 470-1000 uF capacitor from the rail to GND, and a 5 V
regulator or the NodeMCU's own VIN input for the ESP. The servo and LED current must not go through the ESP's regulator,
only through the rail and the header.

## The car as received (user report, not measured)

On the real car's receiver board the ports are labelled and used as follows:

| Port | Connected to |
|---|---|
| CH1 | steering servo |
| CH2 | ESC; **the ESC's BEC powers the whole board through this port** |
| FAN1 | small cooling fan |
| everything else (CH3 and the remaining ports) | **not populated** (no connector fitted) |

### What the two photos show

[IMG_8143.jpeg](MJX%20HyperGo%2016213/IMG_8143.jpeg) (whole car) and [IMG_8144.jpeg](MJX%20HyperGo%2016213/IMG_8144.jpeg) (top view of receiver and ESC, front of the car at the bottom of the picture):

* The receiver is the **R30**. The silkscreen on its case reads, **left to right: CH1, CH2, CH3, VCC/FAN, VCC/FAN**. So the header is
  **5 columns of 3 pins**; the manual drawing above shows the same ports turned by 90° (rows instead of columns). The board does not say "FAN1".
* The symbols at the right edge of the header (⊖, ⊕, S) label the **three pin rows: ⊖ top, ⊕ middle, S bottom**. The S is clear in the photo, the other two are partly
  hidden by the cables: confirm with a multimeter before connecting anything.
* Two plugs sit in the left-hand columns (CH1, CH2), which matches the report. The CH3 column and the right-hand VCC/FAN columns show bare pins, no plug.
* The small round fan is on the ESC heat sink. I cannot see from the photo which column its plug is in.
* The ESC's red heat sink, the power switch and the battery symbols are visible, but its **type label (BEC rating) is not readable** in either picture.
* Battery: 7.4 V, 2S1P, 2000 mAh, 15C, strapped into the chassis; a charge lead is plugged in in the first photo.
* The red 3D-printed holder (see `MJX HyperGo 16213/Chassis_v1/`) carries the phone landscape over the receiver and ESC area, with the phone's back and
  cameras facing forward. Its arm sits right above the header, so a controller board has to fit under or beside it.

### Measurements (user, multimeter)

| What | Result | Reading |
|---|---|---|
| Fan connector | **2 pins, power only** | the fan simply hangs on the rail, no signal |
| + pins and − pins of the header | **all connected to each other** | common rails: **any unused column (CH3, VCC/FAN) is a free power tap** |
| Rail voltage | **5.8 V** (load condition not noted) | the ESC's BEC; above the D1 mini's 5 V, below the ME6211 regulator's 6.5 V limit |
| Signal pins (CH1 / CH2) vs GND, **AC** range | **0.6 to 1.2 V, changing with the sticks** | a pulse train whose width changes: consistent with servo-style PWM. It does **not** tell the amplitude, the frequency or the pulse width. |

Why the AC reading cannot settle the signal: a meter in AC mode shows roughly `amplitude x sqrt(duty x (1 - duty))`. For a 50 Hz servo pulse (duty 5-10 %) that is
0.7-1.0 V for a 3.3 V signal and 1.1-1.5 V for 5 V, so 0.6-1.2 V *fits* about 3.3 V at 50 Hz; but a 100 Hz signal at 3.3 V gives about 1.2 V as well. Many meters are also
not specified at low frequency. Still unknown: logic level (3.3 V or 5 V), repetition rate (50 Hz or faster), and the real pulse range (assumed 1000-2000 us, 1500 neutral).
A logic analyser or oscilloscope on the CH1 and CH2 S pins would answer all three at once (not needed for now, see the decision below).

### Measured later: the stock receiver outputs about 100 Hz

With the multimeter's frequency range the stock R30 gives **about 98 Hz on CH1 and CH2** (so a 10 ms period, about 100 Hz). That also fits the earlier AC readings (0.6 to 1.2 V
is what 3.3 V pulses of 1 to 2 ms at 100 Hz would show), so the signal level is probably 3.3 V. Our firmware outputs 50 Hz (20 ms): ESP8266 with MobaTools (its servo period is a fixed
20 ms), ESP32-S3 with LEDC (changeable). Most ESCs and servos accept 50 Hz, but the stock ones were driven at 100 Hz: **check on the car** that the ESC arms and the servo holds position
cleanly at 50 Hz. If not, the ESP32-S3 build can go to 100 Hz with one constant; the ESP8266 would need a different pulse generator.

### Measured with a logic analyser (user)

* **CH1 and CH2:** 98 Hz, **1500 us neutral** for steering and throttle (confirms the neutral we use; our frame rate is 50 Hz, see above).
* **CH3 (lights): a plain logic on / off level** that toggles with the transmitter's Fn button, no pulse train. The firmware's lights output on D1 is now a normal GPIO level
  (high = on, polarity not verified; `-DLIGHTS_ACTIVE_LOW=1` inverts it, `-DLIGHTS_PULSE=1` restores the old servo-style pulse). Signal amplitude (3.3 V or higher) not yet read off the analyser.
* A logic level cannot power LEDs. The bar either has its own driver behind its 3-wire connector (+ and GND from the rail, S as the control input: connect S to D1 directly), or it is plain
  LEDs, which need a logic-level N-FET (D1 to the gate through about 100 ohm and a pull-down, LEDs with their resistor from the rail to the drain, source to GND) so the rail carries the current.
  There is no bar on this car yet, so none of this has been tried.

### Decision: power plan (board from the phone)

The controller board is powered from the **phone** over USB, not from the car's rail. Only **GND and the signal wires** connect it to the car; no + wire. The servo, the ESC and a light
bar keep taking their power from the rail (5.8 V BEC), so the BEC's + must still reach the servo's + wire (keep the R30's header board as a breakout, or build a harness).
Advantages: no back-feed from the BEC into the phone's USB port, and no BEC budget used by the board. No pull-downs are needed on the signal lines (user: nothing happens
on the car while they float), but test what the E45A2 does when the signal disappears (phone OTG power dropping). Pin mapping and wiring: [esp-wiring.svg](esp-wiring.svg) (shown above).

### Decision: baseline on default servo signals

No public source gives measurements of the R30's outputs (the donkey-car write-up cited above only says the receiver drives servo and ESC with plain PWM, with no numbers),
and the multimeter cannot settle them. So the controller **assumes default RC servo signals** and the firmware already produces exactly that: 3.3 V logic, 50 Hz,
1000-2000 us pulses, 1500 us neutral, limited to 1100-1900 us (steering, +-400) and 1250-1750 us (throttle, +-250). If the car misbehaves, measure the pins then; no probe sketch is planned.
Open consequences of the assumption: the ESC and the servo must accept a 3.3 V signal (usual for hobby parts, not verified), and the ESC may need its throttle range calibrated.

What this means for the controller:

* **No lights on this car.** CH3 has no connector and no LED bar is fitted, so the lights bit of the control frame (`L` key, GPIO5 / D1 on the
  D1 mini) has nothing to switch. The output stays in the firmware, unconnected, for a later LED bar; the CH3 pulse question above is moot for now.
* The adapter board only needs **three connections**: CH1 S (steering), CH2 S (throttle) plus the CH2 + / − as the power input, and a fan port that is
  power only (the fan is simply fed from the rail).
* The 5-6 V rail now carries the ESP, the servo and the fan from one BEC whose rating is **unknown**. Measure the BEC voltage and look up the ESC's BEC current
  before adding anything else to the rail. The phone is never powered from it (see [AndroidPilot_Bridge](../AndroidPilot_Bridge/README.md)).
* Still to check on the board: the header's pin order (the drawing above is from a similar model), that the + pins and the − pins are common rails, and whether
  the board's silkscreen labels differ from the manual ("FAN1" here, "VCC/FAN" in the manual).

## What a replacement controller must provide (derived, not yet measured)

* **Power in** from the receiver port's VCC (5-6 V from the ESC's BEC). The ESP8266 board must be fed through something that
  tolerates 6 V (a Wemos D1 mini 5 V pin is marginal; use a small 5 V regulator or a diode drop) and needs a bulk capacitor
  (470-1000 uF) because the servo is powered from the same rail and its current spikes can brown out the ESP8266.
* **Three servo-style outputs**, 3.3 V logic: CH1 steering, CH2 throttle (ESC), CH3 lights. Same ground as the ESC.
* Neutral (1500 us) on CH1/CH2 from the moment of power-up; the firmware already does this.
* Forward / brake / reverse behaviour comes from the ESC (the manual: no brake while reversing), so the firmware only
  sends throttle PWM.
* Binding and the stock transmitter are not needed once the stock receiver is removed.

## Next steps

1. When the car arrives: compare the real board with the drawing above (count the pins, read the silkscreen on the
   header) and check with a multimeter with the battery disconnected: continuity of the − column to the battery negative,
   that all + pins are connected to each other, and then, with the ESC on a 2S battery and the receiver removed, the BEC
   voltage on the + pin of the CH2 row. Also check what the receiver outputs on CH3.
2. Then set the firmware pins and the CH3 lights pulse (`AndroidPilot_Bridge/src/main.cpp`; the output itself exists already),
   and build a small adapter board or harness with the same connector.
3. Test with the wheels off the ground first.
