// RemoteStream RC controller (ESP8266 baseline, ESP32-S3 supported: see board.h).
//
// The phone app writes 6-byte control frames over USB serial (see Shared/protocol/PROTOCOL.md and Shared/esp/src/protocol.h).
// This firmware drives one steering servo and one ESC/throttle with standard RC PWM
// (1000..2000 us, 1500 us = neutral) and enforces the safety rules:
//   * outputs are neutral at boot and until the car is explicitly armed,
//   * arming needs a frame with ARM=0 first, then ARM=1 with the throttle at neutral,
//   * no valid frame for FAILSAFE_MS => neutral + disarmed (a deliberate re-arm is needed),
//   * ARM=0 in any frame => neutral.
//
// Debug (see log.h and carpage.h): a status / log page over Wi-Fi at http://rc-car.local/car, and a debug mode that adds verbosity
// and allows a drive test from that page (refused while the phone link is active).
//
// Wiring: pins per chip in board.h (ESP8266 / D1 mini: D5 = steering, D2 = ESC, D1 = lights; ESP32-S3: GPIO 4 / 5 / 6).
//   GND -> common ground with servo and ESC (REQUIRED)
//   Power: the board from the phone (USB), the servo / ESC / lights from the car's rail; only GND and the signals connect the two sides.

#include <Arduino.h>

#include "board.h"
#include "carpage.h"
#include "log.h"
#include "network.h"
#include "protocol.h"

// ---- configuration ----------------------------------------------------------------------------
// Lights (CH3 of the car): the stock R30 receiver puts a plain logic LEVEL on CH3 (measured with a logic analyser: on / off toggle,
// no pulse train), so the lights output is a normal GPIO level. The polarity (high = on) is the usual guess and is NOT verified:
// build with -DLIGHTS_ACTIVE_LOW=1 if the light input is active low. -DLIGHTS_PULSE=1 brings back the servo-style 1000 / 2000 us pulse.
// The LED bar needs its own driver (FET or controllable LED module) and its own power from the car's rail: the GPIO only switches.
#ifndef LIGHTS_ACTIVE_LOW
#define LIGHTS_ACTIVE_LOW 0
#endif
constexpr int LIGHTS_OFF_US = 1000;  // only with -DLIGHTS_PULSE=1
constexpr int LIGHTS_ON_US = 2000;

constexpr int US_CENTER = 1500;
// Output range at +-100 %: 500 us = 1000..2000 us, the usable range of the servo and the ESC (measured by the user with the web sliders).
constexpr int STEER_RANGE_US = 500;
constexpr int THROTTLE_RANGE_US = 500;
constexpr int STEER_TRIM_US = 0;      // mechanical centre correction
constexpr bool STEER_INVERT = false;
constexpr bool THROTTLE_INVERT = false;

constexpr uint32_t FAILSAFE_MS = 250;
// The web drive test arrives over Wi-Fi (HTTP, one request per command, about 10 per second, gaps of a few hundred ms are normal at
// a weak signal), so it gets a longer window; the phone link over USB keeps the 250 ms.
constexpr uint32_t WEB_FAILSAFE_MS = 600;
constexpr uint32_t STATUS_PERIOD_MS = 200;
constexpr uint32_t USB_FRESH_MS = 1000;  // a USB frame this recent means "the phone is connected": Wi-Fi is switched off, the web drive test refused
constexpr uint32_t USB_IDLE_MS = 5000;   // no USB frame for this long (and not armed): Wi-Fi comes back
constexpr int8_t ARM_MAX_THROTTLE = 5;  // throttle must be within +-5 % to arm
// -----------------------------------------------------------------------------------------------

Pulse steerServo;
Pulse throttleServo;
#if defined(LIGHTS_PULSE)
Pulse lightsServo;
#endif
proto::Parser parser;

bool armed = false;
bool lightsOn = false;
bool needDisarmedFrame = true;  // after boot / failsafe: wait for ARM=0 before arming is allowed
bool failsafe = true;           // true until the first valid frame arrives
uint32_t lastFrameMs = 0;       // last valid frame from any source (drives the failsafe)
bool lastFrameWeb = false;      // that frame came from the web drive test (longer failsafe window)
int rawSteerUs = 0, rawThrUs = 0;  // web drive test: exact pulse widths in us; 0 = not used, the percent values apply
uint32_t lastStatusMs = 0;
bool statusDue = false;         // send the S line at once (arm / disarm changed), not at the next 200 ms tick
int8_t curSteer = 0;
int8_t curThrottle = 0;
uint32_t framesOk = 0;

