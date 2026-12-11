// RemoteStream RC controller (ESP8266 baseline, ESP32-S3 supported: see board.h; car types: see car.h).
//
// The phone app writes 6-byte control frames over USB serial or, on the ESP32 family, over Bluetooth LE (blelink.h; see Shared/protocol/PROTOCOL.md and Shared/esp/src/protocol.h).
// What happens to the commands depends on the car type (car.h): an R30-class car gets one steering servo and one ESC/throttle with standard
// RC PWM (1000..2000 us, 1500 us = neutral); an H-bridge car gets PWM on the inputs of its two motor drivers, two LEDs and analog readings.
// Everything below is the same for both, and enforces the safety rules:
//   * outputs are neutral at boot and until the car is explicitly armed,
//   * arming needs a frame with ARM=0 first, then ARM=1 with the throttle at neutral,
//   * no valid frame for FAILSAFE_MS => neutral + disarmed (a deliberate re-arm is needed),
//   * ARM=0 in any frame => neutral.
//
// Debug (see log.h and carpage.h): a status / log page over Wi-Fi at http://rc-car.local/car, and a debug mode that adds verbosity
// and allows a drive test from that page (refused while the phone link is active).
//
// Wiring: pins per chip and car type in board.h (R30) and car_hbridge.h (H-bridge), see README.md and hardware/PINOUT.md.
//   GND -> common ground with the car's electronics (REQUIRED)
//   Power: the board from the phone (USB), the motors / servo / ESC / lights from the car's rail; only GND and the signals connect the two sides.

#include <Arduino.h>

#include "blelink.h"
#include "board.h"
#include "car.h"
#include "carpage.h"
#include "log.h"
#include "network.h"
#include "protocol.h"

// ---- configuration ----------------------------------------------------------------------------
// The output side (pulse widths, duty cycles, lights polarity) belongs to the car type: car_r30.h / car_hbridge.h.
constexpr int US_CENTER = 1500;  // web drive test: the page sends pulse widths, 1500 us = 0 %, 500 us = 100 % (for every car type)

constexpr uint32_t FAILSAFE_MS = 250;
// The web drive test arrives over Wi-Fi (HTTP, one request per command, about 10 per second, gaps of a few hundred ms are normal at
// a weak signal), so it gets a longer window; the phone link over USB keeps the 250 ms.
constexpr uint32_t WEB_FAILSAFE_MS = 600;
constexpr uint32_t STATUS_PERIOD_MS = 200;
constexpr uint32_t USB_FRESH_MS = 1000;  // a phone frame (USB or BLE) this recent means "that link is in control": Wi-Fi off, web drive test and
                                         // the other phone link refused
constexpr uint32_t USB_IDLE_MS = 5000;   // no phone frame for this long (and not armed): Wi-Fi comes back
constexpr int8_t ARM_MAX_THROTTLE = 5;  // throttle must be within +-5 % to arm
// -----------------------------------------------------------------------------------------------

proto::Parser parser;     // USB serial
proto::Parser bleParser;  // BLE (blelink.h): its own parser, so bytes of the two links never mix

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
uint32_t bleFrames = 0, lastBleMs = 0, refusedFrames = 0;  // refused = frames of the phone link that is not in control
bool bleSeen = false;
bool bleReplayDue = false;       // a new BLE connection: send the log so far with its first frame (the phone has subscribed by then)
uint32_t bleConnectsSeen = 0, bleDisconnectsSeen = 0;
uint32_t loopMaxUs = 0, lastSummaryMs = 0;
bool refusalLogged = false;

bool outputsDirty = false;
uint32_t flushMaxUs = 0;  // slowest output update in the last second (debug)

/** Applies the wanted steering / throttle to the car's outputs (car.h). Unchanged values cost nothing for the R30 (see Pulse in board.h). */
static void flushOutputs() {
  if (!outputsDirty) return;
  outputsDirty = false;
  const uint32_t t0 = micros();
  car::write(curSteer, curThrottle, rawSteerUs, rawThrUs);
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
  car::setLights(on);
}

static bool fresh(bool seen, uint32_t lastMs, uint32_t now) { return seen && (uint32_t)(now - lastMs) < USB_FRESH_MS; }
static bool usbInControl(uint32_t now) { return fresh(usbSeen, lastUsbMs, now); }
static bool bleInControl(uint32_t now) { return fresh(bleSeen, lastBleMs, now); }

/** A frame from the phone link that is not in control: ignored (logged once per takeover attempt). */
static void refuse(const char* src) {
  static uint32_t lastLogMs = 0;
  refusedFrames++;
  const uint32_t now = millis();
  if ((uint32_t)(now - lastLogMs) > 5000) {
    lastLogMs = now;
    dlog::info("frames over %s ignored: the other phone link is in control", src);
  }
}

