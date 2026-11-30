"""WebRTC sender: the same car as the Android app (AndroidPilot_Phone/WebRtcStreamer.kt), so the Cockpit needs no change.

  join as sender (kind webrtc) -> on `peer-joined` build a peer connection, add one H.264 video track per camera (the main camera, and a
  second one as the rear-view track: stream id "rear" / track id "rear0", which the cockpit already shows as the mirror), open the data channel
  "control" (unordered, no retransmits: a late steering command is worthless) and send the offer.

The H.264 comes from the cameras as it is: aiortc packetizes pre-encoded av.Packet objects (RTCRtpSender._next_encoded_frame -> encoder.pack) without
encoding. A picture loss report from the browser (PLI / FIR) asks the camera for a key frame.

Quality adaptation (adapt.py): once a second the signals of the link are collected here (the browser's bandwidth estimate REMB, loss and round trip time from
the receiver reports, our own queue drops and the picture loss reports) and the levels the Adapter picks are applied to the cameras.
Threads: the cameras and the signaling socket run in threads; everything here runs in the asyncio loop (call_soon_threadsafe / run_coroutine_threadsafe)."""
import asyncio
import fractions
import time

import av
from aiortc import RTCConfiguration, RTCIceServer, RTCPeerConnection, RTCRtpSender, RTCSessionDescription
from aiortc.mediastreams import MediaStreamTrack
from aiortc.rtp import RTCP_PSFB_APP, RtcpPsfbPacket, unpack_remb_fci
from aiortc.sdp import candidate_from_sdp

from . import adapt, control

VIDEO_CLOCK = 90000
MAIN_TRACK_ID, REAR_TRACK_ID = "video0", "rear0"


class PassthroughTrack(MediaStreamTrack):
    """Access units in, av.Packet out. A queue is delay: when the link cannot keep up, everything waiting is dropped (H.264 pictures refer to
    the ones before, so single pictures cannot be skipped) and the track waits for the next key frame, which it asks the camera for."""

    kind = "video"
    MAX_QUEUE = 6

    def __init__(self, role, on_need_key=None):
        super().__init__()
        self._id = REAR_TRACK_ID if role == "rear" else MAIN_TRACK_ID   # aiortc keeps the id in _id (read-only property)
        self.role = role
        self.on_need_key = on_need_key
        self.q = asyncio.Queue()
        self.need_key = True
        self.sent = 0
        self.dropped = 0
        self.age_sum = self.age_max = self.gap_max = 0.0   # capture -> start of sending (ms) and the longest pause between two pictures, per second
        self.n = 0
        self._last_recv = 0.0
        self._last_pts = 0
        self.clock_fixed = 0   # pictures whose capture time was not plausible (see recv)

    def reset(self):
        self._flush()
        self.need_key = True

    def _flush(self):
        while not self.q.empty():
            self.q.get_nowait()

    def push(self, au):
        if self.need_key and not au.key:
            self.dropped += 1
            return
        if self.q.qsize() >= self.MAX_QUEUE:
            self._flush()
            if not au.key:
                self.need_key = True
                self.dropped += 1
                if self.on_need_key:
                    self.on_need_key()
                return
        if au.key:
            self.need_key = False
        self.q.put_nowait(au)

    async def recv(self):
        au = await self.q.get()
        now = time.monotonic()
        # The time of a picture becomes its RTP timestamp. A camera that hands out nothing usable (0, another clock) would make every picture look like the
        # same one to the browser, so a time that is not plausible is replaced by "now", and the timestamps are made strictly increasing.
        t = au.t
        if not 0.0 <= now - t < 5.0:
            t = now
            self.clock_fixed += 1
        age = max(0.0, (now - t) * 1000)
        self.age_sum += age
        self.age_max = max(self.age_max, age)
        if self._last_recv:
            self.gap_max = max(self.gap_max, (now - self._last_recv) * 1000)
        self._last_recv = now
        self.n += 1
        pts = int(t * VIDEO_CLOCK)
        if pts <= self._last_pts:
            pts = self._last_pts + 1
        self._last_pts = pts
        pkt = av.Packet(au.data)
        pkt.pts = pkt.dts = pts
        pkt.time_base = fractions.Fraction(1, VIDEO_CLOCK)
        self.sent += 1
        return pkt


