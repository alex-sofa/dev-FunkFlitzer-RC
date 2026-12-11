// Optional Wi-Fi + OTA update support for the RC controller.
//
// Everything here is OFF unless src/secrets.h exists (copy secrets.example.h; the file is git-ignored):
//   * WIFI_SSID empty/missing      -> Wi-Fi radio stays off, exactly like the firmware without this file
//   * OTA_PASSWORD empty/missing   -> Wi-Fi joins the network but OTA stays off (an unprotected OTA would let anybody
//                                     on the network reflash a car controller)
//
// The connection never blocks: control over USB keeps working while the network is down, and the ESP reconnects
// by itself. OTA and the firmware upload are only serviced while the car is disarmed (see loop()), and the outputs are forced
// to neutral when an update starts. Wi-Fi and USB control are exclusive: radioOff() while control frames arrive over USB, radioOnAgain()
// after the USB link has been silent (main.cpp).
// Driving commands come from USB serial. The only exception is the debug-mode drive test of carpage.h: off by default, refused while
// the phone link is active, throttle clamped, same arming and failsafe rules.
#pragma once

#include <Arduino.h>
#include <ArduinoOTA.h>
#if defined(ESP8266)
#include <ESP8266WiFi.h>
#include <ESP8266mDNS.h>
#else
#include <ESPmDNS.h>
#include <WiFi.h>
#endif

#include "carpage.h"
#include "log.h"
#include "webupdate.h"

#if __has_include("secrets.h")
#include "secrets.h"
#endif
#ifndef WIFI_SSID
#define WIFI_SSID ""
#endif
#ifndef WIFI_PASSWORD
#define WIFI_PASSWORD ""
#endif
#ifndef OTA_PASSWORD
#define OTA_PASSWORD ""
#endif
#ifndef HOSTNAME
#define HOSTNAME "rc-car"
#endif

namespace net {

constexpr bool WIFI_WANTED = sizeof(WIFI_SSID) > 1;
constexpr bool OTA_WANTED = WIFI_WANTED && sizeof(OTA_PASSWORD) > 1;

static bool otaStarted = false;
static bool radioOn = true;               // false while the USB link owns the board: Wi-Fi and USB control are exclusive
static bool serversRunning = false;       // web server + ArduinoOTA listening (they die with the radio and are restarted)
static bool updateAllowed = false;        // = car disarmed, refreshed by loop()
static void (*startHook)() = nullptr;     // outputs to neutral when an update begins
static volatile bool gotIp = false;       // set in the Wi-Fi event, handled in loop()
#if defined(ESP8266)
static WiFiEventHandler gotIpHandler;
#endif

inline bool connected() { return WiFi.status() == WL_CONNECTED; }

/** onOtaStart: called when an update begins (the sketch puts the outputs to neutral). */
inline void begin(void (*onOtaStart)()) {
  if (!WIFI_WANTED) {
    // Radio off: less current and no Wi-Fi interrupts disturbing the servo pulses.
    WiFi.persistent(false);
    WiFi.mode(WIFI_OFF);
#if defined(ESP8266)
    WiFi.forceSleepBegin();
#endif
    dlog::info("no secrets.h: Wi-Fi and OTA are off");
    return;
  }

  WiFi.persistent(false);                 // do not wear the flash with credentials
  // No modem power save: with it the board only listens at every DTIM beacon, so each incoming packet (every step of an HTTP request
  // of the drive test, ping, ...) can wait 100-300 ms. Costs about 60 mA, which the BEC rail has.
#if defined(ESP8266)
  WiFi.mode(WIFI_STA);
  WiFi.setSleepMode(WIFI_NONE_SLEEP);
  WiFi.hostname(HOSTNAME);
  WiFi.setAutoReconnect(true);
  gotIpHandler = WiFi.onStationModeGotIP([](const WiFiEventStationModeGotIP&) { gotIp = true; });
#else
  WiFi.mode(WIFI_STA);
  WiFi.setSleep(false);
  WiFi.setHostname(HOSTNAME);
  WiFi.setAutoReconnect(true);
  WiFi.onEvent([](WiFiEvent_t, WiFiEventInfo_t) { gotIp = true; }, ARDUINO_EVENT_WIFI_STA_GOT_IP);
#endif
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);   // returns at once; the connection comes up in the background
  dlog::info("Wi-Fi: connecting");

