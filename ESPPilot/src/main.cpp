// ESPPilot: ESP32-S3 camera board on the car, Wi-Fi only.
//
//   camera (OV2640 JPEG) --WebSocket binary--> Relay --> browser (Cockpit)
//   browser (Cockpit) --6-byte control frame--> Relay --WebSocket binary--> this board --PWM--> steering servo, brushed ESC, lights
//
// The board joins the Relay as the *sender* of a room with kind "mjpeg" (see README.md): every JPEG frame is one binary message,
// control frames come back as binary messages, the status line goes out as a small JSON text message.
//
// Safety (same rules as AndroidPilot_Bridge):
//   * outputs are neutral at boot and until the car is armed; arming needs ARM=0 first, then ARM=1 with the throttle near neutral
//   * no valid control frame for FAILSAFE_MS, or the link to the relay drops => neutral, disarmed, lights off
//   * OTA updates are only serviced while disarmed and need a password
//   * there is no other way to drive the car than control frames through the relay

#include <Arduino.h>
#include <ArduinoOTA.h>
#include <WebSocketsClient.h>
#include <WiFi.h>
#include <WiFiUdp.h>
#include <fcntl.h>
#include <lwip/sockets.h>
#include <esp_system.h>
#include <esp_wifi.h>
#include <freertos/FreeRTOS.h>
#include <freertos/semphr.h>
#include <freertos/task.h>

#include "camera_pins.h"
#include "config.h"
#include "hbridge.h"
#include "protocol.h"
#include "webupdate.h"
#include "camsettings.h"

#if __has_include("secrets.h")
#include "secrets.h"
#endif
#ifndef WIFI_SSID
#define WIFI_SSID ""
#endif
#ifndef WIFI_PASSWORD
#define WIFI_PASSWORD ""
#endif
#ifndef RELAY_HOST
#define RELAY_HOST ""
#endif
#ifndef RELAY_PORT
#define RELAY_PORT 8080
#endif
#ifndef RELAY_TLS
#define RELAY_TLS 0
#endif
// The lobby the car joins ("Default" is the standard) and its password (empty = none: the default lobby has none).
#ifndef RELAY_LOBBY
#define RELAY_LOBBY "Default"
#endif
#ifndef RELAY_PASSWORD
#define RELAY_PASSWORD ""
#endif
#ifndef ROOM
#define ROOM "esp1"
#endif
#ifndef OTA_PASSWORD
#define OTA_PASSWORD ""
#endif
#ifndef HOSTNAME
#define HOSTNAME "esppilot"
#endif

constexpr bool CONFIGURED = sizeof(WIFI_SSID) > 1 && sizeof(RELAY_HOST) > 1;
constexpr bool OTA_WANTED = CONFIGURED && sizeof(OTA_PASSWORD) > 1;

#if !OUTPUT_HBRIDGE
// ---- LEDC channels (0 is used by the camera clock) -------------------------------------------------------------
constexpr int CH_STEER = 2, CH_THROTTLE = 3, CH_LIGHTS = 4;

static void pwmBegin(int pin, int ch) {
#if ESP_ARDUINO_VERSION_MAJOR >= 3
  ledcAttach(pin, PWM_FREQ_HZ, PWM_BITS);
#else
  ledcSetup(ch, PWM_FREQ_HZ, PWM_BITS);
  ledcAttachPin(pin, ch);
#endif
}

/** Pulse of `us` microseconds in a 20 ms period. */
static void pwmWriteUs(int pin, int ch, int us) {
  const uint32_t duty = (uint32_t)(((uint64_t)us << PWM_BITS) / (1000000 / PWM_FREQ_HZ));
#if ESP_ARDUINO_VERSION_MAJOR >= 3
  ledcWrite(pin, duty);
#else
  ledcWrite(ch, duty);
#endif
}
#endif  // !OUTPUT_HBRIDGE

// ---- car state ------------------------------------------------------------------------------------------------
proto::Parser parser;
volatile bool armed = false;   // armed, failsafe, lastFrameMs ... are shared by the control task and the main loop
bool lightsOn = false;
volatile bool needDisarmedFrame = true;  // after boot / failsafe: wait for ARM=0 before arming is allowed
volatile bool failsafe = true;           // true until the first valid frame arrives
volatile bool holding = false;           // short gap in the commands: motors neutral, still armed (see FAILSAFE_MS / FAILSAFE_HARD_MS)
volatile uint32_t holdCount = 0, hardCount = 0;   // how often since boot (status line)
volatile uint32_t lastFrameMs = 0;
int8_t curSteer = 0, curThrottle = 0;
uint32_t controlFrames = 0;

#if OUTPUT_HBRIDGE
// DC motor drivers (hbridge.h). The web test page may be driving: Cockpit commands take over (webActive is cleared), but the safety paths
// (failsafe, relay lost, ...) must not switch off a test that is running from the web page, which has its own failsafe.
static void writeOutputs(int8_t steer, int8_t throttle) {
  curSteer = steer;
  curThrottle = throttle;
  hb::st().webActive = false;
  hb::setFromCockpit(steer, throttle);
}

static void goNeutral() {
  curSteer = curThrottle = 0;
  if (!hb::webActive()) hb::setFromCockpit(0, 0);
}

