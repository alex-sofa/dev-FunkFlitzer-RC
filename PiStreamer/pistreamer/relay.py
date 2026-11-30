"""The link to the relay (Relay/server.js): joins a room as the sender of a Wi-Fi camera car (kind "mjpeg") and
  * sends every JPEG as UDP datagrams (key from the relay's `joined`) or, as a fallback, as WebSocket binary messages,
  * receives the Cockpit's 6-byte control frames and feeds them to the Controller,
  * sends a status line once a second (shown in the Cockpit's control panel),
  * streams only while somebody watches (`peer-joined` ... `peer-left`), like ESPPilot.
Protocol: Relay/README.md ("Two kinds of car", "UDP video")."""
import json
import socket
import threading
import time
import urllib.parse

from . import control, frames, wsclient


class Relay:
    def __init__(self, cfg, controller, latest, status_fn, log=print):
        self.cfg, self.ctl, self.latest, self.status_fn, self.log = cfg, controller, latest, status_fn, log
        self.parser = control.Parser()
        self.ws = None
        self.udp = None
        self.udp_key = None
        self.udp_addr = None
        self.frame_id = 0
        self.streaming = threading.Event()
        self.joined = False
        # statistics of the last second (read by the status line)
        self.sent_frames = 0
        self.sent_bytes = 0
        self.skipped = 0
        self.age_sum = 0.0
        self.send_ms_sum = 0.0
        self.mode = "-"

    # ---- video thread -----------------------------------------------------------------------------------------------
    def video_loop(self, stop):
        min_gap = 1.0 / self.cfg["_send_fps"] if self.cfg.get("_send_fps") else 0.0
        last_sent = 0.0
        while not stop.is_set():
            item = self.latest.get(0.2)
            if item is None:
                continue
            data, t_capture = item
            ws = self.ws
            if ws is None or not self.joined or not self.streaming.is_set():
                continue   # nobody watches: the picture is dropped (the camera keeps running, ready for the next viewer)
            now = time.monotonic()
            if min_gap and now - last_sent < min_gap:
                continue
            t0 = time.monotonic()
            try:
                ok = self._send_video(ws, data)
            except OSError:
                continue   # the connection is being rebuilt by the main loop
            if ok:
                last_sent = now
                t1 = time.monotonic()
                self.sent_frames += 1
                self.sent_bytes += len(data)
                self.send_ms_sum += (t1 - t0) * 1000
                self.age_sum += max(0.0, (t1 - t_capture) * 1000)   # camera timestamp to "handed to the network"
            else:
                self.skipped += 1

    def _send_video(self, ws, data):
        if self.udp_key and self.udp:
            parts = frames.fragments(self.udp_key, self.frame_id, data)
            self.frame_id = (self.frame_id + 1) & 0xFFFF
            if parts is None:
                return False   # bigger than 255 fragments
            pace = self.cfg["relay"]["udp_pace_us"] / 1e6
            for p in parts:
                self.udp.sendto(p, self.udp_addr)
                if pace:
                    time.sleep(pace)
            self.mode = "udp"
            return True
        ws.send_binary(data)
        self.mode = "ws"
        return True

    # ---- relay connection -----------------------------------------------------------------------------------------------
    def run(self, stop):
        backoff = 1.0
        while not stop.is_set():
            started = time.monotonic()
            try:
                self._session(stop)
            except (OSError, ConnectionError) as e:
                self.log("relay: %s" % e)
            finally:
                self._teardown()
            backoff = 1.0 if time.monotonic() - started > 30 else min(10.0, backoff * 2)
            stop.wait(backoff)

    def _teardown(self):
        self.joined = False
        self.streaming.clear()
        self.udp_key = None
        if self.udp:
            self.udp.close()
            self.udp = None
        if self.ws:
            self.ws.close()
            self.ws = None
        self.ctl.link_lost()   # control only arrives through the relay: nothing may stay commanded

    def _session(self, stop):
        r = self.cfg["relay"]
        path = "/?lobby=%s&room=%s" % (urllib.parse.quote(r["lobby"], safe=""), urllib.parse.quote(r["room"], safe=""))
        if r["password"]:
            path += "&password=" + urllib.parse.quote(r["password"], safe="")
        ws = wsclient.WebSocketClient(r["host"], r["port"], path, tls=r["tls"])
        ws.connect()
        self.ws = ws
        ws.send_text(json.dumps({"type": "join", "role": "sender", "kind": "mjpeg"}))
        self.log("relay connected, joining room %s" % r["room"])
        last_status = last_ping = time.monotonic()
        while not stop.is_set():
            for op, payload in ws.poll(0.02):   # 20 ms: the failsafe below is checked at least this often
                if op == wsclient.OP_BIN:
                    for cmd in self.parser.feed(payload):
                        self.ctl.on_command(*cmd)
                else:
                    self._on_text(payload.decode("utf-8", "replace"), r)
            self.ctl.tick()
            now = time.monotonic()
            if now - last_status >= 1.0:
                last_status = now
                if self.joined:
                    ws.send_text(json.dumps({"type": "status", "text": self.status_fn()}))
            if now - last_ping >= 5.0:
                last_ping = now
                ws.send_ping()
            if now - ws.last_rx > 20.0:   # the pongs to our pings count: an idle relay is not a dead one
                raise ConnectionError("nothing from the relay for 20 s")

    def _on_text(self, text, r):
        try:
            msg = json.loads(text)
        except ValueError:
            return
        t = msg.get("type")
        if t == "joined":
            self.joined = True
            key = msg.get("udpKey")
            if key and r["video"] == "udp" and not r["tls"]:
                self.udp_key = bytes.fromhex(key)
                self.udp_addr = (socket.gethostbyname(r["host"]), r["port"])
                self.udp = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
                self.udp.setsockopt(socket.SOL_SOCKET, socket.SO_SNDBUF, 1 << 20)
                self.log("joined, video over UDP to %s:%d" % self.udp_addr)
            else:
                self.log("joined, video over the WebSocket")
        elif t == "peer-joined":
            self.streaming.set()
            self.log("viewer connected: streaming")
        elif t == "peer-left":
            self.streaming.clear()
            self.ctl.safe_stop()
            self.log("last viewer left: stopped")
        elif t == "error":
            self.log("relay: %s" % text)

    def take_stats(self):
        """Statistics of the last second, then reset: (fps, KB per frame, kbit/s, mean age ms, mean send ms, skipped)."""
        n = self.sent_frames
        s = (n, (self.sent_bytes / n / 1024) if n else 0.0, self.sent_bytes * 8 / 1000.0, (self.age_sum / n) if n else 0.0,
             (self.send_ms_sum / n) if n else 0.0, self.skipped)
        self.sent_frames = self.sent_bytes = self.skipped = 0
        self.age_sum = self.send_ms_sum = 0.0
        return s