// Counters for the debug page.
uint32_t usbFrames = 0, webFrames = 0, bytesRx = 0, failsafeCount = 0, armCount = 0;
uint32_t lastUsbMs = 0, lastWebMs = 0;
bool usbSeen = false, webSeen = false;
uint32_t loopMaxUs = 0, lastSummaryMs = 0;
bool refusalLogged = false;

static int toMicros(int8_t percent, int rangeUs, bool invert, int trimUs) {
  int p = invert ? -percent : percent;
  return US_CENTER + trimUs + (p * rangeUs) / 100;
}

bool outputsDirty = false;
uint32_t flushMaxUs = 0;  // slowest servo update in the last second (debug)

/** Applies the wanted steering / throttle to the servo outputs. Unchanged values cost nothing (see Pulse in board.h). */
static void flushOutputs() {
  if (!outputsDirty) return;
  outputsDirty = false;
  const uint32_t t0 = micros();
  steerServo.writeMicroseconds(rawSteerUs ? rawSteerUs : toMicros(curSteer, STEER_RANGE_US, STEER_INVERT, STEER_TRIM_US));
  throttleServo.writeMicroseconds(rawThrUs ? rawThrUs : toMicros(curThrottle, THROTTLE_RANGE_US, THROTTLE_INVERT, 0));
  const uint32_t dt = micros() - t0;
  if (dt > flushMaxUs) flushMaxUs = dt;
}

/** Sets the wanted values. They reach the servos in flushOutputs(), once per loop pass however many frames arrived. */
static void writeOutputs(int8_t steer, int8_t throttle) {
  curSteer = steer;
  curThrottle = throttle;
  outputsDirty = true;
}

/** Safety paths (disarm, failsafe, update start) put the servos to neutral at once. */
static void goNeutral() {
  rawSteerUs = rawThrUs = 0;
  writeOutputs(0, 0);
  flushOutputs();
}

/**
 * Status LED patterns (heartbeat), so the board says what it is doing without a log:
 *   fast blink, 4 Hz, first 3 s ..... starting
 *   solid on ......................... ARMED
 *   two quick blips, pause ........... Wi-Fi wanted but not connected (connecting or lost)
 *   one short blip, pause ............ alive, Wi-Fi ok (or off), no control frames arriving (no phone / failsafe)
 *   even blink, 1 Hz ................. control frames arriving, disarmed (the link works, not armed)
 * Not blocking: called from loop() and from setArmed(). Does nothing when PIN_STATUS_LED is -1.
 */
static bool ledPatternOn(uint32_t t, uint16_t periodMs, uint8_t blips) {
  const uint32_t p = t % periodMs;
  for (uint8_t i = 0; i < blips; i++) {
    const uint32_t start = (uint32_t)i * 220;  // 100 ms on, 120 ms off
    if (p >= start && p < start + 100) return true;
  }
  return false;
}

static void updateStatusLed() {
  const uint32_t t = millis();
  bool on;
  if (armed) on = true;
  else if (t < 3000) on = ((t / 125) & 1) == 0;
  else if (net::WIFI_WANTED && net::radioEnabled() && !net::connected()) on = ledPatternOn(t, 1600, 2);
  else if (failsafe) on = ledPatternOn(t, 1600, 1);
  else on = ((t / 500) & 1) == 0;
  statusLed(on);
}

static void setArmed(bool a) {
  if (a != armed) {
    if (a) armCount++;
    dlog::info("%s", a ? "ARMED" : "disarmed");
    statusDue = true;
  }
  armed = a;
  updateStatusLed();  // solid on while armed
}

static void setLights(bool on) {
  if (on != lightsOn) dlog::verbose("lights %s", on ? "on" : "off");
  lightsOn = on;
#if defined(LIGHTS_PULSE)
  lightsServo.writeMicroseconds(on ? LIGHTS_ON_US : LIGHTS_OFF_US);
#else
  digitalWrite(PIN_LIGHTS, (on != (bool)LIGHTS_ACTIVE_LOW) ? HIGH : LOW);
#endif
}