static void setLights(bool on) {
  lightsOn = on;
  if (!hb::webActive()) hb::setLights(on);
}

/** The Cockpit is driving: control frames in the last second. The web test page is refused then. */
static bool cockpitBusy() { return !failsafe && (uint32_t)(millis() - lastFrameMs) < 1000; }
#else
static int toMicros(int8_t percent, int rangeUs, bool invert, int trimUs) {
  const int p = invert ? -percent : percent;
  return US_CENTER + trimUs + (p * rangeUs) / 100;
}

static void writeOutputs(int8_t steer, int8_t throttle) {
  curSteer = steer;
  curThrottle = throttle;
  pwmWriteUs(PIN_STEER, CH_STEER, toMicros(steer, STEER_RANGE_US, STEER_INVERT, STEER_TRIM_US));
  pwmWriteUs(PIN_THROTTLE, CH_THROTTLE, toMicros(throttle, THROTTLE_RANGE_US, THROTTLE_INVERT, 0));
}

static void goNeutral() { writeOutputs(0, 0); }

static void setLights(bool on) {
  lightsOn = on;
  pwmWriteUs(PIN_LIGHTS, CH_LIGHTS, on ? LIGHTS_ON_US : LIGHTS_OFF_US);
  if (PIN_LIGHTS_LED >= 0) digitalWrite(PIN_LIGHTS_LED, on ? HIGH : LOW);   // on-board LED in parallel (AI-Thinker flash LED)
}
#endif

/** Everything safe: neutral, disarmed, lights off; arming then needs a deliberate disarm -> arm again. */
static void safeStop() {
  armed = false;
  needDisarmedFrame = true;
  goNeutral();
  setLights(false);
}

static void onCommand(const proto::Command& c) {
  lastFrameMs = millis();
  failsafe = false;
  holding = false;
  controlFrames++;
  setLights((c.flags & proto::FLAG_LIGHTS) != 0);  // lights do not depend on arming

  const bool armRequested = (c.flags & proto::FLAG_ARM) != 0;
  if (!armRequested) {
    needDisarmedFrame = false;  // the operator explicitly disarmed (or never armed): arming is allowed again
    armed = false;
    goNeutral();
    return;
  }
  if (!armed) {
    // Rising edge of ARM: only accepted after a disarmed frame and with the throttle at neutral.
    if (!needDisarmedFrame && abs(c.throttle) <= ARM_MAX_THROTTLE) {
      armed = true;
    } else {
      goNeutral();
      return;
    }
  }
  writeOutputs(c.steer, c.throttle);
}

// ---- camera ---------------------------------------------------------------------------------------------------
bool cameraTried = false;   // the delayed start was attempted
volatile bool cameraReady = false;   // ... and worked: only then frames are taken

static bool initCamera() {
  camera_config_t c = {};
  c.ledc_channel = LEDC_CHANNEL_0;
  c.ledc_timer = LEDC_TIMER_0;
  c.pin_d0 = CAM_PIN_Y2;
  c.pin_d1 = CAM_PIN_Y3;
  c.pin_d2 = CAM_PIN_Y4;
  c.pin_d3 = CAM_PIN_Y5;
  c.pin_d4 = CAM_PIN_Y6;
  c.pin_d5 = CAM_PIN_Y7;
  c.pin_d6 = CAM_PIN_Y8;
  c.pin_d7 = CAM_PIN_Y9;
  c.pin_xclk = CAM_PIN_XCLK;
  c.pin_pclk = CAM_PIN_PCLK;
  c.pin_vsync = CAM_PIN_VSYNC;
  c.pin_href = CAM_PIN_HREF;
  c.pin_sccb_sda = CAM_PIN_SIOD;
  c.pin_sccb_scl = CAM_PIN_SIOC;
  c.pin_pwdn = CAM_PIN_PWDN;
  c.pin_reset = CAM_PIN_RESET;
  c.xclk_freq_hz = camset::cur().xclk * 1000000;   // MHz from the camera page / saved default (build default: CAM_XCLK_HZ)
  c.pixel_format = PIXFORMAT_JPEG;
  // Start with the biggest size so the frame buffers are big enough for any size chosen later on the camera page (/cam); the real size and
  // quality (build default, or the saved default, or what the page sets) are applied right after the init.
  c.frame_size = FRAMESIZE_UXGA;
  c.jpeg_quality = camset::cur().quality;
  c.fb_count = 2;                       // two buffers keep the sensor running while one frame is being sent ...
  c.fb_location = CAMERA_FB_IN_PSRAM;
  c.grab_mode = CAMERA_GRAB_LATEST;     // ... and fb_get() always returns the newest one, never an old queued frame

  if (esp_camera_init(&c) != ESP_OK) return false;
  camset::apply();   // size, quality, flip and mirror from the camera page / saved default (build defaults: CAM_VFLIP, CAM_HMIRROR)
  Serial.printf("# camera settings: size=%d quality=%d fps cap=%d\n", camset::cur().size, camset::cur().quality, camset::cur().fps);
  return true;
}

