// Optional Bluetooth Low Energy (BLE) link to the phone, next to the USB serial link (ESP32 family only; the ESP8266 has no Bluetooth).
//
// Same bytes as over USB, in both directions: the phone writes the 6-byte control frames (Shared/protocol/PROTOCOL.md), the board sends
// its text lines ("S ..." status, "# ..." log). Only the transport differs:
//
//   service  6E400001-B5A3-F393-E0A9-E50E24DCCA9E   (the common "Nordic UART" layout, so generic BLE terminal apps can talk to it too)
//   RX       6E400002-...  write / write without response: control frames from the phone (a write may hold one or several frames)
//   TX       6E400003-...  notify: the board's text lines, cut into pieces of at most (MTU - 3) bytes; the phone joins them at '\n'
//
// Rules (main.cpp): USB and BLE are never in control at the same time. The link whose frames arrived first stays in control until it has
// been silent for 1 s; frames of the other link are ignored meanwhile. The board does not advertise while USB is in control, and only one
// phone can be connected. Wi-Fi is off while either phone link is in control (as for USB alone).
// NOT protected yet: any phone nearby can connect while the board advertises (passkey pairing is a to-do, see README.md).
//
// Build switch: -DBLE_LINK=0 leaves BLE out (default: on for the ESP32 family, off for the ESP8266).
//
// Threads: the BLE stack calls the callbacks below from its own task. They only copy received bytes into a stream buffer and set
// counters; everything else (parsing, logging, sending) happens in loop().
#pragma once

#include <Arduino.h>

#ifndef BLE_LINK
#if defined(ESP8266)
#define BLE_LINK 0
#else
#define BLE_LINK 1
#endif
#endif

#if BLE_LINK && defined(ESP8266)
#error "BLE_LINK needs a chip of the ESP32 family (the ESP8266 has no Bluetooth)"
#endif

#if BLE_LINK
#include <NimBLEDevice.h>
#include <freertos/FreeRTOS.h>
#include <freertos/stream_buffer.h>
#endif