/** One valid command from the phone ("usb") or from the debug drive test ("web"): the same rules apply to both. */
static void onCommand(const proto::Command& c, const char* src, int steerUs = 0, int thrUs = 0) {
  if (failsafe) dlog::info("link up: first frame from %s", src);
  lastFrameMs = millis();
  lastFrameWeb = (src[0] == 'w');
  failsafe = false;
  framesOk++;
  setLights((c.flags & proto::FLAG_LIGHTS) != 0);  // lights do not depend on arming

  const bool armRequested = (c.flags & proto::FLAG_ARM) != 0;
  if (!armRequested) {
    needDisarmedFrame = false;  // the operator explicitly disarmed (or never armed): arming is allowed again
    refusalLogged = false;
    setArmed(false);
    goNeutral();
    return;
  }
  if (!armed) {
    // Rising edge of ARM: only accepted after a disarmed frame and with the throttle at neutral.
    if (!needDisarmedFrame && abs(c.throttle) <= ARM_MAX_THROTTLE) {
      setArmed(true);
      refusalLogged = false;
    } else {
      if (!refusalLogged) {
        refusalLogged = true;
        dlog::verbose("arm refused (%s): %s", src, needDisarmedFrame ? "needs a disarmed frame first" : "throttle not at neutral");
      }
      goNeutral();
      return;
    }
  }
  rawSteerUs = steerUs;  // 0 for the phone: percent values
  rawThrUs = thrUs;
  writeOutputs(c.steer, c.throttle);
}

/**
 * Drive test from the web page (carpage.h): the sliders give exact pulse widths in us (duty cycle at 50 Hz = us / 200 %).
 * Refusal rules live here, not in the page. The pulses are limited to PULSE_MIN_US..PULSE_MAX_US only; arming still needs the
 * throttle within +-ARM_MAX_THROTTLE % (= +-25 us) of 1500.
 */
static bool webDrive(int steerUs, int throttleUs, bool arm, bool lights, const char** error) {
  const uint32_t now = millis();
  if (!dlog::debug()) {
    *error = "Debug mode is off: turn it on first.";
    return false;
  }
  if (usbSeen && (uint32_t)(now - lastUsbMs) < USB_FRESH_MS) {
    *error = "The phone link is active (USB frames are arriving): the drive test is refused.";
    return false;
  }
  proto::Command c;
  c.seq = 0;
  const int sUs = constrain(steerUs, PULSE_MIN_US, PULSE_MAX_US);
  const int tUs = constrain(throttleUs, PULSE_MIN_US, PULSE_MAX_US);
  c.steer = (int8_t)constrain((sUs - US_CENTER) / 5, -100, 100);      // 500 us = 100 %: only used for the arming rule and the display
  c.throttle = (int8_t)constrain((tUs - US_CENTER) / 5, -100, 100);
  c.flags = (arm ? proto::FLAG_ARM : 0) | (lights ? proto::FLAG_LIGHTS : 0);
  if (!webSeen || (uint32_t)(now - lastWebMs) > 1000) dlog::verbose("web drive: commands started");
  lastWebMs = now;
  webSeen = true;
  webFrames++;
  onCommand(c, "web", sUs, tUs);
  return true;
}

void setup() {
  statusLedBegin();

  steerServo.attach(PIN_STEER);
  throttleServo.attach(PIN_THROTTLE);
#if defined(LIGHTS_PULSE)
  lightsServo.attach(PIN_LIGHTS);
#else
  pinMode(PIN_LIGHTS, OUTPUT);
#endif
  goNeutral();
  setLights(false);

  Serial.begin(115200);
  Serial.println();
  dlog::info("RemoteStream RC controller ready (" BOARD_NAME "), last reset: %s", dlog::resetReason());
  if (dlog::debug()) dlog::info("debug mode ON (build default)");

  carpage::driveFn() = webDrive;
  // Wi-Fi + OTA only when src/secrets.h exists (see network.h); otherwise the radio is switched off as before.
  net::begin([]() {                 // an OTA update starts: everything to neutral
    setArmed(false);
    goNeutral();
    setLights(false);
  });
  lastFrameMs = millis();
}