// ---- relay connection -----------------------------------------------------------------------------------------
// The library has no way to send one message in pieces, but its protected sendFrame() does: a JPEG goes out as fragments (first = binary,
// the rest = continuation frames, fin on the last), and the control task can use the socket between two fragments.
class VideoWs : public WebSocketsClient {
 public:
  // Header and payload leave in ONE write (headerToPayload): a separate 8 byte header segment makes the receiver wait for its delayed ACK (about 40 ms)
  // before the send buffer is free again, which capped the frame rate at about 10 fps whatever the frame size. n <= FRAG_BYTES.
  bool sendPart(const uint8_t* p, size_t n, bool first, bool fin) {
    static uint8_t buf[WEBSOCKETS_MAX_HEADER_SIZE + 2880];
    memcpy(buf + WEBSOCKETS_MAX_HEADER_SIZE, p, n);
    return sendFrame(&_client, first ? WSop_binary : WSop_continuation, buf, n, fin, true);
  }
  // Wi-Fi QoS (WMM): control, pings and status leave in the voice class, which the radio sends before the video backlog (the video is background).
  void markControl() {
#if !RELAY_TLS
    if (_client.tcp) {
      int tos = 0xB8;   // DSCP EF
      setsockopt(_client.tcp->fd(), IPPROTO_IP, IP_TOS, &tos, sizeof(tos));
    }
#endif
  }
};
VideoWs ws;
SemaphoreHandle_t wsMutex = nullptr;   // the WebSocket object belongs to one task at a time (held for one fragment or one ws.loop())
volatile uint32_t wsGen = 0;           // counts connections: a picture is never continued on a new connection
// Video over UDP (the relay hands out a key in its `joined` message): TCP's small window and the Wi-Fi round trip (tens of ms) capped the video at about
// 1 Mbit/s however good the signal; datagrams are not held back by ACKs. The WebSocket carries control, pings and the status line only.
int udpSock = -1;   // plain lwip socket: its own type of service (background) and no blocking
uint8_t udpKey[8];
volatile bool udpReady = false;   // set when the relay's `joined` carries a key, cleared when the connection drops
IPAddress udpIp;
bool udpIpOk = false;
uint16_t udpFrameId = 0;
volatile uint32_t udpDrops = 0, udpRetries = 0;   // frames lost because the Wi-Fi queue stayed full / datagrams that needed a retry (per second, see the status line)
char statusBuf[420];
volatile bool statusPending = false;   // the main loop writes the status line, the video task sends it (never inside a picture)
volatile bool wsUp = false;
volatile bool streaming = false;  // a browser is watching: only then frames are sent

static void onWs(WStype_t type, uint8_t* payload, size_t length) {
  switch (type) {
    case WStype_CONNECTED:
      wsUp = true;
      ws.markControl();
      wsGen++;
      udpReady = false;
      // Join as the sender of this room; kind "mjpeg" tells the relay and the cockpit that frames come as JPEG messages.
      ws.sendTXT("{\"type\":\"join\",\"role\":\"sender\",\"kind\":\"mjpeg\"}");
      Serial.println("# relay connected, joined room " ROOM);
      break;
    case WStype_DISCONNECTED:
      if (wsUp) Serial.println("# relay connection lost");
      udpReady = false;
      wsUp = false;
      streaming = false;
      safeStop();  // control only arrives through the relay: without it the car must not keep any command
      break;
    case WStype_TEXT: {
      // Tiny messages from the relay; a substring test is enough, no JSON library needed.
      const char* t = (const char*)payload;
      const char* uk = strstr(t, "\"udpKey\":\"");
#if !RELAY_TLS
      if (uk) {   // the relay's `joined`: video goes over UDP from now on (not through the TLS proxy: plain LAN connection only)
        uk += 10;
        bool ok = true;
        for (int i = 0; i < 8 && ok; i++) {
          char b[3] = {uk[2 * i], uk[2 * i + 1], 0};
          char* e = nullptr;
          udpKey[i] = (uint8_t)strtoul(b, &e, 16);
          ok = e && *e == 0;
        }
        udpReady = ok;
        if (ok) Serial.println("# video over UDP");
      }
#endif
      if (strstr(t, "\"peer-joined\"")) { streaming = true; Serial.println("# browser connected: streaming"); }
      else if (strstr(t, "\"peer-left\"")) { streaming = false; safeStop(); Serial.println("# browser left: stopped"); }
      else if (strstr(t, "\"error\"")) Serial.printf("# relay: %s\n", t);
      break;
    }
    case WStype_BIN:
      for (size_t i = 0; i < length; i++) {
        proto::Command cmd;
        if (parser.feed(payload[i], cmd)) onCommand(cmd);
      }
      break;
    default:
      break;
  }
}

// ---- Wi-Fi / OTA ----------------------------------------------------------------------------------------------
bool wifiUp = false;
bool otaStarted = false;
uint32_t lastWifiBeginMs = 0;   // a connect attempt that hangs is restarted after WIFI_RETRY_MS

