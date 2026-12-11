// Status, log and drive-test page of the RC controller: http://<hostname>.local/car (same login as the web updater).
//
//   GET  /car          the page
//   GET  /car/state    JSON: counters, reset reason, Wi-Fi, the last log lines (?log=0 leaves the log out: small and fast)
//   POST /car/debug    ?on=1|0   debug mode on/off (turning it ON is refused while the car is armed)
//   POST /car/drive    ?su=<steering us>&tu=<throttle us>&a=<arm 0|1>&l=<lights 0|1>   one drive command (see below)
//
// Served in Wi-Fi mode only: while control frames arrive over USB the radio is off (see net::radioOff() in network.h).
// Status and log are read-only (the update upload itself stays disarmed-only, see webupdate.h).
//
// DRIVE TEST, the only way to drive from the network. Rules, all enforced in the firmware (main.cpp), not in the page:
//   * only while debug mode is on (off after every boot unless -DDEBUG_MODE_DEFAULT=1),
//   * refused while the phone link is active (any valid USB frame in the last second): the phone always wins,
//   * the two sliders give the exact pulse width (duty cycle at 50 Hz = us / 200 %), limited to PULSE_MIN_US..PULSE_MAX_US (board.h),
//   * every command goes through the same arming rules as a USB frame and the same failsafe, only with a longer window
//     (WEB_FAILSAFE_MS): the page has to keep sending (10 per second); when it stops, the car stops and disarms.
#pragma once

#include <Arduino.h>

#include "log.h"
#include "webupdate.h"

