// Car type: what is plugged into the board's pins and how the commands (steering and throttle in percent, lights) reach it.
//
//   CAR_R30      (default)  R30-class car: steering servo + brushed ESC with RC pulses (1000..2000 us), lights on CH3 as a logic level.
//                           Pins: board.h (PIN_STEER / PIN_THROTTLE / PIN_LIGHTS). Code: car_r30.h
//   CAR_HBRIDGE             car with DC motors behind H-bridge inputs (MX1919 drive, MX08L steering; the same car as ESPPilot's):
//                           4 PWM lines (INA / INB of the drive and of the steering motor), 2 low-side LED outputs,
//                           2 analog inputs (motor current over a shunt, battery voltage). Pins and wiring: car_hbridge.h, hardware/PINOUT.md
//
// Select it per build: -DCAR_TYPE=CAR_HBRIDGE (the platformio.ini envs *_hb do that). main.cpp only talks to the `car::` functions below;
// both implementations provide exactly these, so arming, failsafe and the status line are the same for every car:
//
//   car::NAME                       short name for the status page ("r30", "hbridge")
//   car::begin()                    outputs to their safe state (neutral, lights off)
//   car::write(steer, thr, rawSteerUs, rawThrUs)
//                                   steering / throttle -100..+100 %; the raw pulse widths (0 = unused) only exist for the R30 drive test
//   car::setLights(on)              lights on / off
//   car::tick(nowMs)                housekeeping (the analog readings of the H-bridge car), call from loop()
//   car::statusExtra(Print&)        extra key=value words for the status line ("S ..."), nothing for the R30
//   car::currentMa() / car::vbatMv()  readings, -1 = none
#pragma once

#define CAR_R30 1
#define CAR_HBRIDGE 2

#ifndef CAR_TYPE
#define CAR_TYPE CAR_R30
#endif

#include "board.h"

#if CAR_TYPE == CAR_R30
#include "car_r30.h"
#elif CAR_TYPE == CAR_HBRIDGE
#include "car_hbridge.h"
#else
#error "CAR_TYPE must be CAR_R30 or CAR_HBRIDGE"
#endif