static void startOta() {
  ArduinoOTA.setHostname(HOSTNAME);
  ArduinoOTA.setPassword(OTA_PASSWORD);
  ArduinoOTA.onStart([]() {
    streaming = false;
    safeStop();
    Serial.println("# OTA update starting");
  });
  ArduinoOTA.onEnd([]() { Serial.println("# OTA update done, restarting"); });
  ArduinoOTA.onError([](ota_error_t e) { Serial.printf("# OTA error %u\n", (unsigned)e); });
  ArduinoOTA.begin();  // update listener and the mDNS name <HOSTNAME>.local
  // Same password, same rules, but from a browser: http://esppilot.local/ (see webupdate.h)
#if OUTPUT_HBRIDGE
  hb::busyFn() = cockpitBusy;
  webupdate::begin(OTA_PASSWORD, {"ESPPilot", []() { return !armed && !hb::webActive(); }, []() { streaming = false; hb::allOff(); safeStop(); },
                                  []() { camset::registerRoutes(); hb::registerRoutes(); }, "/drive", "Motor test (PWM 0 to 100 %); camera settings: /cam"});
#else
  webupdate::begin(OTA_PASSWORD, {"ESPPilot", []() { return !armed; }, []() { streaming = false; safeStop(); }, camset::registerRoutes, "/cam",
                                  "Camera settings (frame size, quality, frame rate)"});
#endif
  otaStarted = true;
}

// Why does the Wi-Fi not come up? Reason codes of the driver, in words (the usual suspects first).
static const char* disconnectReason(uint8_t r) {
  switch (r) {
    case 2: return "AUTH_EXPIRE";
    case 8: return "ASSOC_LEAVE (the access point dropped us)";
    case 15: return "4WAY_HANDSHAKE_TIMEOUT (wrong password?)";
    case 200: return "BEACON_TIMEOUT (signal lost)";
    case 201: return "NO_AP_FOUND (name wrong, 5 GHz only, hidden or out of range)";
    case 202: return "AUTH_FAIL (wrong password or security mode)";
    case 203: return "ASSOC_FAIL";
    case 204: return "HANDSHAKE_TIMEOUT (wrong password?)";
    case 205: return "CONNECTION_FAIL";
    default: return "";
  }
}

static void onWifiEvent(WiFiEvent_t event, WiFiEventInfo_t info) {
  switch (event) {
    case ARDUINO_EVENT_WIFI_STA_CONNECTED:
      Serial.printf("# Wi-Fi: associated with the access point, channel %u\n", (unsigned)info.wifi_sta_connected.channel);
      break;
    case ARDUINO_EVENT_WIFI_STA_GOT_IP:
      Serial.printf("# Wi-Fi: got IP %s\n", WiFi.localIP().toString().c_str());
      break;
    case ARDUINO_EVENT_WIFI_STA_DISCONNECTED:
      Serial.printf("# Wi-Fi: not connected, reason %u %s\n", (unsigned)info.wifi_sta_disconnected.reason,
                    disconnectReason(info.wifi_sta_disconnected.reason));
      break;
    default:
      break;
  }
}

/** One scan before connecting: is our network visible at all, on which channel, how strong? (the board is 2.4 GHz only) */
static void reportScan() {
  Serial.println("# Wi-Fi: scanning ...");
  const int n = WiFi.scanNetworks(false, true);
  bool found = false;
  for (int i = 0; i < n; i++) {
    if (WiFi.SSID(i) == WIFI_SSID) {
      Serial.printf("# Wi-Fi: network found, channel %d, %d dBm, security type %d\n", (int)WiFi.channel(i), (int)WiFi.RSSI(i), (int)WiFi.encryptionType(i));
      found = true;
    }
  }
  if (!found) Serial.printf("# Wi-Fi: configured network NOT seen among %d networks (2.4 GHz only; check the name in secrets.h, distance, hidden SSID)\n", n);
  WiFi.scanDelete();
}

// ---- main -----------------------------------------------------------------------------------------------------
uint32_t lastFrameSentMs = 0, lastStatusMs = 0;
uint32_t framesSent = 0, bytesSent = 0;
uint32_t waitUsSum = 0, sendUsSum = 0, maxSendUs = 0;
volatile uint32_t maxFrameBytes = 0;   // biggest frame of the last second
int adaptQ = 0, baseQ = 0;   // JPEG quality in use (raised automatically while sends are slow) and the chosen one   // where the time goes: camera wait, blocking send (per second)

// ---- tasks ----------------------------------------------------------------------------------------------------
// controlTask (priority 5): the relay socket's receive side (control frames, pings), the failsafe. It never waits for a picture: the video task gives
//   the socket back after every fragment, so a control frame waits for one fragment at most (a few ms), however slow the link is.
// videoTask (priority 2): camera frames and the status line, sent as fragments.
// loop() (priority 1): Wi-Fi, OTA, web pages, status line text.
constexpr size_t FRAME_BUDGET_BYTES = 30 * 1024;   // a frame bigger than this makes the JPEG quality number go up
constexpr int QUALITY_WORST = 45;                 // ... but never beyond this (63 is the smallest picture)
constexpr size_t FRAG_BYTES = 2872;   // header (8 bytes) + 2872 = 2880 = two full TCP segments of 1440 bytes: small enough that one write never holds the socket long

