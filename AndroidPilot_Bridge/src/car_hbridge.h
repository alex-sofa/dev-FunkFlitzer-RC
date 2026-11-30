// H-bridge car: two DC motors (drive and steering) driven through the car's own driver chips (MX1919 drive, MX08L steering) by their logic inputs.
// The same output stage as ESPPilot's (ESPPilot/src/hbridge.h), so the car behaves the same with either brain. Provides the interface of car.h.
//
//   one motor = two inputs INA / INB:  INA PWM + INB low = one way ("forward" / "right"),  INB PWM + INA low = the other,  both low = coast
//   4 driving lines  PIN_DRIVE_INA / PIN_DRIVE_INB / PIN_STEER_INA / PIN_STEER_INB   (PWM, 20 kHz, 10 bit)
//   2 LED outputs    PIN_LED_A / PIN_LED_B   low side: on = pin driven low, off = pin open (input), never driven high. Both follow the lights switch.
//   2 analog inputs  PIN_SHUNT (voltage over the shunt = motor current) and PIN_VBAT (battery through a divider); -1 = not connected
//
// Default pins (override any with -D, e.g. -DPIN_LED_B=-1):
//                    ESP32-S3 (DevKitC-1)   ESP8266 (D1 mini)
//   drive INA / INB   4 / 5                  D1 (GPIO5) / D2 (GPIO4)
//   steer INA / INB   6 / 7                  D5 (GPIO14) / D6 (GPIO12)
//   LED A / LED B     17 / 18                D7 (GPIO13) / D0 (GPIO16, plain level, no PWM needed)
//   shunt / battery   1 / 2 (ADC1)           -1 / A0  (the ESP8266 has ONE analog input; -DPIN_SHUNT=A0 -DPIN_VBAT=-1 uses it for the shunt instead)
// None of them is a boot-strapping pin; the unused D3 / D4 / D8 of the D1 mini stay free. Wiring and the car's connector: hardware/PINOUT.md.
//
// The ESP8266 reads 0..3.2 V on its A0 pin of the D1 mini (on-board divider 220k / 100k); the ESP32-S3 reads millivolts at 11 dB attenuation (about 0.15..2.5 V).
#pragma once

#include <Arduino.h>

#include "board.h"

#if defined(ESP8266)
#ifndef PIN_DRIVE_INA
#define PIN_DRIVE_INA 5
#endif
#ifndef PIN_DRIVE_INB
#define PIN_DRIVE_INB 4
#endif
#ifndef PIN_STEER_INA
#define PIN_STEER_INA 14
#endif
#ifndef PIN_STEER_INB
#define PIN_STEER_INB 12
#endif
#ifndef PIN_LED_A
#define PIN_LED_A 13
#endif
#ifndef PIN_LED_B
#define PIN_LED_B 16
#endif
#ifndef PIN_SHUNT
#define PIN_SHUNT -1
#endif
#ifndef PIN_VBAT
#define PIN_VBAT A0
#endif
#else
#ifndef PIN_DRIVE_INA
#define PIN_DRIVE_INA 4
#endif
#ifndef PIN_DRIVE_INB
#define PIN_DRIVE_INB 5
#endif
#ifndef PIN_STEER_INA
#define PIN_STEER_INA 6
#endif
#ifndef PIN_STEER_INB
#define PIN_STEER_INB 7
#endif
#ifndef PIN_LED_A
#define PIN_LED_A 17
#endif
#ifndef PIN_LED_B
#define PIN_LED_B 18
#endif
#ifndef PIN_SHUNT
#define PIN_SHUNT 1
#endif
#ifndef PIN_VBAT
#define PIN_VBAT 2
#endif
#endif

// Values measured on the ESPPilot car, the same car: command 0..100 % maps to duty 50..100 % (the motors need about 50 % to move).
#ifndef HB_PWM_HZ
#define HB_PWM_HZ 20000          // the MX1919 datasheet specifies its switching at 20 kHz (on the ESP8266 try 1000 if the waveform is ragged)
#endif
#ifndef HB_STEER_INVERT
#define HB_STEER_INVERT 1        // 1: "right" is INB (it was on the ESPPilot car). Swap the two steering wires or set 0 if your car steers the wrong way
#endif
#ifndef HB_DRIVE_INVERT
#define HB_DRIVE_INVERT 0
#endif
#ifndef HB_SHUNT_OHM
#define HB_SHUNT_OHM 0.05f       // R050 on the car board
#endif
#ifndef HB_VBAT_RATIO
#define HB_VBAT_RATIO 0.2023f    // divider pad: 1.639 V at 8.1 V battery
#endif

