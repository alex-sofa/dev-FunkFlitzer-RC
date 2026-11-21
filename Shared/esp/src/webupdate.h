// Web updater: a small page on the board (http://<hostname>.local/ or http://<ip>/) to flash a new firmware from the browser.
//
//   * login: user "admin", password = OTA_PASSWORD (HTTP basic auth; plain HTTP, so only for a network you trust)
//   * upload the APPLICATION image (.pio/build/<env>/firmware.bin, or the *-app.bin from the firmware folder), not the merged image
//   * checks before anything is written: image magic byte, chip type (ESP32 vs ESP32-S3), car not armed
//   * the outputs go to neutral when the upload starts; the board restarts when it is done
//
// This file is identical in AndroidPilot_Bridge/src and ESPPilot/src (ESP8266 and ESP32): keep both copies in sync.
#pragma once

#include <Arduino.h>
#if defined(ESP8266)
#include <ESP8266WebServer.h>
#include <ESP8266WiFi.h>
#include <Updater.h>
using WebServerT = ESP8266WebServer;
#define WU_UPDATE_ERROR() Update.getErrorString()
#else
#include <Update.h>
#include <WebServer.h>
#include <WiFi.h>
using WebServerT = WebServer;
#define WU_UPDATE_ERROR() String(Update.errorString())
#endif