static void controlTask(void*) {
  for (;;) {
    if (WiFi.status() == WL_CONNECTED) {   // no connect attempts (which block for a moment) while the Wi-Fi is down
      xSemaphoreTake(wsMutex, portMAX_DELAY);
      ws.loop();
      xSemaphoreGive(wsMutex);
    }
    // Failsafe: no valid control frame for FAILSAFE_MS (millis() is read fresh on purpose: ws.loop() may just have stored a NEWER lastFrameMs)
    if (!failsafe) {
      const uint32_t gap = (uint32_t)(millis() - lastFrameMs);
      if (gap > FAILSAFE_HARD_MS) {   // long silence: full failsafe, disarmed
        failsafe = true;
        holding = false;
        hardCount++;
        safeStop();
      } else if (gap > FAILSAFE_MS && !holding) {   // short gap: stop the motors, stay armed, resume with the next frame
        holding = true;
        holdCount++;
        goNeutral();
      }
    }
    vTaskDelay(1);
  }
}

/** One JPEG as fragments; the socket is free for the control task between two of them. false = the connection broke (it is reset, the next frame starts clean). */
/** One JPEG as UDP datagrams of 1400 bytes (key 8 | frame id 2 | fragment index 1 | fragment count 1 | data). No waiting for ACKs: false = a datagram could not be queued, the rest of the frame is dropped. */
static bool udpOpen() {
  if (udpSock >= 0) return true;
  udpSock = socket(AF_INET, SOCK_DGRAM, IPPROTO_UDP);
  if (udpSock < 0) return false;
  int tos = 0x20;   // DSCP CS1 = Wi-Fi "background": the video never overtakes control and pings
  setsockopt(udpSock, IPPROTO_IP, IP_TOS, &tos, sizeof(tos));
  fcntl(udpSock, F_SETFL, O_NONBLOCK);
  return true;
}

static bool sendJpegUdp(const uint8_t* buf, size_t len) {
  constexpr size_t UDP_FRAG = 1400;
  const size_t count = (len + UDP_FRAG - 1) / UDP_FRAG;
  if (count == 0 || count > 255) return false;   // 255 * 1400 = 357 KB: bigger frames are skipped
  if (!udpIpOk) udpIpOk = udpIp.fromString(RELAY_HOST) || WiFi.hostByName(RELAY_HOST, udpIp) == 1;
  if (!udpIpOk || !udpOpen()) return false;
  sockaddr_in sa;
  memset(&sa, 0, sizeof(sa));
  sa.sin_family = AF_INET;
  sa.sin_port = htons(RELAY_PORT);
  sa.sin_addr.s_addr = (uint32_t)udpIp;
  static uint8_t pkt[12 + UDP_FRAG];
  memcpy(pkt, udpKey, 8);
  pkt[8] = udpFrameId >> 8;
  pkt[9] = udpFrameId & 0xff;
  pkt[11] = (uint8_t)count;
  udpFrameId++;
  for (size_t i = 0; i < count; i++) {
    const size_t n = len - i * UDP_FRAG < UDP_FRAG ? len - i * UDP_FRAG : UDP_FRAG;
    pkt[10] = (uint8_t)i;
    memcpy(pkt + 12, buf + i * UDP_FRAG, n);
    // One more try after a short wait, then give the frame up: a stuck queue is the radio's way of saying "too much", and the video task slows down
    // (congestion control in videoTask) instead of pushing against it.
    bool sent = false;
    for (int tries = 0; tries < 2 && !sent; tries++) {
      sent = sendto(udpSock, pkt, 12 + n, 0, (sockaddr*)&sa, sizeof(sa)) == (ssize_t)(12 + n);
      if (!sent) { udpRetries++; vTaskDelay(pdMS_TO_TICKS(3)); }
    }
    if (!sent) { udpDrops++; return false; }
    vTaskDelay(1);   // pace: one datagram per millisecond at most (about 11 Mbit/s), a whole frame at once overflows the driver's transmit queue
  }
  return true;
}
static bool sendJpeg(const uint8_t* buf, size_t len) {
  const uint32_t gen = wsGen;
  size_t off = 0;
  while (off < len) {
    const size_t n = len - off < FRAG_BYTES ? len - off : FRAG_BYTES;
    xSemaphoreTake(wsMutex, portMAX_DELAY);
    bool ok = wsUp && wsGen == gen;
    const bool ours = ok;
    if (ok) ok = ws.sendPart(buf + off, n, off == 0, off + n >= len);
    if (ours && !ok) ws.disconnect();   // a half-sent picture would corrupt the stream: start the connection again
    xSemaphoreGive(wsMutex);
    if (!ok) return false;
    off += n;
    taskYIELD();
  }
  return true;
}

// Congestion control for the UDP video (AIMD): the radio's transmit queue is the bottleneck, and pushing against a full queue also delays control,
// pings and the heartbeat. A frame that could not be queued halves the send rate at once, pauses briefly and makes the next pictures smaller; the
// rate then climbs back by one frame per second per 8 good frames, up to the cap set on the camera page.
constexpr int CC_MIN_FPS = 4;
constexpr uint32_t CC_HOLDOFF_MS = 150;
volatile int ccFpsNow = 0;   // current congestion-controlled rate (status line)

