// DC motor driver output (OUTPUT_HBRIDGE=1): the car's own driver chips (MX1919 drive, MX08L steering) are driven through their logic inputs.
//
//   one motor = two inputs INA / INB:  INA PWM + INB low = one way ("forward" / "right"),  INB PWM + INA low = the other,  both low = coast
//   lights    = two low-side LEDs: on = pin driven low, off = open input (the LED anodes are on the car's 3 V converter; GPIO4 of the AI-Thinker also
//               drives the flash LED, so "off" must never drive the pin high)
//   optional  = shunt voltage (motor current) and battery voltage on ADC1 pins (PIN_SHUNT / PIN_VBAT, -1 = not connected)
//
// Web test page (same login as the update page, http://<hostname>.local/drive): sliders for the duty cycle 0..100 % of both motors, direction, the LEDs.
//   GET  /drive        the page            GET  /drive/state  JSON for the page
//   POST /drive/set    ?dm=<-1|0|1>&dd=<0..100>&sm=<-1|0|1>&sd=<0..100>&la=<0|1>&lb=<0|1>   one command
// Rules, enforced here (not in the page): refused while the Cockpit is driving (control frames in the last second); the page has to keep sending
// (10 per second): after WEB_FAILSAFE_MS without a command everything goes off (coast, LEDs off).
#pragma once

#include <Arduino.h>
#include <WiFi.h>

#include "camera_pins.h"
#include "config.h"
#include "webupdate.h"

#if OUTPUT_HBRIDGE
// The board's own LED is part of the controllable LED: it follows "LED A or LED B" (the lights switch of the Cockpit and the two buttons of the /drive page).
//   PIN_LED_RGB     addressable RGB LED (WS2812: GPIO48 on the Freenove ESP32-S3-WROOM CAM), shown white while on
//   PIN_LED_ONBOARD plain LED (the red LED of the AI-Thinker, GPIO33, lit by driving the pin LOW: LED_ONBOARD_LOW 1)
// -1 = the board has none (or the preset does not use it).
#ifndef PIN_LED_RGB
#define PIN_LED_RGB -1
#endif
#ifndef PIN_LED_ONBOARD
#define PIN_LED_ONBOARD -1
#endif
#ifndef LED_ONBOARD_LOW
#define LED_ONBOARD_LOW 0
#endif
constexpr uint8_t RGB_LEVEL = 40;   // 0..255: a WS2812 is very bright at full power