  startHook = onOtaStart;
  if (OTA_WANTED) {
    ArduinoOTA.setHostname(HOSTNAME);
    ArduinoOTA.setPassword(OTA_PASSWORD);
    ArduinoOTA.onStart([onOtaStart]() {
      if (onOtaStart) onOtaStart();
      dlog::info("OTA update starting");
    });
    ArduinoOTA.onEnd([]() { dlog::info("OTA update done, restarting"); });
    ArduinoOTA.onError([](ota_error_t e) { dlog::info("OTA error %u", (unsigned)e); });
  } else {
    dlog::info("OTA_PASSWORD not set: OTA stays off");
  }
}

/** False while the radio is switched off for the USB link (see radioOff()). */
inline bool radioEnabled() { return radioOn; }

/**
 * Wi-Fi and USB control are EXCLUSIVE. While control frames arrive over USB the radio is OFF: the web server blocks the main loop for
 * up to seconds (it waits for slow requests), which loses serial bytes and delays the failsafe, and the radio disturbs the servo timing.
 * Debugging in that mode goes over the USB serial line (the log is replayed there, see dlog::replay()).
 */
inline void radioOff() {
  if (!WIFI_WANTED || !radioOn) return;
  radioOn = false;
  gotIp = false;
  if (serversRunning) {
    webupdate::stop();
    ArduinoOTA.end();
    serversRunning = false;
  }
#if defined(ESP8266)
  WiFi.disconnect();
  WiFi.mode(WIFI_OFF);
  WiFi.forceSleepBegin();
#else
  WiFi.disconnect(true);
  WiFi.mode(WIFI_OFF);
#endif
  dlog::info("Wi-Fi OFF: the phone link (USB or BLE) owns the board");
}

/** The USB link has been silent for a while: Wi-Fi again (a few seconds until the address is back, then OTA and the pages). */
inline void radioOnAgain() {
  if (!WIFI_WANTED || radioOn) return;
  radioOn = true;
#if defined(ESP8266)
  WiFi.forceSleepWake();
  delay(1);
  WiFi.mode(WIFI_STA);
  WiFi.setSleepMode(WIFI_NONE_SLEEP);
  WiFi.hostname(HOSTNAME);
  WiFi.setAutoReconnect(true);
#else
  WiFi.setHostname(HOSTNAME);
  WiFi.mode(WIFI_STA);
  WiFi.setSleep(false);
  WiFi.setAutoReconnect(true);
#endif
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
  dlog::info("Wi-Fi ON: no phone link, connecting");
}

/** Call from loop(). allowOta=false (car armed) means update requests are not even looked at. */
inline void loop(bool allowOta) {
  if (!WIFI_WANTED || !radioOn) return;
  if (gotIp) {
    gotIp = false;
    dlog::info("Wi-Fi connected: %s (%d dBm)%s", WiFi.localIP().toString().c_str(), (int)WiFi.RSSI(),
               OTA_WANTED ? ", OTA ready" : "");
    if (OTA_WANTED) {
      if (!otaStarted) {
        ArduinoOTA.begin();               // starts the update listener and the mDNS name <HOSTNAME>.local
        // Same password and rules from a browser: http://rc-car.local/ (see webupdate.h); status, log and drive test: /car (carpage.h)
        webupdate::begin(OTA_PASSWORD, {"RC controller", []() { return updateAllowed; }, []() { if (startHook) startHook(); },
                                        carpage::registerRoutes, "/car", "Status, log and drive test"});
        otaStarted = true;
        serversRunning = true;
      } else if (!serversRunning) {
        webupdate::resume();              // the radio was switched off and is back: listen again
        ArduinoOTA.begin();
        serversRunning = true;
      } else {
#if defined(ESP8266)
        MDNS.notifyAPChange();            // reconnected: announce the name again
#endif
      }
    }
  }
  updateAllowed = allowOta;
  if (otaStarted) {
    webupdate::loop();                    // pages are served always; the firmware upload itself refuses while armed (webupdate.h)
    if (allowOta) ArduinoOTA.handle();    // OTA requests are only looked at while disarmed
  }
}

}  // namespace net