namespace ble {

constexpr bool ENABLED = BLE_LINK != 0;

#if BLE_LINK

static const char* const SERVICE_UUID = "6E400001-B5A3-F393-E0A9-E50E24DCCA9E";
static const char* const RX_UUID = "6E400002-B5A3-F393-E0A9-E50E24DCCA9E";
static const char* const TX_UUID = "6E400003-B5A3-F393-E0A9-E50E24DCCA9E";

constexpr size_t RX_BUF = 512;     // received control bytes waiting for loop() (85 frames)
constexpr size_t TX_BUF = 3072;    // text waiting to be sent (the log replay is about 2 KB)
constexpr size_t MAX_CHUNK = 180;  // bytes per notification at most (also limited by the MTU)

static NimBLEServer* server = nullptr;
static NimBLECharacteristic* txChr = nullptr;
static StreamBufferHandle_t rxBuf = nullptr;
static volatile bool linkUp = false;
static volatile uint16_t mtu = 23;
static volatile uint32_t connects = 0, disconnects = 0, rxOverflow = 0;
static volatile int lastReason = 0;
static bool started = false;

// Text waiting to be sent (ring, loop() only).
static char txq[TX_BUF];
static size_t txHead = 0, txLen = 0;

class ServerCallbacks : public NimBLEServerCallbacks {
  void onConnect(NimBLEServer* s, NimBLEConnInfo& info) override {
    mtu = 23;
    linkUp = true;
    connects++;
    // Ask for a short connection interval (7.5 .. 15 ms, units of 1.25 ms), no skipped events, 1 s supervision timeout (units of 10 ms).
    // The phone decides; the app asks for "high priority" from its side as well.
    s->updateConnParams(info.getConnHandle(), 6, 12, 0, 100);
  }
  void onDisconnect(NimBLEServer*, NimBLEConnInfo&, int reason) override {
    linkUp = false;
    lastReason = reason;
    disconnects++;
  }
  void onMTUChange(uint16_t m, NimBLEConnInfo&) override { mtu = m; }
};

class RxCallbacks : public NimBLECharacteristicCallbacks {
  void onWrite(NimBLECharacteristic* c, NimBLEConnInfo&) override {
    const NimBLEAttValue v = c->getValue();
    if (xStreamBufferSend(rxBuf, v.data(), v.length(), 0) != v.length()) rxOverflow++;
  }
};

/** Starts the BLE stack and the service; advertising is started by advertise(). name = what the phone shows in a scan. */
inline void begin(const char* name) {
  rxBuf = xStreamBufferCreate(RX_BUF, 1);
  NimBLEDevice::init(name);
  NimBLEDevice::setMTU(247);
  server = NimBLEDevice::createServer();
  static ServerCallbacks serverCb;
  server->setCallbacks(&serverCb);
  server->advertiseOnDisconnect(false);  // loop() decides (not while USB is in control)
  NimBLEService* svc = server->createService(SERVICE_UUID);
  NimBLECharacteristic* rx = svc->createCharacteristic(RX_UUID, NIMBLE_PROPERTY::WRITE | NIMBLE_PROPERTY::WRITE_NR);
  static RxCallbacks rxCb;
  rx->setCallbacks(&rxCb);
  txChr = svc->createCharacteristic(TX_UUID, NIMBLE_PROPERTY::NOTIFY);
  server->start();   // the GATT table (NimBLE 2.x starts services together with the server)
  NimBLEAdvertising* adv = NimBLEDevice::getAdvertising();
  adv->setName(name);
  adv->addServiceUUID(SERVICE_UUID);
  adv->enableScanResponse(true);
  started = true;
}

inline bool connected() { return started && linkUp; }

/** Advertise (be visible to the phone) or not. Called from every loop pass; never advertises while a phone is connected. */
inline void advertise(bool want) {
  if (!started) return;
  NimBLEAdvertising* adv = NimBLEDevice::getAdvertising();
  const bool on = adv->isAdvertising();
  if (want && !linkUp && !on) adv->start();
  else if ((!want || linkUp) && on) adv->stop();
}

/** Copies received control bytes into buf; returns how many (0 = nothing waiting). */
inline size_t read(uint8_t* buf, size_t max) {
  if (!started) return 0;
  return xStreamBufferReceive(rxBuf, buf, max, 0);
}

/** Queues one complete text line (with its '\n') for the phone; dropped whole when there is no room or no phone. */
inline void queueLine(const char* s, size_t n) {
  if (!connected() || n > TX_BUF - txLen) return;
  for (size_t i = 0; i < n; i++) txq[(txHead + txLen + i) % TX_BUF] = s[i];
  txLen += n;
}

/** Sends queued text as notifications; stops when the stack has no room (the rest goes in the next loop pass). Call from loop(). */
inline void pump() {
  if (!connected()) {
    txLen = 0;
    return;
  }
  const size_t limit = mtu > 3 ? min((size_t)(mtu - 3), MAX_CHUNK) : 20;
  for (int budget = 4; budget > 0 && txLen > 0; budget--) {
    const size_t contiguous = min(txLen, TX_BUF - txHead);
    const size_t n = min(contiguous, limit);
    txChr->setValue((const uint8_t*)&txq[txHead], n);
    if (!txChr->notify()) break;
    txHead = (txHead + n) % TX_BUF;
    txLen -= n;
  }
}

#else  // no BLE: the same calls do nothing, so main.cpp needs no #if

inline void begin(const char*) {}
inline bool connected() { return false; }
inline void advertise(bool) {}
inline size_t read(uint8_t*, size_t) { return 0; }
inline void queueLine(const char*, size_t) {}
inline void pump() {}
static volatile uint32_t connects = 0, disconnects = 0, rxOverflow = 0;
static volatile int lastReason = 0;
static volatile uint16_t mtu = 0;

#endif

/**
 * Where the board's text lines go: always the serial line (USB), and the BLE phone while one is connected. Use it instead of Serial
 * for everything the phone should see ("S ..." and "# ..." lines).
 */
class LinkOut : public Print {
 public:
  size_t write(uint8_t c) override {
    Serial.write(c);
    if (ENABLED) add((const char*)&c, 1);
    return 1;
  }
  size_t write(const uint8_t* buf, size_t size) override {
    Serial.write(buf, size);
    if (ENABLED) add((const char*)buf, size);
    return size;
  }

 private:
  void add(const char* s, size_t n) {
    for (size_t i = 0; i < n; i++) {
      if (len_ < sizeof(line_)) line_[len_++] = s[i];
      if (s[i] == '\n' || len_ == sizeof(line_)) {
        if (line_[len_ - 1] != '\n') line_[len_ - 1] = '\n';  // an over-long line is cut, but still ends the line
        queueLine(line_, len_);
        len_ = 0;
      }
    }
  }
  char line_[200];
  size_t len_ = 0;
};

inline LinkOut& out() {
  static LinkOut o;
  return o;
}

}  // namespace ble