namespace hb {

// LEDC channels: 0 / 1 belong to the camera clock, one timer per channel pair: 2+3 and 4+5 use the same frequency and resolution.
constexpr int CH_DRIVE_A = 2, CH_DRIVE_B = 3, CH_STEER_A = 4, CH_STEER_B = 5;
constexpr uint32_t DUTY_MAX = (1u << HB_PWM_BITS) - 1;

struct Motor {
  int8_t dir = 0;      // +1 INA, -1 INB, 0 coast
  uint8_t duty = 0;    // percent 0..100
};

struct State {
  Motor drive, steer;
  bool ledA = false, ledB = false;
  bool webActive = false;      // the web page is driving (commands in the last WEB_FAILSAFE_MS)
  uint32_t lastWebMs = 0;
  uint32_t webCommands = 0;
  int shuntMv = -1;            // averaged, above the zero-current baseline (-1 = no reading)
  int currentMa = -1;
  int vbatMv = -1;
  int shuntBaseMv = 0;
  bool baselineDone = false;
};
inline State& st() {
  static State s;
  return s;
}

static void pwmAttach(int pin, int ch) {
#if ESP_ARDUINO_VERSION_MAJOR >= 3
  ledcAttach(pin, HB_PWM_HZ, HB_PWM_BITS);
#else
  ledcSetup(ch, HB_PWM_HZ, HB_PWM_BITS);
  ledcAttachPin(pin, ch);
#endif
}
static void pwmWrite(int pin, int ch, uint32_t duty) {
#if ESP_ARDUINO_VERSION_MAJOR >= 3
  ledcWrite(pin, duty);
#else
  ledcWrite(ch, duty);
#endif
}

static uint32_t dutyRaw(uint8_t percent) { return (uint32_t)percent * DUTY_MAX / 100; }

static void writeMotor(int pinA, int chA, int pinB, int chB, const Motor& m) {
  const uint32_t d = dutyRaw(m.duty > 100 ? 100 : m.duty);
  pwmWrite(pinA, chA, m.dir > 0 ? d : 0);
  pwmWrite(pinB, chB, m.dir < 0 ? d : 0);
}

static void apply() {
  writeMotor(PIN_DRIVE_INA, CH_DRIVE_A, PIN_DRIVE_INB, CH_DRIVE_B, st().drive);
  writeMotor(PIN_STEER_INA, CH_STEER_A, PIN_STEER_INB, CH_STEER_B, st().steer);
}

static void ledPin(int pin, bool on) {
  if (pin < 0) return;
  if (on) {
    pinMode(pin, OUTPUT);
    digitalWrite(pin, LOW);   // low side: the pin sinks the current
  } else {
    pinMode(pin, INPUT);      // open: never drive high (the AI-Thinker flash LED shares GPIO4)
  }
}
static void onboardLed(bool on) {
#if PIN_LED_RGB >= 0
#if ESP_ARDUINO_VERSION_MAJOR >= 3
  rgbLedWrite(PIN_LED_RGB, on ? RGB_LEVEL : 0, on ? RGB_LEVEL : 0, on ? RGB_LEVEL : 0);
#else
  neopixelWrite(PIN_LED_RGB, on ? RGB_LEVEL : 0, on ? RGB_LEVEL : 0, on ? RGB_LEVEL : 0);
#endif
#endif
#if PIN_LED_ONBOARD >= 0
  pinMode(PIN_LED_ONBOARD, OUTPUT);
  digitalWrite(PIN_LED_ONBOARD, (on != (LED_ONBOARD_LOW != 0)) ? HIGH : LOW);
#endif
}
static void applyLeds() {
  ledPin(PIN_LED_A, st().ledA);
  ledPin(PIN_LED_B, st().ledB);
  onboardLed(st().ledA || st().ledB);
}

/** Pins to their safe state first: PWM attached at duty 0 (both inputs low = coast), LEDs off (open). */
inline void begin() {
  pwmAttach(PIN_DRIVE_INA, CH_DRIVE_A);
  pwmAttach(PIN_DRIVE_INB, CH_DRIVE_B);
  pwmAttach(PIN_STEER_INA, CH_STEER_A);
  pwmAttach(PIN_STEER_INB, CH_STEER_B);
  st() = State();
  apply();
  applyLeds();
#if PIN_SHUNT >= 0
  analogSetPinAttenuation(PIN_SHUNT, ADC_11db);
#endif
#if PIN_VBAT >= 0
  analogSetPinAttenuation(PIN_VBAT, ADC_11db);
#endif
}

/** Everything off: both motors coast, LEDs off. */
inline void allOff() {
  st().drive = Motor();
  st().steer = Motor();
  st().ledA = st().ledB = false;
  apply();
  applyLeds();
}

/** Cockpit command: -100..+100 percent to direction and duty (dead zone, minimum and maximum duty from config.h). */
static Motor fromPercent(int p, int dead, int minDuty, int maxDuty, bool invert) {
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
 * Steering is not proportional on the way down: a slowly falling duty leaves the motor stuck short of the centre. So the command rises proportionally,
 * but a fall of more than STEER_HYSTERESIS percent below the held peak (or back into the dead zone) releases to zero at once, and the output stays
 * at zero until the command has returned to the dead zone or changed side. Smaller falls keep the held value.
 */
static int steerFilter(int p) {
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

inline void setFromCockpit(int steerPercent, int throttlePercent) {
  st().drive = fromPercent(throttlePercent, DRIVE_DEADZONE, DRIVE_MIN_DUTY, DRIVE_MAX_DUTY, DRIVE_INVERT);
  st().steer = fromPercent(steerFilter(steerPercent), STEER_DEADZONE, STEER_MIN_DUTY, STEER_MAX_DUTY, STEER_INVERT);
  apply();
}
inline void setLights(bool on) {
  st().ledA = st().ledB = on;
  applyLeds();
}

inline bool webActive() { return st().webActive; }

/** Web page command. `cockpitBusy` = control frames arrived in the last second. Returns false and an error text when refused. */
inline bool webSet(int dm, int dd, int sm, int sd, bool la, bool lb, bool cockpitBusy, const char** error) {
  if (cockpitBusy) {
    *error = "The Cockpit is driving the car (control frames are arriving): the test page is refused.";
    return false;
  }
  auto clampDrive = [](int v) { return (uint8_t)(v < 0 ? 0 : (v > DRIVE_MAX_DUTY ? DRIVE_MAX_DUTY : v)); };   // soft limit
  auto clampSteer = [](int v) { return (uint8_t)(v < 0 ? 0 : (v > STEER_MAX_DUTY ? STEER_MAX_DUTY : v)); };
  st().drive.dir = (int8_t)(dm > 0 ? 1 : (dm < 0 ? -1 : 0));
  st().drive.duty = st().drive.dir ? clampDrive(dd) : 0;
  st().steer.dir = (int8_t)(sm > 0 ? 1 : (sm < 0 ? -1 : 0));
  st().steer.duty = st().steer.dir ? clampSteer(sd) : 0;
  st().ledA = la;
  st().ledB = lb;
  if (!st().webActive) Serial.println("# web drive: commands started");
  st().webActive = true;
  st().lastWebMs = millis();
  st().webCommands++;
  apply();
  applyLeds();
  return true;
}

/** Call from loop(): web failsafe, and the analog readings (shunt, battery) every 200 ms. */
inline void tick(uint32_t now) {
  if (st().webActive && (uint32_t)(now - st().lastWebMs) > WEB_FAILSAFE_MS) {
    st().webActive = false;
    Serial.println("# web drive: no command, outputs off");
    allOff();
  }
#if PIN_SHUNT >= 0 || PIN_VBAT >= 0
  static uint32_t lastSample = 0;
  if ((uint32_t)(now - lastSample) < 200) return;
  lastSample = now;
#if PIN_SHUNT >= 0
  uint32_t sum = 0;
  for (int i = 0; i < 16; i++) sum += analogReadMilliVolts(PIN_SHUNT);
  const int mv = (int)(sum / 16);
  // Zero-current baseline: taken once, 3 s after boot, while everything is off (the ADC is poor near zero).
  if (!st().baselineDone && now > 3000 && !st().drive.dir && !st().steer.dir) {
    st().shuntBaseMv = mv;
    st().baselineDone = true;
  }
  st().shuntMv = mv - st().shuntBaseMv < 0 ? 0 : mv - st().shuntBaseMv;
  st().currentMa = (int)(st().shuntMv / SHUNT_OHM);   // mV / ohm = mA
#endif
#if PIN_VBAT >= 0
  uint32_t vs = 0;
  for (int i = 0; i < 16; i++) vs += analogReadMilliVolts(PIN_VBAT);
  st().vbatMv = (int)((vs / 16) / VBAT_RATIO);
#endif
#endif
}

static const char PAGE[] PROGMEM = R"HTML(<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>ESPPilot motors</title>
<style>
:root{--bg:#fff;--fg:#1b1f24;--mut:#667085;--line:#d0d5dd;--acc:#1769e0;--bad:#c4321c;--ok:#1a7f37;--warn:#b54708}
@media (prefers-color-scheme:dark){:root{--bg:#14171c;--fg:#e6e8eb;--mut:#98a2b3;--line:#344054;--acc:#5b9dff;--bad:#ff7b6b;--ok:#4cc27a;--warn:#f5a524}}
body{margin:0;background:var(--bg);color:var(--fg);font:16px/1.45 system-ui,sans-serif}
main{max-width:34rem;margin:0 auto;padding:1.2rem 16px 3rem}
h1{font-size:1.25rem;margin:0 0 .2rem} h2{font-size:1rem;margin:1.2rem 0 .3rem}
.sub{color:var(--mut);margin:0 0 1rem} .warn{color:var(--warn)} .bad{color:var(--bad)} .ok{color:var(--ok)}
dl{display:grid;grid-template-columns:auto 1fr;gap:.2rem 1rem;margin:0 0 1rem;padding:.8rem 1rem;border:1px solid var(--line);border-radius:10px}
dt{color:var(--mut)} dd{margin:0}
button{font:inherit;padding:.6rem 1rem;border:1px solid var(--line);border-radius:8px;background:transparent;color:var(--fg);cursor:pointer}
button.on{background:var(--acc);color:#fff;border-color:var(--acc)}
.seg{display:flex;gap:.4rem;margin:.3rem 0}.seg button{flex:1}
.row{display:flex;gap:.8rem;align-items:center;flex-wrap:wrap;margin:.5rem 0}
.sl{margin:.7rem 0} .sl output{float:right;font-variant-numeric:tabular-nums;color:var(--mut)}
input[type=range]{width:100%;height:2.2rem;accent-color:var(--acc);touch-action:none}
#msg{min-height:1.4em}
</style></head><body><main>
<h1>ESPPilot motors</h1>
<p class="sub"><a href="/">Firmware update</a> &middot; <a href="/cam">Camera</a> &middot; <span id="conn">connecting ...</span></p>
<dl id="info"></dl>
<p class="warn">Wheels off the ground. The sliders set the PWM duty cycle (0 to 80 %, the soft limit; the motors need about 50 % to move) of each motor. When this page stops sending (closed, tab hidden, connection lost) everything goes off. Refused while the Cockpit is driving.</p>
<div class="row"><label><input type="checkbox" id="live"> <b>Send commands</b></label>
<label><input type="checkbox" id="spring" checked> Sliders spring back to 0 on release</label></div>
<div id="msg" role="status" aria-live="polite"></div>

<h2>Drive motor (MX1919)</h2>
<div class="seg" id="dsel"><button data-d="-1">&#9660; Reverse</button><button data-d="0" class="on">Off</button><button data-d="1">&#9650; Forward</button></div>
<div class="sl"><output id="dv"></output><input type="range" id="dd" min="0" max="80" step="1" value="0" aria-label="Drive duty cycle percent"></div>

<h2>Steering motor (MX08L)</h2>
<div class="seg" id="ssel"><button data-d="-1">&#9664; Left</button><button data-d="0" class="on">Off</button><button data-d="1">Right &#9654;</button></div>
<div class="sl"><output id="sv"></output><input type="range" id="sd" min="0" max="80" step="1" value="0" aria-label="Steering duty cycle percent"></div>

<h2>LEDs</h2>
<div class="row"><button id="la">LED A</button><button id="lb">LED B</button><button id="stop">All off (Space)</button></div>
<small>Forward = input A (PWM), input B low. Off = both inputs low: the motor coasts (the steering spring centres it).</small>
</main>
<script>
const $=id=>document.getElementById(id);
let st=null,dm=0,sm=0,la=false,lb=false,busy=false;
const msg=(t,c)=>{const m=$('msg');m.textContent=t||'';m.className=c||''};
const sel=(id,v)=>{[...$(id).children].forEach(b=>b.classList.toggle('on',+b.dataset.d===v))};
function showSliders(){ $('dv').textContent=$('dd').value+' %'; $('sv').textContent=$('sd').value+' %' }
$('dsel').addEventListener('click',e=>{const b=e.target.closest('button');if(!b)return;dm=+b.dataset.d;sel('dsel',dm)});
$('ssel').addEventListener('click',e=>{const b=e.target.closest('button');if(!b)return;sm=+b.dataset.d;sel('ssel',sm)});
$('la').addEventListener('click',()=>{la=!la;$('la').classList.toggle('on',la)});
$('lb').addEventListener('click',()=>{lb=!lb;$('lb').classList.toggle('on',lb)});
function allOff(){dm=sm=0;sel('dsel',0);sel('ssel',0);$('dd').value=0;$('sd').value=0;la=lb=false;$('la').classList.remove('on');$('lb').classList.remove('on');showSliders()}
$('stop').addEventListener('click',allOff);
addEventListener('keydown',e=>{if(e.key===' '&&e.target.tagName!=='BUTTON'){allOff();e.preventDefault()}});
document.addEventListener('visibilitychange',()=>{if(document.hidden){$('live').checked=false;allOff()}});
$('live').addEventListener('change',()=>{if(!$('live').checked)allOff()});
[['dd','dsel'],['sd','ssel']].forEach(([id,s])=>{
  const el=$(id);
  el.addEventListener('input',()=>{showSliders(); if(+el.value>0&&(id==='dd'?dm:sm)===0){ if(id==='dd'){dm=1}else{sm=1} sel(s,1)} });
  const up=()=>{if($('spring').checked){el.value=0;showSliders()}};
  ['pointerup','pointercancel','keyup','touchend'].forEach(n=>el.addEventListener(n,up));
});
showSliders();
function render(){
  const rows=[['Cockpit',st.cockpit?'driving (control frames arriving)':'idle'],
    ['Web page',st.web?'driving, '+st.webAge+' ms since the last command':'idle'],
    ['Drive',(st.drive.dir>0?'forward':st.drive.dir<0?'reverse':'off')+', '+st.drive.duty+' %'],
    ['Steering',(st.steer.dir>0?'right':st.steer.dir<0?'left':'off')+', '+st.steer.duty+' %'],
    ['LEDs','A '+(st.ledA?'on':'off')+', B '+(st.ledB?'on':'off')],
    ['Motor current',st.currentMa<0?'no reading on this board':st.currentMa+' mA ('+st.shuntMv+' mV over the baseline)'],
    ['Battery',st.vbatMv<0?'no reading on this board':(st.vbatMv/1000).toFixed(2)+' V'],
    ['Wi-Fi',st.rssi+' dBm'],['Up',(st.up/60|0)+' min '+(st.up%60)+' s'],['Build',st.build]];
  $('info').innerHTML=rows.map(()=>'<dt></dt><dd></dd>').join('');
  const dt=$('info').querySelectorAll('dt'),dd=$('info').querySelectorAll('dd');
  rows.forEach((r,i)=>{dt[i].textContent=r[0];dd[i].textContent=r[1]});
}
async function poll(){
  try{const r=await fetch('/drive/state',{cache:'no-store'});st=await r.json();$('conn').textContent='connected';render()}
  catch(e){$('conn').textContent='no connection'}
}
async function send(){
  if(busy||!$('live').checked)return;
  busy=true;
  try{
    const r=await fetch('/drive/set?dm='+dm+'&dd='+$('dd').value+'&sm='+sm+'&sd='+$('sd').value+'&la='+(la?1:0)+'&lb='+(lb?1:0),{method:'POST',cache:'no-store'});
    if(!r.ok){msg(await r.text(),'bad');$('live').checked=false;allOff()}else if($('msg').className==='bad'){msg('')}
  }catch(e){msg('Sending failed: '+e.message,'bad');$('live').checked=false;allOff()}
  busy=false;
}
setInterval(send,100);
setInterval(poll,1000);
poll();
</script></body></html>)HTML";

inline String stateJson(bool cockpitBusy) {
  const State& s = st();
  String j;
  j.reserve(420);
  j += F("{\"cockpit\":"); j += cockpitBusy ? "true" : "false";
  j += F(",\"web\":"); j += s.webActive ? "true" : "false";
  j += F(",\"webAge\":"); j += String((long)(s.webActive ? (long)(millis() - s.lastWebMs) : -1));
  j += F(",\"drive\":{\"dir\":"); j += String((int)s.drive.dir); j += F(",\"duty\":"); j += String((int)s.drive.duty);
  j += F("},\"steer\":{\"dir\":"); j += String((int)s.steer.dir); j += F(",\"duty\":"); j += String((int)s.steer.duty);
  j += F("},\"ledA\":"); j += s.ledA ? "true" : "false";
  j += F(",\"ledB\":"); j += s.ledB ? "true" : "false";
  j += F(",\"shuntMv\":"); j += String(s.shuntMv);
  j += F(",\"currentMa\":"); j += String(s.currentMa);
  j += F(",\"vbatMv\":"); j += String(s.vbatMv);
  j += F(",\"rssi\":"); j += String((int)WiFi.RSSI());
  j += F(",\"up\":"); j += String((unsigned long)(millis() / 1000));
  j += F(",\"build\":\"" __DATE__ " " __TIME__ "\"}");
  return j;
}

/** Registered next to the camera page (webupdate::Hooks has one extraRoutes). `busy` tells whether the Cockpit is driving. */
using BusyFn = bool (*)();
inline BusyFn& busyFn() {
  static BusyFn f = nullptr;
  return f;
}
inline bool cockpitBusy() { return busyFn() ? busyFn()() : false; }

inline void registerRoutes() {
  auto& srv = webupdate::srv();
  srv.on("/drive", HTTP_GET, []() {
    if (!webupdate::authorised()) return webupdate::srv().requestAuthentication();
    webupdate::srv().send_P(200, "text/html", PAGE);
  });
  srv.on("/drive/state", HTTP_GET, []() {
    if (!webupdate::authorised()) return webupdate::srv().requestAuthentication();
    webupdate::srv().sendHeader("Cache-Control", "no-store");
    webupdate::srv().send(200, "application/json", stateJson(cockpitBusy()));
  });
  srv.on("/drive/set", HTTP_POST, []() {
    auto& s = webupdate::srv();
    if (!webupdate::authorised()) return s.requestAuthentication();
    const char* err = nullptr;
    if (!webSet(s.arg("dm").toInt(), s.arg("dd").toInt(), s.arg("sm").toInt(), s.arg("sd").toInt(), s.arg("la") == "1", s.arg("lb") == "1", cockpitBusy(), &err))
      return s.send(403, "text/plain", err ? err : "refused");
    s.send(200, "text/plain", "ok");
  });
}

}  // namespace hb
#endif