namespace carpage {

/** Filled by main.cpp, read by the page. */
struct Stats {
  bool armed = false;
  bool failsafe = true;
  int steer = 0;
  int throttle = 0;
  bool lights = false;
  uint32_t framesOk = 0;     // valid frames, USB and web together
  uint32_t usbFrames = 0;
  uint32_t webFrames = 0;
  uint32_t bytesRx = 0;      // bytes received on the serial port
  uint32_t dropped = 0;      // bytes the frame parser threw away (garbage, bad CRC)
  int32_t usbAgeMs = -1;     // ms since the last valid USB frame, -1 = never
  int32_t webAgeMs = -1;
  uint32_t bleFrames = 0;    // valid frames over Bluetooth LE (ESP32 family, blelink.h)
  int32_t bleAgeMs = -1;
  uint32_t refused = 0;      // frames of the phone link that was not in control (USB and BLE at the same time)
  uint32_t failsafes = 0;    // times the failsafe has fired
  uint32_t arms = 0;
  uint32_t loopMaxMs = 0;    // slowest pass through loop() in the last second
  const char* car = "";      // car type (car.h): "r30" or "hbridge"
  int currentMa = -1;        // H-bridge car: motor current over the shunt, -1 = no reading
  int vbatMv = -1;           // H-bridge car: battery voltage, -1 = no reading
};

inline Stats& stats() {
  static Stats s;
  return s;
}

/** Set by main.cpp: applies one command from the page. Returns false and an error text when it is refused. */
using DriveFn = bool (*)(int steerUs, int throttleUs, bool arm, bool lights, const char** error);
inline DriveFn& driveFn() {
  static DriveFn f = nullptr;
  return f;
}

static const char PAGE[] PROGMEM = R"HTML(<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>RC controller</title>
<style>
:root{--bg:#fff;--fg:#1b1f24;--mut:#667085;--line:#d0d5dd;--acc:#1769e0;--bad:#c4321c;--ok:#1a7f37;--warn:#b54708}
@media (prefers-color-scheme:dark){:root{--bg:#14171c;--fg:#e6e8eb;--mut:#98a2b3;--line:#344054;--acc:#5b9dff;--bad:#ff7b6b;--ok:#4cc27a;--warn:#f5a524}}
body{margin:0;background:var(--bg);color:var(--fg);font:16px/1.45 system-ui,sans-serif}
main{max-width:34rem;margin:0 auto;padding:1.2rem 16px 3rem}
h1{font-size:1.25rem;margin:0 0 .2rem} h2{font-size:1rem;margin:1.4rem 0 .4rem}
.sub{color:var(--mut);margin:0 0 1rem}
dl{display:grid;grid-template-columns:auto 1fr;gap:.2rem 1rem;margin:0 0 1rem;padding:.8rem 1rem;border:1px solid var(--line);border-radius:10px}
dt{color:var(--mut)} dd{margin:0;overflow-wrap:anywhere}
button{font:inherit;padding:.7rem 1rem;border:0;border-radius:8px;background:var(--acc);color:#fff;cursor:pointer;touch-action:none;user-select:none;-webkit-user-select:none}
button.alt{background:transparent;color:var(--fg);border:1px solid var(--line)}
button.on{background:var(--ok);color:#fff;border-color:var(--ok)}
button:disabled{opacity:.45;cursor:not-allowed}
.sl{margin:.9rem 0} .sl output{float:right;font-variant-numeric:tabular-nums;color:var(--mut)}
input[type=range]{width:100%;height:2.2rem;accent-color:var(--acc);touch-action:none}
.row{display:flex;gap:.6rem;align-items:center;flex-wrap:wrap;margin:.5rem 0}
#msg{min-height:1.4em} .bad{color:var(--bad)} .ok{color:var(--ok)} .warn{color:var(--warn)}
pre{margin:0;padding:.7rem;border:1px solid var(--line);border-radius:10px;font:12px/1.4 ui-monospace,Consolas,monospace;white-space:pre-wrap;word-break:break-all;max-height:20rem;overflow:auto}
small{color:var(--mut)}
</style></head><body><main>
<h1>RC controller</h1>
<p class="sub"><a href="/">Firmware update</a> &middot; <span id="conn">connecting ...</span></p>
<dl id="info"></dl>

<label class="row"><input type="checkbox" id="dbg"> <b>Debug mode</b> <small>more log output, enables the drive test below. Off after every restart.</small></label>
<div id="msg" role="status" aria-live="polite"></div>

<section id="drive" hidden>
<h2>Drive test</h2>
<p class="warn">Wheels off the ground. The sliders set the exact pulse width (50 Hz: duty cycle = width / 200). When this page stops sending (closed, tab hidden, connection lost) the car stops and disarms. Refused while the phone is connected.</p>
<p class="warn" id="hbnote" hidden>H-bridge car: the sliders act like the stick of the Cockpit (1500 us = 0 %, 1000 / 2000 us = -100 / +100 %). The percent value then becomes the PWM duty of the motor inputs (50 to 100 %), nothing is a pulse on a pin.</p>
<div class="row"><label><input type="checkbox" id="live"> Send commands</label>
<label><input type="checkbox" id="spring" checked> Sliders spring back to neutral on release</label></div>
<div class="sl"><b>Steering</b> <output id="sv"></output>
<input type="range" id="su" min="5" max="10" step="0.05" value="7.5" aria-label="Steering duty cycle in percent"></div>
<div class="sl"><b>Throttle</b> <output id="tv"></output>
<input type="range" id="tu" min="5" max="10" step="0.05" value="7.5" aria-label="Throttle duty cycle in percent"></div>
<div class="row"><button class="alt" id="centre">Both to neutral (7.50 %)</button><button class="alt" id="arm">Arm</button><button class="alt" id="lt">Lights</button><button class="alt" id="stop">Disarm (Space)</button></div>
<small>Range 5 % to 10 % (1000 to 2000 us). Neutral is 7.50 % (1500 us). To arm, the throttle must be within 0.12 % of neutral. Arrow keys nudge the slider that has focus; Space disarms.</small>
</section>

<h2>Log</h2>
<pre id="log">-</pre>
</main>
<script>
const $=id=>document.getElementById(id);
let st=null, steer=0, thr=0, arm=false, lt=false, busy=false;
const msg=(t,c)=>{const m=$('msg');m.textContent=t||'';m.className=c||''};
const ago=v=>v<0?'never':(v<1000?v+' ms':(v/1000).toFixed(1)+' s');
const upt=s=>(s/3600|0)+'h '+((s%3600)/60|0)+'m '+(s%60)+'s';
function render(){
  const a=st.armed?'ARMED':'disarmed';
  const rows=[
    ['Car','type '+st.car+', '+a+(st.failsafe?', failsafe (no frames)':'')+'   steer '+st.steer+' %, throttle '+st.thr+' %, lights '+(st.lt?'on':'off')],
    ...(st.car==='hbridge'?[['Motor current',st.cur<0?'no reading':st.cur+' mA'],['Battery',st.vbat<0?'no reading':(st.vbat/1000).toFixed(2)+' V']]:[]),
    ['Frames','ok '+st.frames+' (USB '+st.usb+', BLE '+st.ble+', web '+st.web+'), last USB '+ago(st.usbAge)+', last BLE '+ago(st.bleAge)+', last web '+ago(st.webAge)+(st.refused?', ignored '+st.refused:'')],
    ['Serial in',st.rx+' bytes, '+st.dropped+' dropped by the parser'],
    ['Failsafes',st.failsafes+' times, armed '+st.arms+' times'],
    ['Slowest loop',st.loopMax+' ms in the last second'],
    ['Wi-Fi',st.ip+'  ('+st.rssi+' dBm)'],
    ['Memory',(st.heap/1024|0)+' KB free'],
    ['Up',upt(st.up)],
    ['Last restart',st.reset],
    ['Build',st.build]];
  $('info').innerHTML=rows.map(()=>'<dt></dt><dd></dd>').join('');
  const dt=$('info').querySelectorAll('dt'),dd=$('info').querySelectorAll('dd');
  rows.forEach((r,i)=>{dt[i].textContent=r[0];dd[i].textContent=r[1]});
  $('dbg').checked=st.debug;
  $('drive').hidden=!st.debug;
  $('hbnote').hidden=st.car!=='hbridge';
  $('arm').classList.toggle('on',st.armed); $('arm').textContent=st.armed?'Armed (tap to disarm)':'Arm';
  $('lt').classList.toggle('on',lt);
  const lg=$('log'); const stick=lg.scrollTop+lg.clientHeight>=lg.scrollHeight-8;
  if(st.log){lg.textContent=st.log.length?st.log.join('\n'):'-'; if(stick)lg.scrollTop=lg.scrollHeight}
}
// While commands are being sent the log is only fetched every 5th poll: the log makes the answer large, and the board has to
// send it while the next drive command waits.
let tick=0;
async function poll(){
  const withLog=!$('live').checked||(tick++%5===0);
  try{const r=await fetch('/car/state'+(withLog?'':'?log=0'),{cache:'no-store'}); const j=await r.json(); if(!j.log&&st)j.log=null; st=j; $('conn').textContent='connected'; render()}
  catch(e){$('conn').textContent='no connection'}
}
$('dbg').addEventListener('change',async()=>{
  const want=$('dbg').checked;
  try{const r=await fetch('/car/debug?on='+(want?1:0),{method:'POST'}); if(!r.ok){msg(await r.text(),'bad')}else{msg(want?'Debug mode on.':'Debug mode off.','ok')}}catch(e){msg('Request failed: '+e.message,'bad')}
  if(!want)$('live').checked=false;
  poll();
});
// ---- drive test ----
// Sliders in duty cycle % (50 Hz: width in us = duty % x 200).
const NEUTRAL=7.5;
const us=v=>Math.round(+v*200);   // 5 % = 1000 us ... 10 % = 2000 us
function showSliders(){
  $('sv').textContent=(+$('su').value).toFixed(2)+' %  =  '+us($('su').value)+' us';
  $('tv').textContent=(+$('tu').value).toFixed(2)+' %  =  '+us($('tu').value)+' us';
}
function release(){ $('su').value=NEUTRAL; $('tu').value=NEUTRAL; showSliders() }
['su','tu'].forEach(id=>{
  const el=$(id);
  el.addEventListener('input',showSliders);
  const up=()=>{ if($('spring').checked){el.value=NEUTRAL; showSliders()} };
  ['pointerup','pointercancel','keyup','touchend'].forEach(n=>el.addEventListener(n,up));
  el.addEventListener('dblclick',()=>{el.value=NEUTRAL; showSliders()});
});
$('centre').addEventListener('click',release);
$('arm').addEventListener('click',()=>{arm=!(arm||st.armed)});
$('lt').addEventListener('click',()=>{lt=!lt; $('lt').classList.toggle('on',lt)});
$('stop').addEventListener('click',()=>{arm=false;release()});
addEventListener('keydown',e=>{ if(e.key===' '&&e.target.tagName!=='BUTTON'){arm=false;release();e.preventDefault()} });
document.addEventListener('visibilitychange',()=>{ if(document.hidden){$('live').checked=false;release()} });
$('live').addEventListener('change',()=>{ if(!$('live').checked){arm=false;release()} });
showSliders();
async function send(){
  if(busy||!$('live').checked||!st||!st.debug)return;
  busy=true;
  try{
    const r=await fetch('/car/drive?su='+us($('su').value)+'&tu='+us($('tu').value)+'&a='+(arm?1:0)+'&l='+(lt?1:0),{method:'POST',cache:'no-store'});
    if(!r.ok){const m=await r.text(); msg(m,'bad'); $('live').checked=false; arm=false; release()} else if($('msg').className==='bad'){msg('')}
  }catch(e){msg('Sending failed: '+e.message,'bad'); $('live').checked=false; arm=false; release()}
  busy=false;
}
setInterval(send,100);
setInterval(poll,1000);
poll();
</script></body></html>)HTML";

inline void appendEscaped(String& out, const char* s) {
  for (; *s; s++) {
    const char c = *s;
    if (c == '"' || c == '\\') { out += '\\'; out += c; }
    else if ((uint8_t)c < 0x20) out += ' ';
    else out += c;
  }
}

inline void sendState() {
  if (!webupdate::authorised()) return webupdate::srv().requestAuthentication();
  const Stats& s = stats();
  String j;
  j.reserve(2600);
  j += F("{\"debug\":");
  j += dlog::debug() ? "true" : "false";
  j += F(",\"armed\":");
  j += s.armed ? "true" : "false";
  j += F(",\"failsafe\":");
  j += s.failsafe ? "true" : "false";
  j += F(",\"steer\":"); j += String(s.steer);
  j += F(",\"thr\":"); j += String(s.throttle);
  j += F(",\"lt\":"); j += s.lights ? "true" : "false";
  j += F(",\"car\":\""); appendEscaped(j, s.car); j += '"';
  j += F(",\"cur\":"); j += String(s.currentMa);
  j += F(",\"vbat\":"); j += String(s.vbatMv);
  j += F(",\"frames\":"); j += String((unsigned long)s.framesOk);
  j += F(",\"usb\":"); j += String((unsigned long)s.usbFrames);
  j += F(",\"web\":"); j += String((unsigned long)s.webFrames);
  j += F(",\"rx\":"); j += String((unsigned long)s.bytesRx);
  j += F(",\"dropped\":"); j += String((unsigned long)s.dropped);
  j += F(",\"usbAge\":"); j += String((long)s.usbAgeMs);
  j += F(",\"webAge\":"); j += String((long)s.webAgeMs);
  j += F(",\"ble\":"); j += String((unsigned long)s.bleFrames);
  j += F(",\"bleAge\":"); j += String((long)s.bleAgeMs);
  j += F(",\"refused\":"); j += String((unsigned long)s.refused);
  j += F(",\"failsafes\":"); j += String((unsigned long)s.failsafes);
  j += F(",\"arms\":"); j += String((unsigned long)s.arms);
  j += F(",\"loopMax\":"); j += String((unsigned long)s.loopMaxMs);
  j += F(",\"ip\":\""); j += WiFi.localIP().toString();
  j += F("\",\"rssi\":"); j += String((int)WiFi.RSSI());
  j += F(",\"heap\":"); j += String((unsigned long)ESP.getFreeHeap());
  j += F(",\"up\":"); j += String((unsigned long)(millis() / 1000));
  j += F(",\"reset\":\""); appendEscaped(j, dlog::resetReason());
  j += F("\",\"build\":\"" __DATE__ " " __TIME__ "\"");
  const bool withLog = webupdate::srv().arg("log") != "0";   // the page skips the log while it sends drive commands
  if (!withLog) j += F("}");
  else j += F(",\"log\":[");
  const dlog::Ring& r = dlog::ring();
  const uint32_t n = !withLog ? 0 : (r.count < (uint32_t)dlog::LINES ? r.count : (uint32_t)dlog::LINES);
  for (uint32_t k = 0; k < n; k++) {
    const uint32_t idx = (r.count - n + k) % dlog::LINES;
    char stamp[16];
    snprintf(stamp, sizeof(stamp), "%lu.%03lu ", (unsigned long)(r.atMs[idx] / 1000), (unsigned long)(r.atMs[idx] % 1000));
    if (k) j += ',';
    j += '"';
    appendEscaped(j, stamp);
    appendEscaped(j, r.text[idx]);
    j += '"';
  }
  if (withLog) j += F("]}");
  webupdate::srv().sendHeader("Cache-Control", "no-store");
  webupdate::srv().send(200, "application/json", j);
}

inline void onDebug() {
  WebServerT& s = webupdate::srv();
  if (!webupdate::authorised()) return s.requestAuthentication();
  const bool on = s.arg("on") == "1";
  if (on && stats().armed) return s.send(409, "text/plain", "The car is armed: disarm it before turning debug mode on.");
  if (on != dlog::debug()) {
    dlog::debug() = on;
    dlog::info("debug mode %s", on ? "ON" : "off");
  }
  s.send(200, "text/plain", on ? "debug on" : "debug off");
}

inline void onDrive() {
  WebServerT& s = webupdate::srv();
  if (!webupdate::authorised()) return s.requestAuthentication();
  const char* err = nullptr;
  if (!driveFn()) return s.send(503, "text/plain", "drive test is not available");
  const int steerUs = s.hasArg("su") ? s.arg("su").toInt() : 1500;
  const int thrUs = s.hasArg("tu") ? s.arg("tu").toInt() : 1500;
  const bool arm = s.arg("a") == "1";
  const bool lt = s.arg("l") == "1";
  if (!driveFn()(steerUs, thrUs, arm, lt, &err)) return s.send(403, "text/plain", err ? err : "refused");
  s.send(200, "text/plain", "ok");
}

/** Passed to webupdate::begin() as Hooks::extraRoutes. */
inline void registerRoutes() {
  WebServerT& s = webupdate::srv();
  s.on("/car", HTTP_GET, []() {
    if (!webupdate::authorised()) return webupdate::srv().requestAuthentication();
    webupdate::srv().send_P(200, "text/html", PAGE);
  });
  s.on("/car/state", HTTP_GET, sendState);
  s.on("/car/debug", HTTP_POST, onDebug);
  s.on("/car/drive", HTTP_POST, onDrive);
}

}  // namespace carpage