static void videoTask(void*) {
  uint32_t lastSent = 0;
  uint32_t holdoffUntil = 0;
  int ccFps = 0, okStreak = 0;
  for (;;) {
    if (statusPending) {
      statusPending = false;
      xSemaphoreTake(wsMutex, portMAX_DELAY);
      if (wsUp) ws.sendTXT(statusBuf);
      xSemaphoreGive(wsMutex);
    }
    const int fpsCap = camset::cur().fps;
    if (ccFps <= 0 || ccFps > fpsCap) ccFps = fpsCap;
    ccFpsNow = ccFps;
    if (cameraReady && streaming && wsUp && WiFi.status() == WL_CONNECTED && (int32_t)(millis() - holdoffUntil) >= 0 && (millis() - lastSent) >= (1000u / (uint32_t)ccFps)) {
      const uint32_t startMs = millis();   // the frame period is measured from the START of a frame: the cap is the frame rate, not "gap after the send"
      const uint32_t t0 = micros();
      camera_fb_t* fb = esp_camera_fb_get();   // the newest frame (CAMERA_GRAB_LATEST); the camera keeps capturing into the other buffer meanwhile
      const uint32_t t1 = micros();
      if (fb) {
        if (fb->format == PIXFORMAT_JPEG) {
          // Frame size budget: a busy scene at a fixed JPEG quality is several times bigger than a plain one, and a burst that big overflows the
          // Wi-Fi transmit queue (retries, lost frames, a few fps). So the quality number goes up (smaller frames) at once when a frame is over the
          // budget and comes back down slowly when the frames are well below it.
          if (fb->len > maxFrameBytes) maxFrameBytes = fb->len;
          {
            sensor_t* sn = esp_camera_sensor_get();
            if (sn && adaptQ) {
              int q = adaptQ;
              if (fb->len > FRAME_BUDGET_BYTES * 2) q = adaptQ + 5;
              else if (fb->len > FRAME_BUDGET_BYTES) q = adaptQ + 2;
              else if (fb->len < FRAME_BUDGET_BYTES * 55 / 100 && adaptQ > baseQ) q = adaptQ - 1;
              if (q > QUALITY_WORST) q = QUALITY_WORST;
              if (q != adaptQ) { adaptQ = q; sn->set_quality(sn, adaptQ); }
            }
          }
          const bool ok = udpReady ? sendJpegUdp(fb->buf, fb->len) : sendJpeg(fb->buf, fb->len);
          const uint32_t sendUs = micros() - t1;
          if (ok) {
            waitUsSum += t1 - t0;
            sendUsSum += sendUs;
            if (sendUs > maxSendUs) maxSendUs = sendUs;
            framesSent++;
            bytesSent += fb->len;
            if (++okStreak >= 8) {
              okStreak = 0;
              if (ccFps < fpsCap) ccFps++;
            }
          } else if (udpReady) {   // a datagram could not be queued: slow down at once
            okStreak = 0;
            ccFps = ccFps / 2 < CC_MIN_FPS ? CC_MIN_FPS : ccFps / 2;
            holdoffUntil = millis() + CC_HOLDOFF_MS;
            sensor_t* sn2 = esp_camera_sensor_get();
            if (sn2 && adaptQ) { adaptQ = adaptQ + 3 > QUALITY_WORST ? QUALITY_WORST : adaptQ + 3; sn2->set_quality(sn2, adaptQ); }
          }
        }
        esp_camera_fb_return(fb);
        lastSent = startMs;
      }
    } else {
      vTaskDelay(pdMS_TO_TICKS(5));
    }
  }
}
void setup() {
  Serial.begin(115200);
  delay(200);
  Serial.println();
  Serial.println("# ESPPilot starting");
  Serial.printf("# reset reason %d (1 power on, 3 software, 4 panic, 5-7 watchdog, 15 BROWNOUT)\n", (int)esp_reset_reason());
  camset::load();   // saved camera defaults (frame size, quality, fps cap), if any

  // Outputs first and neutral: the ESC sees a neutral signal from the first moment (it needs it to arm).
#if OUTPUT_HBRIDGE
  hb::begin();   // both inputs of both drivers low (coast), LEDs off (open inputs)
  Serial.println("# output mode: DC motor drivers (MX1919 / MX08L), web test page /drive");
#else
  if (PIN_LIGHTS_LED >= 0) {
    pinMode(PIN_LIGHTS_LED, OUTPUT);
    digitalWrite(PIN_LIGHTS_LED, LOW);   // LED off from the first moment
  }
  pwmBegin(PIN_STEER, CH_STEER);
  pwmBegin(PIN_THROTTLE, CH_THROTTLE);
  pwmBegin(PIN_LIGHTS, CH_LIGHTS);
  goNeutral();
  setLights(false);
#endif

  // The camera is NOT started here: its start-up current peak, on top of the Wi-Fi start, is a classic cause of brown-out resets.
  // loop() starts it CAM_START_DELAY_MS after boot (Wi-Fi, relay and OTA already run by then).
  Serial.printf("# camera starts %lu s after boot\n", (unsigned long)(CAM_START_DELAY_MS / 1000));

  if (!CONFIGURED) {
    Serial.println("# no secrets.h (copy src/secrets.example.h): no Wi-Fi, the car stays idle");
    return;
  }

  WiFi.mode(WIFI_STA);
  WiFi.onEvent(onWifiEvent);
  WiFi.setHostname(HOSTNAME);
  reportScan();
  WiFi.setSleep(false);           // modem power save adds tens of milliseconds of jitter
  esp_wifi_set_ps(WIFI_PS_NONE);   // no modem power save
  camset::applyTx();              // transmit power from the camera page / saved default
  WiFi.setAutoReconnect(true);
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
  lastWifiBeginMs = millis();
  Serial.println("# Wi-Fi: connecting");

  // Lobby names may contain spaces: percent-encode anything that is not a letter, digit, - or _ (the room name is already restricted to those).
  auto enc = [](const char* v) {
    String o;
    for (const char* p = v; *p; p++) {
      const char c = *p;
      if (isalnum((unsigned char)c) || c == '-' || c == '_') o += c;
      else { char b[4]; snprintf(b, sizeof(b), "%%%02X", (unsigned char)c); o += b; }
    }
    return o;
  };
  String path = String("/?lobby=") + enc(RELAY_LOBBY) + "&room=" + ROOM;
  if (sizeof(RELAY_PASSWORD) > 1) path += String("&password=") + enc(RELAY_PASSWORD);
#if RELAY_TLS
  ws.beginSSL(RELAY_HOST, RELAY_PORT, path.c_str());   // note: no certificate check (README)
#else
  ws.begin(RELAY_HOST, RELAY_PORT, path.c_str());
#endif
  ws.onEvent(onWs);
  ws.setReconnectInterval(2000);
  ws.enableHeartbeat(10000, 3000, 2);   // a dead link is noticed within about 16 s (and the failsafe acts long before)
  lastFrameMs = millis();

  wsMutex = xSemaphoreCreateMutex();
  xTaskCreatePinnedToCore(controlTask, "control", 8192, nullptr, 5, nullptr, 1);
  xTaskCreatePinnedToCore(videoTask, "video", 8192, nullptr, 2, nullptr, 1);
}