class WebRtcSender:
    def __init__(self, cameras, controller, send_signal, log=print, adapter=None, debug_cap_file="", sfu=False):
        self.cams = cameras
        self.ctl = controller
        self.send_signal = send_signal   # callable(dict): the relay's WebSocket
        self.log = log
        self.parser = control.Parser()
        self.pc = None
        self.channel = None
        self.ice = []
        self.loop = None
        self.tracks = {c: PassthroughTrack(c.role, c.request_keyframe) for c in cameras}
        self.senders = {}
        self.state = "-"
        self.control_frames = 0
        self.sfu = sfu           # the relay copies our one stream to the driver and the spectators
        self.watchers = None     # how many browsers watch (told by the relay); None = unknown (no forwarder), 0 = nobody: we stop sending
        # adaptation
        self.adapter = adapter
        self.remb = 0
        self.remb_at = 0.0
        self.plis = 0
        self._prev = {"plis": 0, "drops": 0, "bytes": 0, "t": None}
        self.sig = adapt.Signals()
        self.debug_cap_file = debug_cap_file   # a file holding a bit/s number: simulates a bottleneck for tests (0 or empty = off)
        self._cap = 0
        self._tokens = 0.0
        self._tokens_at = time.monotonic()

    # ---- from other threads ---------------------------------------------------------------------------------------------
    def attach(self, loop):
        self.loop = loop

    def on_au(self, cam, au):
        self.loop.call_soon_threadsafe(self._push, cam, au)

    def set_watchers(self, count):
        """Called in the loop thread when the relay reports how many browsers watch. Nobody watching: the cameras keep running but nothing is sent (the car's
        Wi-Fi stays quiet); the first watcher makes every camera send a key frame."""
        was = self.watchers
        self.watchers = count
        if count == 0:
            self.log("nobody watches: not sending")
            self.ctl.link_lost()   # the driver is gone too: the car stops
        elif not was:
            self.log("%d watching: sending" % count)
            for cam in self.cams:
                self.tracks[cam].reset()
                cam.request_keyframe()

    def paused(self):
        return self.sfu and self.watchers == 0

    def _push(self, cam, au):
        if self.pc is None or self.paused():
            return
        track = self.tracks[cam]
        if self._cap > 0:   # simulated bottleneck: what does not fit the bucket is "lost" (the browser would ask for a key frame)
            now = time.monotonic()
            self._tokens = min(self._cap * 0.3 / 8, self._tokens + (now - self._tokens_at) * self._cap / 8)
            self._tokens_at = now
            size = max(len(au.data), int(cam.bitrate / 8 / max(1, cam.fps)))   # a synthetic picture is far smaller than a real one: count what a real camera sends at this level
            if size > self._tokens:
                track.dropped += 1
                track.need_key = True
                self.plis += 1
                cam.request_keyframe()
                return
            self._tokens -= size
        track.push(au)

    # ---- signaling -------------------------------------------------------------------------------------------------------
    def set_ice_servers(self, servers):
        self.ice = servers or []

    def _config(self):
        out = []
        for s in self.ice:
            urls = s.get("urls")
            if not urls:
                continue
            out.append(RTCIceServer(urls=urls, username=s.get("username"), credential=s.get("credential")))
        return RTCConfiguration(iceServers=out)

    def _hook(self, sender, cam):
        """Reads what the browser tells the sender: its bandwidth estimate (REMB) and picture loss reports (PLI / FIR)."""
        orig = sender._handle_rtcp_packet

        async def handler(packet):
            if isinstance(packet, RtcpPsfbPacket) and packet.fmt == RTCP_PSFB_APP:
                try:
                    bitrate, ssrcs = unpack_remb_fci(packet.fci)
                    if sender._ssrc in ssrcs:
                        self.remb, self.remb_at = bitrate, time.monotonic()
                except ValueError:
                    pass
            await orig(packet)
        sender._handle_rtcp_packet = handler

        def pli():
            self.plis += 1
            cam.request_keyframe()
        sender._send_keyframe = pli

    async def peer_joined(self):
        await self.peer_left(reset_watchers=False)   # the relay's "watchers" message comes just before its "peer-joined": keep it
        pc = RTCPeerConnection(self._config())
        self.pc = pc

        @pc.on("connectionstatechange")
        async def on_state():
            self.state = pc.connectionState
            self.log("peer: %s" % pc.connectionState)
            if pc.connectionState == "connected":
                self.log("path: %s" % self.describe_path())
            if pc.connectionState in ("failed", "closed", "disconnected") and self.pc is pc:
                self.ctl.link_lost()

        h264 = [c for c in RTCRtpSender.getCapabilities("video").codecs if c.mimeType == "video/H264"]
        for cam in self.cams:
            track = self.tracks[cam]
            track.reset()
            tr = pc.addTransceiver(track, direction="sendonly")
            tr.sender._stream_id = "rear" if cam.role == "rear" else "main"   # the cockpit tells the mirror picture by this
            self._hook(tr.sender, cam)
            self.senders[cam] = tr.sender
            if h264:
                tr.setCodecPreferences(h264)
            cam.request_keyframe()
        self._prev = {"plis": self.plis, "drops": sum(t.dropped for t in self.tracks.values()), "bytes": 0, "t": None}

        ch = pc.createDataChannel("control", ordered=False, maxRetransmits=0)
        self.channel = ch

        @ch.on("message")
        def on_message(message):
            if isinstance(message, (bytes, bytearray)):
                for cmd in self.parser.feed(bytes(message)):
                    self.control_frames += 1
                    self.ctl.on_command(*cmd)

        @ch.on("close")
        def on_close():
            if self.channel is ch:
                self.ctl.link_lost()

        await pc.setLocalDescription(await pc.createOffer())   # gathers the ICE candidates into the SDP
        self.send_signal({"type": "offer", "sdp": pc.localDescription.sdp})

    def describe_path(self):
        """The network path the media takes (host / srflx / relay candidates): a TURN relay or a wrong interface explains a slow stream."""
        try:
            tr = next(iter(self.senders.values())).transport.transport   # RTCDtlsTransport -> RTCIceTransport
            pair = tr._connection._nominated[1]
            lc, rc = pair.local_candidate, pair.remote_candidate
            return "%s %s:%d/%s  ->  %s %s:%d/%s" % (lc.type, lc.host, lc.port, lc.transport, rc.type, rc.host, rc.port, rc.transport)
        except Exception as e:   # noqa: BLE001 - diagnostics only
            return "unknown (%s)" % e

    async def answer(self, sdp):
        if self.pc:
            await self.pc.setRemoteDescription(RTCSessionDescription(sdp=sdp, type="answer"))

    async def candidate(self, msg):
        text = msg.get("candidate") or ""
        if not self.pc or not text:
            return
        c = candidate_from_sdp(text.split(":", 1)[1] if text.startswith("candidate:") else text)
        c.sdpMid, c.sdpMLineIndex = msg.get("sdpMid"), msg.get("sdpMLineIndex")
        try:
            await self.pc.addIceCandidate(c)
        except Exception as e:   # noqa: BLE001 - a bad candidate must not end the session
            self.log("candidate ignored: %s" % e)

    async def peer_left(self, reset_watchers=True):
        pc, self.pc, self.channel = self.pc, None, None
        self.senders = {}
        if reset_watchers:
            self.watchers = None
        self.remb = 0
        for t in self.tracks.values():
            t.reset()
        if pc is not None:
            self.ctl.link_lost()
            await pc.close()
            self.log("peer connection closed")

    # ---- quality adaptation ---------------------------------------------------------------------------------------------------
    def _read_cap(self):
        try:
            with open(self.debug_cap_file) as f:
                self._cap = max(0, int(f.read().strip() or 0))
        except (OSError, ValueError):
            self._cap = 0

    async def adapt_step(self):
        """Once a second while a peer is connected: collect the link's signals, let the Adapter decide, apply the new levels."""
        if self.debug_cap_file:
            self._read_cap()
        if not self.adapter or self.pc is None or not self.senders:
            return
        loss = rtt = jitter = 0.0
        total_bytes = 0
        frames_sent = nacks = 0
        for sender in list(self.senders.values()):
            try:
                report = await sender.getStats()
            except Exception:   # noqa: BLE001 - stats are not available yet at the very start
                continue
            for st in report.values():
                if st.type == "remote-inbound-rtp":
                    jitter = max(jitter, (getattr(st, "jitter", 0.0) or 0.0) * 1000.0)
                    loss = max(loss, st.fractionLost or 0.0)
                    rtt = max(rtt, (st.roundTripTime or 0.0) * 1000.0)
                elif st.type == "outbound-rtp":
                    total_bytes += st.bytesSent or 0
                    frames_sent += getattr(st, "framesSent", 0) or 0
                    nacks += getattr(st, "nackCount", 0) or 0
        now = time.monotonic()
        prev = self._prev
        dt = (now - prev["t"]) if prev["t"] else 0.0
        drops = sum(t.dropped for t in self.tracks.values())
        sig = adapt.Signals(
            remb=int(self.remb) if now - self.remb_at < 5.0 else 0, loss=loss, rtt_ms=rtt,
            # With the relay's forwarder a key frame request is not a congestion signal: the relay asks whenever a browser connects, and merges the browsers'
            # picture loss reports. The uplink's own trouble shows as loss / round trip time in the relay's receiver reports and as our queue drops.
            drops=drops - prev["drops"], plis=0 if self.sfu else self.plis - prev["plis"],
            sent_bps=((total_bytes - prev["bytes"]) * 8 / dt) if dt > 0 else 0.0)
        pf = prev.get("frames", 0)
        self.stat = {"fps": ((frames_sent - pf) / dt) if dt > 0 else 0.0, "kbps": sig.sent_bps / 1000, "nacks": nacks, "plis": self.plis, "drops": drops,
                     "queue": sum(t.q.qsize() for t in self.tracks.values()), "loss": loss * 100, "rtt": rtt, "remb": sig.remb / 1000, "jitter": jitter}
        self._prev = {"plis": self.plis, "drops": drops, "bytes": total_bytes, "t": now, "frames": frames_sent}
        self.sig = sig
        changed = {} if self.paused() else self.adapter.update(sig, now)   # nobody watches: keep measuring (the numbers stay true), do not adapt
        for role, lv in changed.items():
            cam = next((c for c in self.cams if c.role == role), None)
            if cam is None:
                continue
            self.log("quality %s: %s (budget %.0f kbit/s, loss %.1f %%, rtt %.0f ms, remb %d kbit/s, drops %d)" % (
                role, lv.name, self.adapter.budget / 1000, sig.loss * 100, sig.rtt_ms, sig.remb // 1000, sig.drops))
            cam.set_profile(lv)
            self.tracks[cam].reset()   # the old stream's pictures are of no use to the new one: wait for its key frame
            cam.request_keyframe()

    def stat_line(self):
        s = getattr(self, "stat", None)
        if not s:
            return "stats: -"
        sends = []
        for c in self.cams:
            t = self.tracks[c]
            if t.n:
                sends.append("%s age %.0f/%.0f ms, longest pause %.0f ms%s" % (c.role, t.age_sum / t.n, t.age_max, t.gap_max,
                                                                         ", CLOCK FIXED %d" % t.clock_fixed if t.clock_fixed else ""))
            t.age_sum = t.age_max = t.gap_max = 0.0
            t.n = 0
        stages = " ; ".join(c.stage_text() for c in self.cams if hasattr(c, "stage_text"))
        return ("stats: sent %.0f fps %.0f kbit/s | nack %d pli %d drops %d queue %d | loss %.1f %% jitter %.1f ms rtt %.0f ms remb %.0f kbit/s | send: %s | %s | %s" % (
            s["fps"], s["kbps"], s["nacks"], s["plis"], s["drops"], s["queue"], s["loss"], s.get("jitter", 0.0), s["rtt"], s["remb"],
            "; ".join(sends) or "-", stages or "-", self.adapt_text()))

    def adapt_text(self):
        if not self.adapter:
            return "adapt=off"
        s = self.sig
        levels = ",".join("%s:%s" % (r, self.adapter.level(r).name) for r in self.adapter.ladders)
        return "adapt=%s bw=%dk remb=%dk loss=%.1f%% rtt=%dms%s" % (levels, self.adapter.budget // 1000, s.remb // 1000, s.loss * 100, s.rtt_ms,
                                                                 " cap=%dk" % (self._cap // 1000) if self._cap else "")

    # ---- status ---------------------------------------------------------------------------------------------------------
    def send_status(self, text):
        ch = self.channel
        if ch is not None and ch.readyState == "open":
            ch.send(text)

    def link_up(self):
        return self.channel is not None and self.channel.readyState == "open"
