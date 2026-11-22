// Live camera settings: frame size, JPEG quality and frame rate cap, changed from a browser while the car runs, plus the numbers that
// show where the time goes (camera wait, send time, frame size). Page: http://<hostname>.local/cam (link on the update page).
//
//   * same login and same rule as the update page: user "admin", password = OTA_PASSWORD, served only while the car is DISARMED
//   * changes are applied at once and are lost at reboot unless "Save as default" is pressed (stored in flash, namespace "cam")
//   * the image can be looked at on the page (snapshot every second), without the Cockpit
#pragma once

#include <Arduino.h>
#include <Preferences.h>

#include "config.h"
#include "esp_camera.h"
#include "webupdate.h"

namespace camset {

struct Settings {
  int size;     // framesize_t
  int quality;  // JPEG quality number: 6 (best, biggest frames) .. 63 (smallest)
  int fps;      // upper limit of the send rate
};

struct SizeInfo {
  int id;
  const char* name;
  int w, h;
};

static const SizeInfo SIZES[] = {
    {FRAMESIZE_QQVGA, "QQVGA", 160, 120}, {FRAMESIZE_QVGA, "QVGA", 320, 240}, {FRAMESIZE_CIF, "CIF", 400, 296},
    {FRAMESIZE_HVGA, "HVGA", 480, 320},   {FRAMESIZE_VGA, "VGA", 640, 480},   {FRAMESIZE_SVGA, "SVGA", 800, 600},
    {FRAMESIZE_XGA, "XGA", 1024, 768},    {FRAMESIZE_HD, "HD", 1280, 720},    {FRAMESIZE_SXGA, "SXGA", 1280, 1024},
    {FRAMESIZE_UXGA, "UXGA", 1600, 1200},
};
constexpr int NSIZES = sizeof(SIZES) / sizeof(SIZES[0]);
constexpr int Q_MIN = 6, Q_MAX = 63, FPS_MIN = 1, FPS_MAX = 40;

struct Stats {
  bool ready = false;        // camera initialised
  unsigned fps = 0;          // frames sent in the last second
  unsigned frameKB = 0;      // average frame size
  unsigned kbps = 0;         // kbit/s sent
  float waitMs = 0;          // average time waiting for the camera (esp_camera_fb_get)
  float sendMs = 0;          // average time of the blocking send to the relay
  unsigned maxSendMs = 0;    // slowest send in the last second
  unsigned retries = 0, drops = 0;      // UDP: datagrams that needed a retry / frames lost because the Wi-Fi queue stayed full (last second)
  unsigned maxRetries = 0, maxDrops = 0, maxFrameKB = 0;   // worst second since boot
  unsigned quality = 0;      // JPEG quality number in use right now (raised automatically for big frames)
  float tempC = 0, maxTempC = 0;        // chip temperature (internal sensor), now and highest since boot
  unsigned mhz = 0, heapK = 0;
  int rssi = 0;
  int udp = 0;               // 1 = video goes over UDP
};

inline Settings defaults() { return {(int)CAM_FRAME_SIZE, (int)CAM_JPEG_QUALITY, (int)CAM_MAX_FPS}; }
inline Settings& cur() {
  static Settings s = defaults();
  return s;
}
inline Stats& stats() {
  static Stats s;
  return s;
}

inline bool validSize(int id) {
  for (int i = 0; i < NSIZES; i++)
    if (SIZES[i].id == id) return true;
  return false;
}

inline void clamp(Settings& s) {
  if (!validSize(s.size)) s.size = defaults().size;
  s.quality = constrain(s.quality, Q_MIN, Q_MAX);
  s.fps = constrain(s.fps, FPS_MIN, FPS_MAX);
}

/** Pushes the current settings into the sensor (the camera must be initialised). */
inline bool apply() {
  sensor_t* s = esp_camera_sensor_get();
  if (!s) return false;
  s->set_framesize(s, (framesize_t)cur().size);
  s->set_quality(s, cur().quality);   // after the size: a size change may reload the sensor's JPEG tables
  return true;
}

/** Saved defaults from flash, if any (call before the camera starts). */
inline void load() {
  Preferences p;
  if (!p.begin("cam", true)) return;   // nothing saved yet
  Settings& s = cur();
  s.size = p.getInt("size", s.size);
  s.quality = p.getInt("q", s.quality);
  s.fps = p.getInt("fps", s.fps);
  p.end();
  clamp(s);
}

inline void save() {
  Preferences p;
  if (!p.begin("cam", false)) return;
  p.putInt("size", cur().size);
  p.putInt("q", cur().quality);
  p.putInt("fps", cur().fps);
  p.end();
}

inline void resetToDefaults() {
  Preferences p;
  if (p.begin("cam", false)) {
    p.clear();
    p.end();
  }
  cur() = defaults();
  apply();
}

static const char PAGE[] PROGMEM = R"HTML(<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Camera settings</title>
<style>
:root{--bg:#fff;--fg:#1b1f24;--mut:#667085;--line:#d0d5dd;--acc:#1769e0;--bad:#c4321c;--ok:#1a7f37}
@media (prefers-color-scheme:dark){:root{--bg:#14171c;--fg:#e6e8eb;--mut:#98a2b3;--line:#344054;--acc:#5b9dff;--bad:#ff7b6b;--ok:#4cc27a}}
body{margin:0;background:var(--bg);color:var(--fg);font:16px/1.45 system-ui,sans-serif}
main{max-width:34rem;margin:0 auto;padding:1.2rem 16px 3rem}
h1{font-size:1.25rem;margin:0 0 .2rem}
.sub{color:var(--mut);margin:0 0 1rem}
label{display:block;margin:.9rem 0 .2rem;font-weight:600}
select,input[type=range]{width:100%;box-sizing:border-box}
select{font:inherit;padding:.4rem;border:1px solid var(--line);border-radius:8px;background:var(--bg);color:var(--fg)}
.hint{color:var(--mut);font-size:.88rem}
dl{display:grid;grid-template-columns:auto 1fr;gap:.2rem 1rem;margin:1.2rem 0;padding:.8rem 1rem;border:1px solid var(--line);border-radius:10px}
dt{color:var(--mut)} dd{margin:0}
button{font:inherit;padding:.5rem 1rem;border:0;border-radius:8px;background:var(--acc);color:#fff;cursor:pointer;margin:.2rem .4rem .2rem 0}
button.sec{background:transparent;color:var(--acc);border:1px solid var(--acc)}
#snap{display:block;width:100%;border:1px solid var(--line);border-radius:10px;background:#000;min-height:6rem}
#msg{min-height:1.4em;margin:.6rem 0} .bad{color:var(--bad)} .ok{color:var(--ok)}
a{color:var(--acc)}
</style></head><body><main>
<h1>Camera settings</h1>
<p class="sub">Changes apply at once. <a href="/">Back to the update page</a></p>
<img id="snap" alt="snapshot">
<label class="hint"><input id="live" type="checkbox" checked> live preview (one snapshot per second; it costs a little frame rate)</label>
<label for="size">Frame size</label><select id="size"></select>
<label for="q" id="qlabel">Quality</label><input id="q" type="range" min="6" max="63" step="1">
<div class="hint">Lower number = better picture and bigger frames. Below about 8 the frames get large.</div>
<label for="fps" id="fpslabel">Frame rate cap</label><input id="fps" type="range" min="1" max="40" step="1">
<dl id="stats"></dl>
<div id="msg" role="status" aria-live="polite"></div>
<button id="save">Save as default</button><button id="reset" class="sec">Reset to build defaults</button>
<p class="hint">Not saved = back to the saved defaults at the next reboot. Throughput = frames per second x frame size; compare "camera wait" and "send time" to see which side limits the frame rate.</p>
</main>
<script>
const $=id=>document.getElementById(id);
const msg=(t,c)=>{const m=$('msg');m.textContent=t;m.className=c||''};
let st=null,t=null,filled=false;
async function api(p,m){const r=await fetch(p,{method:m||'GET',cache:'no-store'});if(!r.ok)throw new Error(await r.text()||r.status);return r.json()}
function labels(){$('qlabel').textContent='Quality number: '+$('q').value;$('fpslabel').textContent='Frame rate cap: '+$('fps').value+' fps'}
function stats(s){
  const x=s.stats;
  const rows=[['Camera',x.ready?'running':'not started (30 s after boot)'],['Sent',x.fps+' fps, '+x.frameKB+' KB per frame, '+x.kbps+' kbit/s'],
    ['Camera wait',x.waitMs.toFixed(1)+' ms per frame'],['Send time',x.sendMs.toFixed(1)+' ms per frame (slowest '+x.maxSendMs+' ms)']];
  $('stats').innerHTML=rows.map(()=>'<dt></dt><dd></dd>').join('');
  const dt=$('stats').querySelectorAll('dt'),dd=$('stats').querySelectorAll('dd');
  rows.forEach((r,i)=>{dt[i].textContent=r[0];dd[i].textContent=r[1]});
}
function show(s,all){
  st=s; stats(s);
  if(!filled){$('size').innerHTML=s.sizes.map(z=>'<option value="'+z.id+'">'+z.name+'  '+z.w+' x '+z.h+'</option>').join('');filled=true}
  if(all){$('size').value=s.size;$('q').value=s.quality;$('fps').value=s.fps;labels()}
}
async function push(){
  labels();
  try{show(await api('/cam/set?size='+$('size').value+'&q='+$('q').value+'&fps='+$('fps').value,'POST'),false);msg('applied','ok')}
  catch(e){msg('Failed: '+e.message,'bad')}
}
const later=()=>{clearTimeout(t);t=setTimeout(push,300)};
$('size').addEventListener('change',push);
$('q').addEventListener('input',later);$('fps').addEventListener('input',later);
$('save').onclick=async()=>{try{await api('/cam/save','POST');msg('Saved as the default for the next start.','ok')}catch(e){msg('Failed: '+e.message,'bad')}};
$('reset').onclick=async()=>{try{show(await api('/cam/reset','POST'),true);msg('Back to the build defaults (and the saved default is deleted).','ok')}catch(e){msg('Failed: '+e.message,'bad')}};
function snap(){
  if(!$('live').checked){setTimeout(snap,1000);return}
  const i=$('snap');i.onload=i.onerror=()=>setTimeout(snap,1000);i.src='/cam/snap?'+Date.now();
}
setInterval(async()=>{try{const s=await api('/cam/state');stats(s)}catch(e){}},1000);
api('/cam/state').then(s=>{show(s,true);snap()}).catch(e=>msg('Cannot read the camera state: '+e.message,'bad'));
</script></body></html>)HTML";

inline String stateJson() {
  const Settings& s = cur();
  const Stats& x = stats();
  String j = "{\"size\":" + String(s.size) + ",\"quality\":" + String(s.quality) + ",\"fps\":" + String(s.fps) + ",\"sizes\":[";
  for (int i = 0; i < NSIZES; i++) {
    if (i) j += ",";
    j += "{\"id\":" + String(SIZES[i].id) + ",\"name\":\"" + SIZES[i].name + "\",\"w\":" + String(SIZES[i].w) + ",\"h\":" + String(SIZES[i].h) + "}";
  }
  j += "],\"stats\":{\"ready\":";
  j += x.ready ? "true" : "false";
  j += ",\"fps\":" + String(x.fps) + ",\"frameKB\":" + String(x.frameKB) + ",\"kbps\":" + String(x.kbps) + ",\"waitMs\":" + String(x.waitMs, 1) +
       ",\"sendMs\":" + String(x.sendMs, 1) + ",\"maxSendMs\":" + String(x.maxSendMs) + ",\"retries\":" + String(x.retries) + ",\"drops\":" + String(x.drops) + ",\"maxRetries\":" + String(x.maxRetries) + ",\"maxDrops\":" + String(x.maxDrops) + ",\"maxFrameKB\":" + String(x.maxFrameKB) + ",\"q\":" + String(x.quality) + ",\"tempC\":" + String(x.tempC, 1) + ",\"maxTempC\":" + String(x.maxTempC, 1) + ",\"mhz\":" + String(x.mhz) + ",\"heapK\":" + String(x.heapK) + ",\"rssi\":" + String(x.rssi) + ",\"udp\":" + String(x.udp) + "}}";
  return j;
}

inline void registerRoutes() {
  auto& srv = webupdate::srv();
  srv.on("/cam", HTTP_GET, []() {
    if (!webupdate::authorised()) return webupdate::srv().requestAuthentication();
    webupdate::srv().send_P(200, "text/html", PAGE);
  });
  srv.on("/cam/state", HTTP_GET, []() {
    if (!webupdate::authorised()) return webupdate::srv().requestAuthentication();
    webupdate::srv().send(200, "application/json", stateJson());
  });
  srv.on("/cam/set", HTTP_POST, []() {
    auto& s = webupdate::srv();
    if (!webupdate::authorised()) return s.requestAuthentication();
    Settings n = cur();
    if (s.hasArg("size")) n.size = s.arg("size").toInt();
    if (s.hasArg("q")) n.quality = s.arg("q").toInt();
    if (s.hasArg("fps")) n.fps = s.arg("fps").toInt();
    clamp(n);
    const bool changeSensor = n.size != cur().size || n.quality != cur().quality;
    cur() = n;
    if (changeSensor && !apply()) return s.send(503, "text/plain", "camera not started yet (30 s after boot)");
    Serial.printf("# camera settings: size=%d quality=%d fps cap=%d\n", n.size, n.quality, n.fps);
    s.send(200, "application/json", stateJson());
  });
  srv.on("/cam/save", HTTP_POST, []() {
    if (!webupdate::authorised()) return webupdate::srv().requestAuthentication();
    save();
    webupdate::srv().send(200, "application/json", stateJson());
  });
  srv.on("/cam/reset", HTTP_POST, []() {
    if (!webupdate::authorised()) return webupdate::srv().requestAuthentication();
    resetToDefaults();
    webupdate::srv().send(200, "application/json", stateJson());
  });
  srv.on("/cam/snap", HTTP_GET, []() {
    auto& s = webupdate::srv();
    if (!webupdate::authorised()) return s.requestAuthentication();
    camera_fb_t* fb = stats().ready ? esp_camera_fb_get() : nullptr;
    if (!fb) return s.send(503, "text/plain", "camera not ready");
    if (fb->format != PIXFORMAT_JPEG) {
      esp_camera_fb_return(fb);
      return s.send(500, "text/plain", "not a JPEG frame");
    }
    s.sendHeader("Cache-Control", "no-store");
    s.setContentLength(fb->len);
    s.send(200, "image/jpeg", "");
    s.client().write((const uint8_t*)fb->buf, fb->len);
    esp_camera_fb_return(fb);
  });
}

}  // namespace camset
