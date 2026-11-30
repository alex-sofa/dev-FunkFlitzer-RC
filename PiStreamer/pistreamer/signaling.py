"""The relay connection of the WebRTC car: joins as sender (no kind: the relay's default is a WebRTC car), passes the signaling to the WebRtcSender.
Messages as in the Android app (SignalingClient.kt): joined (iceServers), peer-joined, peer-left, answer, candidate, error."""
import asyncio
import json
import time
import urllib.parse

from . import wsclient


class Signaling:
    def __init__(self, cfg, sender, loop, log=print):
        self.cfg, self.sender, self.loop, self.log = cfg, sender, loop, log
        self.ws = None

    def send(self, obj):
        ws = self.ws
        if ws is not None:
            try:
                ws.send_text(json.dumps(obj))
            except OSError:
                pass   # the main loop notices the broken socket

    def _run(self, coro):
        asyncio.run_coroutine_threadsafe(coro, self.loop)

    def run(self, stop):
        backoff = 1.0
        while not stop.is_set():
            started = time.monotonic()
            try:
                self._session(stop)
            except (OSError, ConnectionError) as e:
                self.log("relay: %s" % e)
            finally:
                self.ws = None
                self._run(self.sender.peer_left())
            backoff = 1.0 if time.monotonic() - started > 30 else min(10.0, backoff * 2)
            stop.wait(backoff)

    def _session(self, stop):
        r = self.cfg["relay"]
        path = "/?lobby=%s&room=%s" % (urllib.parse.quote(r["lobby"], safe=""), urllib.parse.quote(r["room"], safe=""))
        if r["password"]:
            path += "&password=" + urllib.parse.quote(r["password"], safe="")
        ws = wsclient.WebSocketClient(r["host"], r["port"], path, tls=r["tls"])
        ws.connect()
        self.ws = ws
        join = {"type": "join", "role": "sender"}
        if r.get("sfu"):
            join["sfu"] = True   # the relay copies our one stream to everybody who watches (an older relay ignores this and keeps the peer to peer path)
        ws.send_text(json.dumps(join))
        self.log("relay connected, joining room %s" % r["room"])
        last_ping = time.monotonic()
        while not stop.is_set():
            for op, payload in ws.poll(0.05):
                if op == wsclient.OP_TEXT:
                    self._on_text(payload.decode("utf-8", "replace"))
            now = time.monotonic()
            if now - last_ping >= 5.0:
                last_ping = now
                ws.send_ping()
            if now - ws.last_rx > 20.0:   # the pongs to our pings count: an idle relay is not a dead one
                raise ConnectionError("nothing from the relay for 20 s")
        ws.close()

    def _on_text(self, text):
        try:
            msg = json.loads(text)
        except ValueError:
            return
        t = msg.get("type")
        if t == "joined":
            self.sender.set_ice_servers(msg.get("iceServers"))
            self.log("joined room %s" % msg.get("room"))
        elif t == "peer-joined":
            self.log("viewer connected: building the peer connection")
            self._run(self.sender.peer_joined())
        elif t == "peer-left":
            self.log("viewer left")
            self._run(self.sender.peer_left())
        elif t == "watchers":   # relay with the media forwarder: how many browsers watch (0 = we can stop sending)
            self.loop.call_soon_threadsafe(self.sender.set_watchers, int(msg.get("count", 0)))
        elif t == "answer":
            self._run(self.sender.answer(msg.get("sdp", "")))
        elif t == "candidate":
            self._run(self.sender.candidate(msg))
        elif t == "error":
            self.log("relay: %s" % text)