/** One valid command from the phone ("usb" or "ble") or from the debug drive test ("web"): the same rules apply to both. */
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
  if (usbInControl(now) || bleInControl(now)) {
    *error = "The phone link is active (USB or BLE frames are arriving): the drive test is refused.";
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

  car::begin();
  goNeutral();
  setLights(false);

  Serial.begin(115200);
  Serial.println();
  ble::begin(HOSTNAME);   // BLE link (ESP32 family; does nothing on the ESP8266). Advertising starts in loop().
  dlog::info("RemoteStream RC controller ready (" BOARD_NAME ", car: %s), last reset: %s", car::NAME, dlog::resetReason());
  if (dlog::debug()) dlog::info("debug mode ON (build default)");
  if (ble::ENABLED) dlog::info("BLE link on, name %s", HOSTNAME);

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
      if (bleInControl(millis())) { refuse("USB"); continue; }
      lastUsbMs = millis();
      usbSeen = true;
      usbFrames++;
      onCommand(cmd, "usb");
    }
  }

  // The same for the BLE link (bytes copied out of the BLE task's buffer).
  if (ble::ENABLED) {
    if (ble::connects != bleConnectsSeen) {
      bleConnectsSeen = ble::connects;
      dlog::info("BLE: phone connected");
      bleReplayDue = true;
    }
    if (ble::disconnects != bleDisconnectsSeen) {
      bleDisconnectsSeen = ble::disconnects;
      dlog::info("BLE: phone disconnected (reason 0x%x)", ble::lastReason);
    }
    uint8_t buf[64];
    for (int budget = 4; budget > 0; budget--) {
      const size_t n = ble::read(buf, sizeof(buf));
      if (n == 0) break;
      for (size_t i = 0; i < n; i++) {
        proto::Command cmd;
        bytesRx++;
        if (!bleParser.feed(buf[i], cmd)) continue;
        if (usbInControl(millis())) { refuse("BLE"); continue; }
        if (bleReplayDue) {
          bleReplayDue = false;
          dlog::replay();   // the boot / Wi-Fi log for the phone's debug panel (also goes out on the serial line)
        }
        lastBleMs = millis();
        bleSeen = true;
        bleFrames++;
        onCommand(cmd, "ble");
      }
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

  // Wi-Fi and phone control are exclusive: control frames over USB or BLE => Wi-Fi off (for USB the log is replayed on the serial line
  // for the phone's debug panel; BLE replays it on connecting); both silent for USB_IDLE_MS and not armed => Wi-Fi back (OTA, status page,
  // drive test). BLE keeps running when Wi-Fi is on (the chip shares its radio between the two).
  const bool usbActive = usbInControl(now);
  const bool bleActive = bleInControl(now);
  if ((usbActive || bleActive) && net::radioEnabled() && net::WIFI_WANTED) {
    if (usbActive) dlog::replay();
    net::radioOff();
  } else if (!usbActive && !bleActive && !net::radioEnabled() && !armed && (uint32_t)(now - lastUsbMs) > USB_IDLE_MS &&
             (uint32_t)(now - lastBleMs) > USB_IDLE_MS) {
    net::radioOnAgain();
  }
  // Not visible over BLE while USB is in control (and never while a phone is connected over BLE, see blelink.h).
  ble::advertise(!usbActive);

  // OTA requests and the firmware upload are only looked at while the car is disarmed (and the radio is on).
  net::loop(!armed);
  flushOutputs();  // a web drive command may have changed the wanted values
  car::tick(millis());  // analog readings of the H-bridge car

  updateStatusLed();

  // Fresh clock reading: net::loop() may have handled a web drive command, which stores a newer lastFrameMs than `now`.
  const uint32_t t = millis();
  if (statusDue || t - lastStatusMs >= STATUS_PERIOD_MS) {
    statusDue = false;
    lastStatusMs = t;
    // One line the app shows in its debug panel. "age" = ms since the last valid frame, wifi = joined the network.
    Print& o = ble::out();   // serial line, and the BLE phone if one is connected
    o.printf("S armed=%d fs=%d steer=%d thr=%d lt=%d wifi=%d ok=%lu age=%lu bad=%lu", armed ? 1 : 0, failsafe ? 1 : 0, curSteer,
                  curThrottle, lightsOn ? 1 : 0, net::connected() ? 1 : 0, (unsigned long)framesOk, (unsigned long)(t - lastFrameMs),
                  (unsigned long)parser.dropped());
    car::statusExtra(o);   // H-bridge car: " cur=<mA> vbat=<mV>"
    if (dlog::debug()) {
      o.printf(" dbg=1 lm=%lu rx=%lu", (unsigned long)(loopMaxUs / 1000), (unsigned long)bytesRx);
    }
    if (ble::ENABLED) o.printf(" ln=%s", usbInControl(t) ? "usb" : (bleInControl(t) ? "ble" : "-"));
    o.println();
  }

  ble::pump();   // queued text lines out to the BLE phone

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
  s.bleFrames = bleFrames;
  s.bleAgeMs = bleSeen ? (int32_t)(t - lastBleMs) : -1;
  s.refused = refusedFrames;
  s.failsafes = failsafeCount;
  s.arms = armCount;
  s.car = car::NAME;
  s.currentMa = car::currentMa();
  s.vbatMv = car::vbatMv();

  if (t - lastSummaryMs >= 1000) {
    lastSummaryMs = t;
    s.loopMaxMs = loopMaxUs / 1000;
    dlog::verbose("D lm=%lums servo=%lums heap=%u rx=%lu drop=%lu usb=%lu ble=%lu web=%lu ref=%lu rssi=%d", (unsigned long)s.loopMaxMs,
                  (unsigned long)(flushMaxUs / 1000), (unsigned)ESP.getFreeHeap(), (unsigned long)bytesRx,
                  (unsigned long)(s.dropped + bleParser.dropped()), (unsigned long)usbFrames, (unsigned long)bleFrames,
                  (unsigned long)webFrames, (unsigned long)refusedFrames, net::connected() ? (int)WiFi.RSSI() : 0);
    loopMaxUs = 0;
    flushMaxUs = 0;
  }
  yield();
}