void loop() {
  const uint32_t loopStartUs = micros();

  // Bounded: whatever arrives, the rest of loop() (failsafe, status line, Wi-Fi) runs at least every few milliseconds.
  for (int budget = 256; budget > 0 && Serial.available() > 0; budget--) {
    proto::Command cmd;
    bytesRx++;
    if (parser.feed((uint8_t)Serial.read(), cmd)) {
      lastUsbMs = millis();
      usbSeen = true;
      usbFrames++;
      onCommand(cmd, "usb");
    }
  }
  flushOutputs();  // one servo update for all frames of this pass

  const uint32_t now = millis();
  if (!failsafe && (uint32_t)(now - lastFrameMs) > (lastFrameWeb ? WEB_FAILSAFE_MS : FAILSAFE_MS)) {
    dlog::info("FAILSAFE: no frame for %lu ms, neutral and disarmed", (unsigned long)(now - lastFrameMs));
    failsafeCount++;
    failsafe = true;
    needDisarmedFrame = true;
    setArmed(false);
    goNeutral();
    setLights(false);
  }

  // Wi-Fi and USB control are exclusive: control frames over USB => radio off (and the log is replayed on the serial line for the
  // phone's debug panel); USB silent for USB_IDLE_MS and not armed => radio back (OTA, status page, drive test).
  const bool usbActive = usbSeen && (uint32_t)(now - lastUsbMs) < USB_FRESH_MS;
  if (usbActive && net::radioEnabled() && net::WIFI_WANTED) {
    dlog::replay();
    net::radioOff();
  } else if (!usbActive && !net::radioEnabled() && !armed && (uint32_t)(now - lastUsbMs) > USB_IDLE_MS) {
    net::radioOnAgain();
  }

  // OTA requests and the firmware upload are only looked at while the car is disarmed (and the radio is on).
  net::loop(!armed);
  flushOutputs();  // a web drive command may have changed the wanted values

  updateStatusLed();

  // Fresh clock reading: net::loop() may have handled a web drive command, which stores a newer lastFrameMs than `now`.
  const uint32_t t = millis();
  if (statusDue || t - lastStatusMs >= STATUS_PERIOD_MS) {
    statusDue = false;
    lastStatusMs = t;
    // One line the app shows in its debug panel. "age" = ms since the last valid frame, wifi = joined the network.
    Serial.printf("S armed=%d fs=%d steer=%d thr=%d lt=%d wifi=%d ok=%lu age=%lu bad=%lu", armed ? 1 : 0, failsafe ? 1 : 0, curSteer,
                  curThrottle, lightsOn ? 1 : 0, net::connected() ? 1 : 0, (unsigned long)framesOk, (unsigned long)(t - lastFrameMs),
                  (unsigned long)parser.dropped());
    if (dlog::debug()) {
      Serial.printf(" dbg=1 lm=%lu rx=%lu", (unsigned long)(loopMaxUs / 1000), (unsigned long)bytesRx);
    }
    Serial.println();
  }

  const uint32_t dur = micros() - loopStartUs;
  if (dur > loopMaxUs) loopMaxUs = dur;

  carpage::Stats& s = carpage::stats();
  s.armed = armed;
  s.failsafe = failsafe;
  s.steer = curSteer;
  s.throttle = curThrottle;
  s.lights = lightsOn;
  s.framesOk = framesOk;
  s.usbFrames = usbFrames;
  s.webFrames = webFrames;
  s.bytesRx = bytesRx;
  s.dropped = parser.dropped();
  s.usbAgeMs = usbSeen ? (int32_t)(t - lastUsbMs) : -1;
  s.webAgeMs = webSeen ? (int32_t)(t - lastWebMs) : -1;
  s.failsafes = failsafeCount;
  s.arms = armCount;

  if (t - lastSummaryMs >= 1000) {
    lastSummaryMs = t;
    s.loopMaxMs = loopMaxUs / 1000;
    dlog::verbose("D lm=%lums servo=%lums heap=%u rx=%lu drop=%lu usb=%lu web=%lu rssi=%d", (unsigned long)s.loopMaxMs,
                  (unsigned long)(flushMaxUs / 1000), (unsigned)ESP.getFreeHeap(), (unsigned long)bytesRx, (unsigned long)s.dropped,
                  (unsigned long)usbFrames, (unsigned long)webFrames, net::connected() ? (int)WiFi.RSSI() : 0);
    loopMaxUs = 0;
    flushMaxUs = 0;
  }
  yield();
}