namespace webupdate {

struct Hooks {
  const char* board;          // shown on the page, e.g. "ESPPilot"
  bool (*mayUpdate)();        // false while the car is armed
  void (*onStart)();          // an upload begins: outputs to neutral
  void (*extraRoutes)();      // optional: registers more pages on the same server (same login) before it starts
  const char* linkHref;       // optional: a link on the page to such an extra page, e.g. "/cam"
  const char* linkText;       // ... and its text
};

static const char PAGE[] PROGMEM = R"HTML(<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Firmware update</title>
<style>
:root{--bg:#fff;--fg:#1b1f24;--mut:#667085;--line:#d0d5dd;--acc:#1769e0;--bad:#c4321c;--ok:#1a7f37}
@media (prefers-color-scheme:dark){:root{--bg:#14171c;--fg:#e6e8eb;--mut:#98a2b3;--line:#344054;--acc:#5b9dff;--bad:#ff7b6b;--ok:#4cc27a}}
body{margin:0;background:var(--bg);color:var(--fg);font:16px/1.45 system-ui,sans-serif}
main{max-width:30rem;margin:0 auto;padding:1.2rem 16px 3rem}
h1{font-size:1.25rem;margin:0 0 .2rem}
.sub{color:var(--mut);margin:0 0 1rem}
dl{display:grid;grid-template-columns:auto 1fr;gap:.2rem 1rem;margin:0 0 1.2rem;padding:.8rem 1rem;border:1px solid var(--line);border-radius:10px}
dt{color:var(--mut)} dd{margin:0;word-break:break-all}
input[type=file]{display:block;width:100%;margin:.4rem 0 .8rem;box-sizing:border-box}
button{font:inherit;padding:.6rem 1.2rem;border:0;border-radius:8px;background:var(--acc);color:#fff;cursor:pointer}
button:disabled{opacity:.45;cursor:not-allowed}
progress{width:100%;height:1rem;margin:.8rem 0 0;display:none}
#msg{margin:.8rem 0 0;min-height:1.4em} .bad{color:var(--bad)} .ok{color:var(--ok)}
small{color:var(--mut);display:block;margin-top:1.4rem}
</style></head><body><main>
<h1 id="title">Firmware update</h1>
<p class="sub">Upload the application image (<code>firmware.bin</code>), not the merged one.</p>
<dl id="info"></dl>
<p id="more"></p>
<input id="file" type="file" accept=".bin">
<button id="go" disabled>Update firmware</button>
<progress id="bar" max="100" value="0"></progress>
<div id="msg" role="status" aria-live="polite"></div>
<small>The car must be disarmed. It stops when the upload starts and the board restarts when it is done. Wrong file or chip type: the page refuses it before anything is written.</small>
</main>
<script>
const $=id=>document.getElementById(id);
let st=null;
const msg=(t,c)=>{const m=$('msg');m.textContent=t;m.className=c||''};
const CHIPS={0:'esp32',9:'esp32s3'};
async function load(){
  try{
    const r=await fetch('/status',{cache:'no-store'}); st=await r.json();
    $('title').textContent=st.board+' firmware update';
    document.title=st.board+' update';
    const rows=[['Board',st.board+' ('+st.chip+')'],['Built',st.build],['Address',st.ip+'  ('+st.rssi+' dBm)'],['Free for an update',(st.free/1024|0)+' KB'],['Car',st.armed?'ARMED: disarm first':'disarmed']];
    $('info').innerHTML=rows.map(r=>'<dt>'+r[0]+'</dt><dd></dd>').join('');
    [...$('info').querySelectorAll('dd')].forEach((d,i)=>d.textContent=rows[i][1]);
    if(st.link){const a=document.createElement('a');a.href=st.link;a.textContent=st.linkText||st.link;$('more').replaceChildren(a)}
    check();
  }catch(e){msg('Cannot read the board status: '+e.message,'bad')}
}
async function check(){
  $('go').disabled=true;
  const f=$('file').files[0];
  if(!f||!st){return}
  if(st.armed){msg('The car is armed: disarm it first.','bad');return}
  const h=new Uint8Array(await f.slice(0,16).arrayBuffer());
  if(h.length<16||h[0]!==0xE9){msg('This is not an application image. Use firmware.bin (or the *-app.bin), not the merged image.','bad');return}
  if(st.chip!=='esp8266'){
    const id=h[12]|(h[13]<<8);
    if(CHIPS[id]!==st.chip){msg('This image is for '+(CHIPS[id]||('chip id '+id))+', the board is '+st.chip+'.','bad');return}
  }
  if(f.size>st.free){msg('The image ('+(f.size/1024|0)+' KB) does not fit ('+(st.free/1024|0)+' KB free).','bad');return}
  msg(f.name+', '+(f.size/1024|0)+' KB: ready.','ok'); $('go').disabled=false;
}
$('file').addEventListener('change',check);
$('go').addEventListener('click',()=>{
  const f=$('file').files[0]; if(!f)return;
  $('go').disabled=true; $('file').disabled=true;
  const fd=new FormData(); fd.append('update',f,f.name);
  const x=new XMLHttpRequest(); x.open('POST','/update');
  $('bar').style.display='block';
  x.upload.onprogress=e=>{if(e.lengthComputable){$('bar').value=100*e.loaded/e.total;msg('Uploading '+Math.round(100*e.loaded/e.total)+' %')}};
  x.onload=()=>{
    if(x.status===200){msg('Written. The board restarts, this page reloads when it is back ...','ok');wait(0)}
    else{msg('Failed: '+x.responseText,'bad');$('file').disabled=false;check()}
  };
  x.onerror=()=>{msg('Connection lost during the upload.','bad');$('file').disabled=false;check()};
  x.send(fd);
});
async function wait(n){
  if(n>40){msg('The board did not come back within 80 s: check the serial monitor.','bad');return}
  await new Promise(r=>setTimeout(r,2000));
  try{const r=await fetch('/status',{cache:'no-store'}); if(r.ok){location.reload();return}}catch(e){}
  wait(n+1);
}
load();
</script></body></html>)HTML";

struct State {
  String pass;
  Hooks hooks{};
  bool denied = false;
  bool begun = false;
  bool done = false;
  size_t total = 0;
  String error;
};

inline State& st() {
  static State s;
  return s;
}
inline WebServerT& srv() {
  static WebServerT s(80);
  return s;
}

inline bool authorised() { return srv().authenticate("admin", st().pass.c_str()); }

/** 0x0000 = ESP32, 0x0009 = ESP32-S3 (field in the image header); -1 = not checked (ESP8266 images have none). */
inline int expectedChipId() {
#if defined(ESP8266)
  return -1;
#elif defined(CONFIG_IDF_TARGET_ESP32S3)
  return 9;
#else
  return 0;
#endif
}

inline const char* chipName() {
#if defined(ESP8266)
  return "esp8266";
#elif defined(CONFIG_IDF_TARGET_ESP32S3)
  return "esp32s3";
#else
  return "esp32";
#endif
}

inline void sendStatus() {
  if (!authorised()) return srv().requestAuthentication();
  State& s = st();
  String j = "{\"board\":\"";
  j += s.hooks.board;
  j += "\",\"chip\":\"";
  j += chipName();
  j += "\",\"build\":\"" __DATE__ " " __TIME__ "\",\"ip\":\"";
  j += WiFi.localIP().toString();
  j += "\",\"rssi\":";
  j += String((int)WiFi.RSSI());
  j += ",\"free\":";
  j += String((unsigned long)ESP.getFreeSketchSpace());
  j += ",\"armed\":";
  j += (s.hooks.mayUpdate && !s.hooks.mayUpdate()) ? "true" : "false";
  if (s.hooks.linkHref) {
    j += ",\"link\":\"";
    j += s.hooks.linkHref;
    j += "\",\"linkText\":\"";
    j += s.hooks.linkText ? s.hooks.linkText : s.hooks.linkHref;
    j += "\"";
  }
  j += "}";
  srv().send(200, "application/json", j);
}

inline void onUpload() {
  State& s = st();
  HTTPUpload& up = srv().upload();
  if (up.status == UPLOAD_FILE_START) {
    s.denied = false;
    s.begun = false;
    s.done = false;
    s.total = 0;
    s.error = "";
    if (!authorised()) { s.denied = true; return; }
    if (s.hooks.mayUpdate && !s.hooks.mayUpdate()) { s.error = "the car is armed: disarm it first"; return; }
    if (s.hooks.onStart) s.hooks.onStart();
    Serial.println("# web update: receiving");
  } else if (up.status == UPLOAD_FILE_WRITE) {
    if (s.denied || s.error.length()) return;
    if (s.total == 0) {
      // First chunk: look at the image header before anything is written to flash.
      if (up.currentSize < 16 || up.buf[0] != 0xE9) { s.error = "not an application image (wrong magic byte; the merged image does not work here)"; return; }
      const int want = expectedChipId();
      if (want >= 0 && (up.buf[12] | (up.buf[13] << 8)) != want) { s.error = "image is for a different chip type"; return; }
#if defined(ESP8266)
      const size_t room = (ESP.getFreeSketchSpace() - 0x1000) & 0xFFFFF000;
      if (!Update.begin(room)) { s.error = WU_UPDATE_ERROR(); return; }
#else
      if (!Update.begin(UPDATE_SIZE_UNKNOWN)) { s.error = WU_UPDATE_ERROR(); return; }
#endif
      s.begun = true;
    }
    if (Update.write(up.buf, up.currentSize) != up.currentSize) { s.error = WU_UPDATE_ERROR(); Update.end(); s.begun = false; return; }
    s.total += up.currentSize;
  } else if (up.status == UPLOAD_FILE_END) {
    if (s.begun && !s.error.length()) {
      if (Update.end(true)) s.done = true;
      else s.error = WU_UPDATE_ERROR();
    }
  } else if (up.status == UPLOAD_FILE_ABORTED) {
    if (s.begun) Update.end();
    s.begun = false;
    s.error = "upload aborted";
  }
}

inline void onUploadDone() {
  State& s = st();
  if (s.denied) return srv().requestAuthentication();
  if (s.error.length()) {
    Serial.printf("# web update FAILED: %s\n", s.error.c_str());
    srv().send(409, "text/plain", s.error);
    return;
  }
  if (!s.done) {
    srv().send(400, "text/plain", "no file received");
    return;
  }
  Serial.printf("# web update ok, %u bytes, restarting\n", (unsigned)s.total);
  srv().send(200, "text/plain", "OK");
  delay(600);
  ESP.restart();
}

/** Registers the pages and starts the server (once, after the Wi-Fi is up). */
inline void begin(const char* password, const Hooks& hooks) {
  State& s = st();
  s.pass = password;
  s.hooks = hooks;
#if defined(ESP8266)
  srv().collectHeaders("Authorization");
#else
  static const char* keys[] = {"Authorization"};
  srv().collectHeaders(keys, 1);
#endif
  srv().on("/", HTTP_GET, []() {
    if (!authorised()) return srv().requestAuthentication();
    srv().send_P(200, "text/html", PAGE);
  });
  srv().on("/status", HTTP_GET, sendStatus);
  srv().on("/update", HTTP_POST, onUploadDone, onUpload);
  if (hooks.extraRoutes) hooks.extraRoutes();
  srv().onNotFound([]() { srv().send(404, "text/plain", "not found"); });
  srv().begin();
  Serial.println("# web updater: http://<ip>/ (user admin, password = OTA password)");
}

inline void loop() { srv().handleClient(); }

/** The radio is about to go off: stop listening. The pages stay registered. */
inline void stop() { srv().stop(); }
/** The radio is back after stop(): listen again. */
inline void resume() { srv().begin(); }

}  // namespace webupdate