namespace car {

constexpr const char* NAME = "hbridge";

constexpr int HB_PWM_BITS = 10;   // 1024 steps
constexpr int DRIVE_DEADZONE = 3, DRIVE_MIN_DUTY = 50, DRIVE_MAX_DUTY = 100;
constexpr int STEER_DEADZONE = 5, STEER_MIN_DUTY = 50, STEER_MAX_DUTY = 100;
constexpr int STEER_HYSTERESIS = 20;   // steering: a command that falls more than this many percent below its peak releases to zero at once
constexpr uint32_t DUTY_MAX = (1u << HB_PWM_BITS) - 1;

struct Motor {
  int8_t dir = 0;      // +1 INA, -1 INB, 0 coast
  uint8_t duty = 0;    // percent 0..100
};

struct State {
  Motor drive, steer;
  bool lights = false;
  int shuntMv = -1;    // averaged, above the zero-current baseline (-1 = no reading)
  int currentMa = -1;
  int vbatMv = -1;
  int shuntBaseMv = 0;
  bool baselineDone = false;
};
inline State& st() {
  static State s;
  return s;
}

// ---- PWM per chip ----
inline void pwmAttach(int pin, int ch) {
#if defined(ESP8266)
  (void)ch;
  pinMode(pin, OUTPUT);
  digitalWrite(pin, LOW);
  analogWriteFreq(HB_PWM_HZ);
  analogWriteRange(DUTY_MAX);
#elif ESP_ARDUINO_VERSION_MAJOR >= 3
  (void)ch;
  ledcAttach(pin, HB_PWM_HZ, HB_PWM_BITS);
#else
  ledcSetup(ch, HB_PWM_HZ, HB_PWM_BITS);
  ledcAttachPin(pin, ch);
#endif
}
inline void pwmWrite(int pin, int ch, uint32_t duty) {
#if defined(ESP8266)
  (void)ch;
  analogWrite(pin, duty);
#elif ESP_ARDUINO_VERSION_MAJOR >= 3
  (void)ch;
  ledcWrite(pin, duty);
#else
  (void)pin;
  ledcWrite(ch, duty);
#endif
}

constexpr int CH_DRIVE_A = 0, CH_DRIVE_B = 1, CH_STEER_A = 2, CH_STEER_B = 3;   // LEDC channels (ESP32)

inline uint32_t dutyRaw(uint8_t percent) { return (uint32_t)percent * DUTY_MAX / 100; }

inline void writeMotor(int pinA, int chA, int pinB, int chB, const Motor& m) {
  const uint32_t d = dutyRaw(m.duty > 100 ? 100 : m.duty);
  pwmWrite(pinA, chA, m.dir > 0 ? d : 0);
  pwmWrite(pinB, chB, m.dir < 0 ? d : 0);
}

inline void applyMotors() {
  writeMotor(PIN_DRIVE_INA, CH_DRIVE_A, PIN_DRIVE_INB, CH_DRIVE_B, st().drive);
  writeMotor(PIN_STEER_INA, CH_STEER_A, PIN_STEER_INB, CH_STEER_B, st().steer);
}

inline void ledPin(int pin, bool on) {
  if (pin < 0) return;
  if (on) {
    pinMode(pin, OUTPUT);
    digitalWrite(pin, LOW);   // low side: the pin sinks the current
  } else {
    pinMode(pin, INPUT);      // open: never drive high
  }
}
inline void applyLeds() {
  ledPin(PIN_LED_A, st().lights);
  ledPin(PIN_LED_B, st().lights);
}

/** Cockpit command: -100..+100 percent to direction and duty (dead zone, minimum and maximum duty). */
inline Motor fromPercent(int p, int dead, int minDuty, int maxDuty, bool invert) {
  Motor m;
  const int a = p < 0 ? -p : p;
  if (a <= dead) return m;
  int duty = minDuty + (a - dead) * (maxDuty - minDuty) / (100 - dead);
  if (duty > maxDuty) duty = maxDuty;
  if (duty < 0) duty = 0;
  m.duty = (uint8_t)duty;
  m.dir = ((p > 0) != invert) ? 1 : -1;
  return m;
}

/**
 * Steering is not proportional on the way down: a slowly falling duty leaves the motor stuck short of the centre. So the command rises
 * proportionally, but a fall of more than STEER_HYSTERESIS percent below the held peak (or back into the dead zone) releases to zero at once,
 * and the output stays at zero until the command has returned to the dead zone or changed side. Smaller falls keep the held value.
 */
inline int steerFilter(int p) {
  static int hold = 0;       // held magnitude 0..100 (the peak of the current deflection)
  static int side = 0;       // -1 / +1 side of the deflection, 0 = none
  static bool released = false;
  const int a = p < 0 ? -p : p;
  const int s = p < 0 ? -1 : 1;
  if (a <= STEER_DEADZONE) { hold = 0; side = 0; released = false; return 0; }
  if (side != 0 && s != side) { hold = 0; released = false; }   // other side: a new deflection
  side = s;
  if (released) return 0;
  if (a >= hold) hold = a;
  else if (hold - a > STEER_HYSTERESIS) { hold = 0; released = true; return 0; }   // sudden release
  return side * hold;
}

// ---- the car.h interface ----

/** Pins to their safe state first: PWM attached at duty 0 (both inputs low = coast), LEDs off (open), analog pins set up. */
inline void begin() {
  pwmAttach(PIN_DRIVE_INA, CH_DRIVE_A);
  pwmAttach(PIN_DRIVE_INB, CH_DRIVE_B);
  pwmAttach(PIN_STEER_INA, CH_STEER_A);
  pwmAttach(PIN_STEER_INB, CH_STEER_B);
  st() = State();
  applyMotors();
  applyLeds();
#if !defined(ESP8266)
#if PIN_SHUNT >= 0
  analogSetPinAttenuation(PIN_SHUNT, ADC_11db);
#endif
#if PIN_VBAT >= 0
  analogSetPinAttenuation(PIN_VBAT, ADC_11db);
#endif
#endif
}

/** steer / throttle -100..+100 %. The raw pulse widths of the R30 drive test do not apply here: the web test gives percent values as well. */
inline void write(int8_t steer, int8_t throttle, int /*rawSteerUs*/, int /*rawThrUs*/) {
  st().drive = fromPercent(throttle, DRIVE_DEADZONE, DRIVE_MIN_DUTY, DRIVE_MAX_DUTY, HB_DRIVE_INVERT != 0);
  st().steer = fromPercent(steerFilter(steer), STEER_DEADZONE, STEER_MIN_DUTY, STEER_MAX_DUTY, HB_STEER_INVERT != 0);
  applyMotors();
}

inline void setLights(bool on) {
  st().lights = on;
  applyLeds();
}

inline int adcMilliVolts(int pin, int samples) {
  uint32_t sum = 0;
  for (int i = 0; i < samples; i++) {
#if defined(ESP8266)
    sum += (uint32_t)analogRead(pin) * 3200 / 1023;
#else
    sum += analogReadMilliVolts(pin);
#endif
  }
  return (int)(sum / samples);
}

/** The analog readings (shunt, battery) every 200 ms. */
inline void tick(uint32_t now) {
#if PIN_SHUNT >= 0 || PIN_VBAT >= 0
  static uint32_t lastSample = 0;
  if ((uint32_t)(now - lastSample) < 200) return;
  lastSample = now;
#if PIN_SHUNT >= 0
  const int mv = adcMilliVolts(PIN_SHUNT, 16);
  // Zero-current baseline: taken once, 3 s after boot, while everything is off (the ADC is poor near zero).
  if (!st().baselineDone && now > 3000 && !st().drive.dir && !st().steer.dir) {
    st().shuntBaseMv = mv;
    st().baselineDone = true;
  }
  st().shuntMv = mv - st().shuntBaseMv < 0 ? 0 : mv - st().shuntBaseMv;
  st().currentMa = (int)(st().shuntMv / HB_SHUNT_OHM);   // mV / ohm = mA
#endif
#if PIN_VBAT >= 0
  st().vbatMv = (int)(adcMilliVolts(PIN_VBAT, 16) / HB_VBAT_RATIO);
#endif
#else
  (void)now;
#endif
}

/** " cur=<mA> vbat=<mV>" for the status line the app shows (-1 = no reading). */
inline void statusExtra(Print& p) {
  p.printf(" cur=%d vbat=%d", st().currentMa, st().vbatMv);
}
inline int currentMa() { return st().currentMa; }
inline int vbatMv() { return st().vbatMv; }

}  // namespace car
