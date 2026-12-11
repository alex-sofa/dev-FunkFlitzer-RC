// Debug mode flag and a small in-RAM log for the RC controller.
//
// `Serial` (and BLE, blelink.h) is the phone link, so nobody can read the board's messages while the car is in use. Everything the firmware says goes
// into a ring buffer as well; the status page (carpage.h, http://rc-car.local/car) shows it over Wi-Fi, and replay() sends the whole
// ring to the phone when a phone link takes over (USB from Wi-Fi, or a new BLE connection).
//
//   info(...)     always: stored in the ring and printed on the phone link(s) as "# text" (the phone ignores lines that do not start with "S ")
//   verbose(...)  only while debug mode is on: more events and a one-line summary per second
//
// debug mode: OFF after every boot unless the build sets -DDEBUG_MODE_DEFAULT=1. It is switched on from the status page (only while the
// car is disarmed). It adds verbosity AND is the precondition for the drive buttons of the web page (see carpage.h).
#pragma once

#include <Arduino.h>
#include <stdarg.h>

#include "blelink.h"
#if !defined(ESP8266)
#include <esp_system.h>
#endif

#ifndef DEBUG_MODE_DEFAULT
#define DEBUG_MODE_DEFAULT 0
#endif

namespace dlog {

constexpr int LINES = 40;
constexpr int WIDTH = 96;

struct Ring {
  char text[LINES][WIDTH];
  uint32_t atMs[LINES];
  uint32_t count = 0;  // lines ever written
};

inline Ring& ring() {
  static Ring r;
  return r;
}

inline bool& debug() {
  static bool on = DEBUG_MODE_DEFAULT != 0;
  return on;
}

inline void vadd(bool toSerial, const char* fmt, va_list ap) {
  Ring& r = ring();
  const uint32_t i = r.count % LINES;
  vsnprintf(r.text[i], WIDTH, fmt, ap);
  r.atMs[i] = millis();
  r.count++;
  if (toSerial) {
    ble::out().print("# ");
    ble::out().println(r.text[i]);
  }
}

/** Always stored and printed. */
inline void info(const char* fmt, ...) {
  va_list ap;
  va_start(ap, fmt);
  vadd(true, fmt, ap);
  va_end(ap);
}

/** Only while debug mode is on. */
inline void verbose(const char* fmt, ...) {
  if (!debug()) return;
  va_list ap;
  va_start(ap, fmt);
  vadd(true, fmt, ap);
  va_end(ap);
}

/**
 * Prints the whole ring on the phone link(s) (oldest first, with the board's uptime), so the phone's USB debug panel also shows what happened
 * before it connected (boot, Wi-Fi, OTA). Called when the USB link takes over from Wi-Fi. About 2 KB, a fraction of a second at 115200.
 */
inline void replay() {
  const Ring& r = ring();
  const uint32_t n = r.count < (uint32_t)LINES ? r.count : (uint32_t)LINES;
  Print& o = ble::out();
  o.println("# --- log so far (board uptime in s) ---");
  for (uint32_t k = 0; k < n; k++) {
    const uint32_t i = (r.count - n + k) % LINES;
    o.printf("# [%lu.%03lu] %s\n", (unsigned long)(r.atMs[i] / 1000), (unsigned long)(r.atMs[i] % 1000), r.text[i]);
  }
  o.println("# --- end of log ---");
}

inline const char* resetReason() {
#if defined(ESP8266)
  static String s;
  s = ESP.getResetReason();
  return s.c_str();
#else
  switch (esp_reset_reason()) {
    case ESP_RST_POWERON: return "power on";
    case ESP_RST_SW: return "software restart";
    case ESP_RST_PANIC: return "panic (crash)";
    case ESP_RST_INT_WDT: return "interrupt watchdog";
    case ESP_RST_TASK_WDT: return "task watchdog";
    case ESP_RST_WDT: return "other watchdog";
    case ESP_RST_BROWNOUT: return "brown-out (supply dipped)";
    case ESP_RST_DEEPSLEEP: return "deep sleep";
    default: return "other";
  }
#endif
}

}  // namespace dlog
