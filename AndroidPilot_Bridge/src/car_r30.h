// R30-class car: one steering servo and one brushed ESC with standard RC pulses (1000..2000 us, 1500 us = neutral), lights on CH3.
// Pins: board.h (PIN_STEER, PIN_THROTTLE, PIN_LIGHTS), pulse generation per chip: class Pulse in board.h.
#pragma once

#include <Arduino.h>

#include "board.h"

// Lights (CH3 of the car): the stock R30 receiver puts a plain logic LEVEL on CH3 (measured with a logic analyser: on / off toggle,
// no pulse train), so the lights output is a normal GPIO level. The polarity (high = on) is the usual guess and is NOT verified:
// build with -DLIGHTS_ACTIVE_LOW=1 if the light input is active low. -DLIGHTS_PULSE=1 brings back the servo-style 1000 / 2000 us pulse.
// The LED bar needs its own driver (FET or controllable LED module) and its own power from the car's rail: the GPIO only switches.
#ifndef LIGHTS_ACTIVE_LOW
#define LIGHTS_ACTIVE_LOW 0
#endif

namespace car {

constexpr const char* NAME = "r30";

constexpr int LIGHTS_OFF_US = 1000;  // only with -DLIGHTS_PULSE=1
constexpr int LIGHTS_ON_US = 2000;
constexpr int US_CENTER = 1500;
// Output range at +-100 %: 500 us = 1000..2000 us, the usable range of the servo and the ESC (measured by the user with the web sliders).
constexpr int STEER_RANGE_US = 500;
constexpr int THROTTLE_RANGE_US = 500;
constexpr int STEER_TRIM_US = 0;      // mechanical centre correction
constexpr bool STEER_INVERT = false;
constexpr bool THROTTLE_INVERT = false;

// Function-local statics: the outputs are built when begin() runs, and no C++17 inline variables are needed.
inline Pulse& steerPulse() { static Pulse p; return p; }
inline Pulse& throttlePulse() { static Pulse p; return p; }
#if defined(LIGHTS_PULSE)
inline Pulse& lightsPulse() { static Pulse p; return p; }
#endif

inline int toMicros(int8_t percent, int rangeUs, bool invert, int trimUs) {
  const int p = invert ? -percent : percent;
  return US_CENTER + trimUs + (p * rangeUs) / 100;
}

inline void begin() {
  steerPulse().attach(PIN_STEER);
  throttlePulse().attach(PIN_THROTTLE);
#if defined(LIGHTS_PULSE)
  lightsPulse().attach(PIN_LIGHTS);
#else
  pinMode(PIN_LIGHTS, OUTPUT);
#endif
}

/** Unchanged values cost nothing (see Pulse in board.h). rawUs: exact pulse widths of the web drive test, 0 = use the percent values. */
inline void write(int8_t steer, int8_t throttle, int rawSteerUs, int rawThrUs) {
  steerPulse().writeMicroseconds(rawSteerUs ? rawSteerUs : toMicros(steer, STEER_RANGE_US, STEER_INVERT, STEER_TRIM_US));
  throttlePulse().writeMicroseconds(rawThrUs ? rawThrUs : toMicros(throttle, THROTTLE_RANGE_US, THROTTLE_INVERT, 0));
}

inline void setLights(bool on) {
#if defined(LIGHTS_PULSE)
  lightsPulse().writeMicroseconds(on ? LIGHTS_ON_US : LIGHTS_OFF_US);
#else
  digitalWrite(PIN_LIGHTS, (on != (bool)LIGHTS_ACTIVE_LOW) ? HIGH : LOW);
#endif
}

inline void tick(uint32_t) {}
inline void statusExtra(Print&) {}
inline int currentMa() { return -1; }
inline int vbatMv() { return -1; }

}  // namespace car