void loop() {
  // Delayed camera start (see setup()); one attempt, the result is on the serial line and in the status line (cam=...)
  if (!cameraTried && millis() >= CAM_START_DELAY_MS) {
    cameraTried = true;
    cameraReady = initCamera();
    camset::stats().ready = cameraReady;
    if (cameraReady) Serial.println("# camera ready");
    else Serial.println("# Camera init FAILED: check the pin preset in camera_pins.h and that PSRAM is enabled (README)");
  }

  if (!CONFIGURED) {
    static uint32_t lastHint = 0;
    if (millis() - lastHint > 5000) { lastHint = millis(); Serial.println("# idle: create src/secrets.h"); }
    delay(50);
    return;
  }

  const uint32_t now = millis();

  // Wi-Fi up / down, announce once, start OTA after the first connection
  const bool up = WiFi.status() == WL_CONNECTED;
  if (up && !wifiUp) {
    camset::applyTx();   // the radio may fall back to its default power after a reconnect
    esp_wifi_set_ps(WIFI_PS_NONE);   // modem power save off, again after the connection is up (it adds latency and jitter)
    { wifi_ps_type_t ps = WIFI_PS_MAX_MODEM; esp_wifi_get_ps(&ps); Serial.printf("# Wi-Fi power save mode: %d (0 = none), tx power setting %d\n", (int)ps, (int)camset::cur().txpwr); }
    Serial.printf("# Wi-Fi connected: %s (%d dBm)%s\n", WiFi.localIP().toString().c_str(), (int)WiFi.RSSI(), OTA_WANTED ? ", OTA ready" : "");
    if (OTA_WANTED && !otaStarted) startOta();
  }
  if (!up && wifiUp) {
    // Wi-Fi lost (weak signal, access point gone): stop the car right now and drop the relay socket, so it is rebuilt at once when the
    // network is back instead of waiting for the heartbeat to notice the dead connection (up to about 16 s).
    Serial.println("# Wi-Fi lost: car stopped, reconnecting (the driver retries by itself)");
    streaming = false;
    safeStop();
    xSemaphoreTake(wsMutex, portMAX_DELAY);
    ws.disconnect();
    xSemaphoreGive(wsMutex);
  }
  wifiUp = up;
  if (!up && (now - lastWifiBeginMs) > 30000) {   // still not connected after 30 s: start the attempt again from scratch
    lastWifiBeginMs = now;
    Serial.println("# Wi-Fi: still not connected, retrying");
    WiFi.disconnect();
    WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
  }
#if OUTPUT_HBRIDGE
  hb::tick(now);
  if (otaStarted && hb::webActive()) webupdate::loop();   // the web test page needs the server while it drives (updates are refused then)
#endif
  if (otaStarted && !armed
#if OUTPUT_HBRIDGE
      && !hb::webActive()
#endif
  ) {   // update requests (ArduinoOTA and the web page) are only looked at while the car is disarmed
    static uint32_t lastWebMs = 0;
    if (now - lastWebMs >= 25) {   // web pages and OTA never take priority over driving and the camera: at most every 25 ms
      lastWebMs = now;
      ArduinoOTA.handle();
      webupdate::loop();
    }
  }

  // ws.loop(), the failsafe and the camera frames run in their own tasks (controlTask, videoTask above); this loop is Wi-Fi, OTA, web pages and status.

  // Adaptive compression, once per status period: a slow link (long blocking sends, big frames) stalls the whole loop, and a stalled loop misses
  // the relay's pings. So the JPEG quality number goes up (smaller frames) while sends are slow and comes back down while there is room.
  // (Evaluated below with the numbers of the last second.)

  // Status line: to the cockpit's control panel and the serial monitor
  if (now - lastStatusMs >= STATUS_PERIOD_MS) {
    const uint32_t dt = now - lastStatusMs;
    lastStatusMs = now;
    const unsigned fps = (unsigned)(framesSent * 1000UL / (dt ? dt : 1));
    const unsigned kb = framesSent ? (unsigned)(bytesSent / framesSent / 1024) : 0;
    // Where the time goes (averages over the last second): wait = camera delivering the next frame, send = blocking send to the relay.
    const float waitMs = framesSent ? waitUsSum / 1000.0f / framesSent : 0;
    const float sendMs = framesSent ? sendUsSum / 1000.0f / framesSent : 0;
    if (cameraReady && baseQ != camset::cur().quality) baseQ = adaptQ = camset::cur().quality;   // chosen on the camera page: start from there
    camset::Stats& cs = camset::stats();
    cs.fps = fps;
    cs.frameKB = kb;
    cs.kbps = (unsigned)(bytesSent * 8UL / (dt ? dt : 1));   // bytes * 8 bit / ms = kbit/s
    cs.waitMs = waitMs;
    cs.sendMs = sendMs;
    cs.maxSendMs = maxSendUs / 1000;
    cs.retries = udpRetries;
    cs.drops = udpDrops;
    cs.maxRetries = max(cs.maxRetries, cs.retries);
    cs.maxDrops = max(cs.maxDrops, cs.drops);
    cs.maxFrameKB = max(cs.maxFrameKB, (unsigned)(maxFrameBytes / 1024));
    cs.quality = adaptQ ? adaptQ : camset::cur().quality;
    cs.tempC = temperatureRead();   // internal sensor of the chip; the ESP32-S3 has no automatic thermal throttling: it would show here first
    cs.maxTempC = max(cs.maxTempC, cs.tempC);
    cs.mhz = getCpuFrequencyMhz();
    cs.heapK = ESP.getFreeHeap() / 1024;
    cs.rssi = up ? (int)WiFi.RSSI() : 0;
    cs.udp = udpReady ? 1 : 0;
    maxFrameBytes = 0;
    char text[380];
    // wifi=<ip> or wifi=down: the serial line shows at any time whether (and where) the board joined the network
    const String ip = up ? WiFi.localIP().toString() : String("down");
    snprintf(text, sizeof(text),
             "ESPPilot armed=%d fs=%d steer=%d thr=%d lt=%d fps=%u frame=%uKB rssi=%d wifi=%s relay=%d cam=%s wait=%.0fms send=%.0fms q=%d rst=%d heap=%uK min=%uK psram=%uK tx=%s drop=%u retry=%u temp=%.0fC cpu=%uMHz maxkb=%u cc=%d holds=%u hard=%u", armed ? 1 : 0,
             failsafe ? 1 : 0, curSteer, curThrottle, lightsOn ? 1 : 0, fps, kb, up ? (int)WiFi.RSSI() : 0, ip.c_str(), wsUp ? 1 : 0,
             cameraReady ? "ok" : (cameraTried ? "FAILED" : "waiting"), waitMs, sendMs, adaptQ ? adaptQ : camset::cur().quality, (int)esp_reset_reason(), (unsigned)(ESP.getFreeHeap() / 1024), (unsigned)(ESP.getMinFreeHeap() / 1024), (unsigned)(ESP.getFreePsram() / 1024), udpReady ? "udp" : "ws", (unsigned)udpDrops, (unsigned)udpRetries, temperatureRead(), (unsigned)getCpuFrequencyMhz(), (unsigned)(maxFrameBytes / 1024), (int)ccFpsNow, (unsigned)holdCount, (unsigned)hardCount);
#if OUTPUT_HBRIDGE
    {
      const hb::State& h = hb::st();
      const size_t n = strlen(text);
      snprintf(text + n, sizeof(text) - n, " hb drive=%d/%d steer=%d/%d web=%d cur=%dmA vbat=%dmV", (int)h.drive.dir, (int)h.drive.duty, (int)h.steer.dir,
               (int)h.steer.duty, h.webActive ? 1 : 0, h.currentMa, h.vbatMv);
    }
#endif
    Serial.printf("S %s\n", text);
    if (wsUp && up) {

      snprintf(statusBuf, sizeof(statusBuf), "{\"type\":\"status\",\"text\":\"%s\"}", text);
      statusPending = true;
    }
    udpDrops = 0;
    udpRetries = 0;
    framesSent = 0;
    bytesSent = 0;
    waitUsSum = 0;
    sendUsSum = 0;
    maxSendUs = 0;
  }
}
