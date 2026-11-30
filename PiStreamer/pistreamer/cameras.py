"""Cameras that deliver H.264 access units. A USB webcam and a CSI camera can run side by side (roles "main" and "rear").

  usb   a UVC webcam whose own encoder makes the H.264 (Logitech C920, C922, C930e, Brio): V4L2 buffers, one access unit per buffer, nothing is encoded on the Pi.
  usbenc a UVC webcam without an H.264 encoder (Logitech C270, C310): MJPEG or raw YUYV, encoded to H.264 on the Pi (libx264 through PyAV).
  csi   a Raspberry Pi camera: Picamera2 + the Pi 4's hardware H.264 encoder (V4L2 M2M), full control of frame rate, exposure and encoder settings.
  test  a synthetic moving pattern encoded by libx264 (PyAV): to try the whole chain without any camera (development machines).

Every camera calls on_au(AccessUnit) from its own thread. SPS / PPS are put in front of every key frame (h264.HeaderCache).
request_keyframe() asks for an IDR picture as soon as possible (after a picture loss report from the browser); a camera that cannot do that on
demand just keeps to its own key frame interval (set `iperiod`, one second is the usual choice).

Quality levels (adapt.py): profiles() is the ladder this camera can follow, set_profile(level) applies one: live where the camera allows it, otherwise by a
short restart of the stream (about a second; the browser gets a new SPS at the next key frame and carries on)."""
import threading
import time

from . import adapt, h264, overlay, v4l2
from . import frames as frames_mod


class AccessUnit:
    __slots__ = ("data", "key", "t")

    def __init__(self, data, key, t):
        self.data, self.key, self.t = data, key, t   # Annex B bytes, IDR flag, capture time (CLOCK_MONOTONIC seconds)


class _Sink:
    """The sink V4L2Capture.run() wants (put(data, t)): headers in front of key frames, then on to the camera's callback."""

    def __init__(self, cam):
        self.cam = cam
        self.cache = h264.HeaderCache()

    def put(self, data, t):
        out, key = self.cache.process(data)
        self.cam._emit(AccessUnit(out, key, t))


class _Either:
    """stop.is_set() for 'the camera is stopped OR a restart was requested'."""

    def __init__(self, a, b):
        self.a, self.b = a, b

    def is_set(self):
        return self.a.is_set() or self.b.is_set()


def x264_params(fps, bitrate, cfg):
    """x264 settings for the cameras the Pi encodes itself (baseline, zero latency, no B-frames).

    intra_refresh = true (default): no key frames; the intra-coded blocks are spread over the frames (a refresh wave every `iperiod` frames), so every
        picture has about the same size and quality. A key frame squeezed through a small rate-control buffer is what makes the quality drop once per key
        frame interval. A key frame is still sent at the start and whenever the browser reports a lost picture (request_keyframe).
    intra_refresh = false: classic key frames every `iperiod` frames (default 5 s) with a rate-control buffer of `vbv_ms` (default 250 ms) so the key frame gets
        enough bits; the price is a burst of about four times the average frame size."""
    kbit = max(1, bitrate // 1000)
    if cfg.get("intra_refresh", True):
        keyint = cfg.get("iperiod", fps)
        buf = max(1, kbit // max(1, fps))   # one frame: even sizes, lowest latency
        extra = ":intra-refresh=1"
    else:
        keyint = cfg.get("iperiod", 5 * fps)
        buf = max(1, kbit * cfg.get("vbv_ms", 250) // 1000)
        extra = ""
    return "repeat-headers=1:keyint=%d:min-keyint=%d:scenecut=0:bframes=0:vbv-maxrate=%d:vbv-bufsize=%d%s" % (keyint, keyint, kbit, buf, extra)


class Camera:
    def __init__(self, cfg, log=print):
        self.cfg = cfg
        self.log = log
        self.role = cfg.get("role", "main")
        self.kind = cfg["kind"]
        self.name = cfg.get("name") or "%s-%s" % (self.role, self.kind)
        self.width, self.height, self.fps = cfg.get("width", 1280), cfg.get("height", 720), cfg.get("fps", 30)
        self.bitrate = cfg.get("bitrate", 2_000_000)
        self.max_size = (self.width, self.height)
        self.max_fps = self.fps
        self.overlay = bool(cfg.get("overlay", False))   # a frame counter burned into the picture (only where the Pi encodes: usbenc, test), see overlay.py
        self.on_au = None
        self.state = "-"
        self.level = None
        self.frames = 0
        self.keyframes = 0
        self.keyframe_requests = 0
        self._stop = threading.Event()
        self._cycle = threading.Event()   # set: leave the running stream and start it again with the new settings
        self._thread = None

    def start(self, on_au):
        self.on_au = on_au
        self._thread = threading.Thread(target=self._supervise, name="camera-" + self.name, daemon=True)
        self._thread.start()

    def stop(self):
        self._stop.set()
        if self._thread:
            self._thread.join(timeout=3)

    def request_keyframe(self):
        self.keyframe_requests += 1

    # ---- quality levels -----------------------------------------------------------------------------------------------------
    def profiles(self):
        """The ladder (best first) limited to what this camera was configured to deliver."""
        lad = adapt.REAR_LADDER if self.role == "rear" else adapt.MAIN_LADDER
        ok = [lv for lv in lad if lv.width <= self.max_size[0] and lv.height <= self.max_size[1] and lv.fps <= self.max_fps]
        return ok or [adapt.Level("fixed", self.max_size[0], self.max_size[1], self.max_fps, self.bitrate)]

    def set_profile(self, level):
        """Apply a quality level. Returns True when it is (being) applied."""
        self.level = level
        self.bitrate = level.bitrate
        return self._apply(level)

    def _apply(self, level):
        return False

    def _restart_with(self, level):
        """For cameras that need the stream restarted to change size or frame rate."""
        if (level.width, level.height, level.fps) != (self.width, self.height, self.fps):
            self.width, self.height, self.fps = level.width, level.height, level.fps
            self._cycle.set()
        return True

    # ---- running --------------------------------------------------------------------------------------------------------------
    def _emit(self, au):
        self.frames += 1
        if au.key:
            self.keyframes += 1
        if self.on_au:
            self.on_au(au)

    def _supervise(self):
        """The camera restarts by itself when it disappears (unplugged, USB reset, driver error) or when a new level needs a restart."""
        while not self._stop.is_set():
            try:
                self._cycle.clear()
                self.state = "starting"
                self._run()
            except Exception as e:   # noqa: BLE001 - any camera problem: report, wait, try again
                self.state = "none"
                self.log("camera %s: %s (retrying in 2 s)" % (self.name, e))
                self._stop.wait(2.0)

    def _run(self):
        raise NotImplementedError


class UsbH264Camera(Camera):
    def _run(self):
        c = self.cfg
        dev = c.get("device", "/dev/video0")
        v4l2.apply_controls(dev, c.get("controls", []), self.log)
        cap = v4l2.V4L2Capture(dev, self.width, self.height, self.fps, c.get("buffers", 3), self.log, pixfmt=v4l2.V4L2_PIX_FMT_H264)
        try:
            cap.open()
            self.width, self.height = cap.width, cap.height
            self.state = "ok"
            cap.run(_Sink(self), _Either(self._stop, self._cycle))
        finally:
            cap.close()

    def _apply(self, level):
        # Size and frame rate: restart the stream (about a second). The bitrate of the C920 is a UVC H.264 extension unit control, not a V4L2 one: not
        # implemented yet (docs/H264.md), so the camera's own rate control follows the size and frame rate.
        return self._restart_with(level)

    def request_keyframe(self):
        # "IDR now" is also an extension unit control (not implemented yet): the camera's own key frame interval applies until then.
        super().request_keyframe()


class UsbEncCamera(Camera):
    """Any UVC webcam WITHOUT an H.264 encoder (Logitech C270, C310, ...): MJPEG (or raw YUYV) from the camera, decoded, scaled and encoded to H.264 on
    the Pi with libx264 (PyAV; ultrafast, zero latency, baseline, no B-frames). Costs CPU and about one frame of delay against a camera that encodes itself,
    but we own the encoder: bitrate, size and frame rate follow the quality level live, with no restart of the camera.

      capture_format  "mjpeg" (default; 720p30 on a C270) or "yuyv" (raw: 640x480 at 30 fps fits USB 2, 720p does not)
      capture_width / capture_height   what the camera delivers (default: width / height); the output is scaled down from it
      source = "jpegfile" with test_image: feeds that JPEG instead of a camera (development)
      overlay = true   burns a frame counter and the capture time into the picture (overlay.py)"""

    def __init__(self, cfg, log=print):
        cfg = dict(cfg)
        super().__init__(cfg, log)
        self.cap_w, self.cap_h = cfg.get("capture_width", self.width), cfg.get("capture_height", self.height)
        self.capture_format = cfg.get("capture_format", "mjpeg")
        self.max_size = (self.cap_w, self.cap_h)   # never scale up
        self._latest = frames_mod.LatestFrame()
        self._pending = None
        self._force = threading.Event()
        self._cache = h264.HeaderCache()
        self.encode_ms = 0.0
        self.stage = {"dec": 0.0, "conv": 0.0, "ovl": 0.0, "enc": 0.0, "loop": 0.0}   # average ms per frame of each stage (smoothed)
        self.loop_max = 0.0                                                          # slowest whole pass in the last second (reset by stage_text)
        self._cap_prev = (0, 0)

    def request_keyframe(self):
        super().request_keyframe()
        self._force.set()

    def _apply(self, level):
        self._pending = level
        return True

    def _make_ctx(self):
        import fractions   # noqa: PLC0415

        import av   # noqa: PLC0415
        w, h, fps = self.width, self.height, self.fps
        ctx = av.CodecContext.create("libx264", "w")
        ctx.width, ctx.height, ctx.pix_fmt = w, h, "yuv420p"
        ctx.framerate, ctx.time_base = fractions.Fraction(fps, 1), fractions.Fraction(1, fps)
        ctx.bit_rate = self.bitrate
        ctx.profile = "Baseline"
        ctx.options = {"tune": "zerolatency", "preset": self.cfg.get("x264_preset", "ultrafast"), "x264-params": x264_params(fps, self.bitrate, self.cfg)}
        return ctx

    def _decode(self, dec, data):
        import av   # noqa: PLC0415
        if self.capture_format == "yuyv":
            w, h = self.cap_w, self.cap_h
            f = av.VideoFrame(w, h, "yuyv422")
            pl = f.planes[0]
            if pl.line_size == w * 2:
                pl.update(data[:w * h * 2])
            else:
                pad = bytes(pl.line_size - w * 2)
                pl.update(b"".join(data[i * w * 2:(i + 1) * w * 2] + pad for i in range(h)))
            return f
        out = dec.decode(av.Packet(data))
        return out[0] if out else None

    def _start_capture(self):
        c = self.cfg
        if c.get("source") == "jpegfile":
            target, args = v4l2.run_test_source, (c["test_image"], self.fps, self._latest, self._stop)
        else:
            dev = c.get("device", "/dev/video0")
            v4l2.apply_controls(dev, c.get("controls", ["exposure_dynamic_framerate=0", "exposure_auto_priority=0", "power_line_frequency=1"]), self.log)
            fmt = v4l2.V4L2_PIX_FMT_YUYV if self.capture_format == "yuyv" else v4l2.V4L2_PIX_FMT_MJPEG
            cap = v4l2.V4L2Capture(dev, self.cap_w, self.cap_h, c.get("capture_fps", 30), c.get("buffers", 3), self.log, pixfmt=fmt)
            cap.open()
            self.cap_w, self.cap_h = cap.width, cap.height

            def target(latest, stop):
                try:
                    cap.run(latest, stop)
                finally:
                    cap.close()
            args = (self._latest, _Either(self._stop, self._cycle))
        err = []

        def run():
            try:
                target(*args)
            except Exception as e:   # noqa: BLE001 - reported by the encode loop
                err.append(e)
        t = threading.Thread(target=run, name="capture-" + self.name, daemon=True)
        t.start()
        return t, err

    def _run(self):
        import av   # noqa: PLC0415 - PyAV (libx264, MJPEG decoder)
        dec = av.CodecContext.create("mjpeg", "r") if self.capture_format == "mjpeg" else None
        t, err = self._start_capture()
        ctx = self._make_ctx()
        self.state = "ok"
        n = 0
        last_out = 0.0
        try:
            while not self._stop.is_set():
                if err:
                    raise err[0]
                if not t.is_alive() and not self._stop.is_set():
                    raise RuntimeError("the capture stopped")
                item = self._latest.get(0.25)   # the newest picture; older ones that waited were dropped (a queue is delay)
                if item is None:
                    continue
                data, t_cap = item
                p0 = time.perf_counter()
                if self._pending is not None:   # a new quality level: a new encoder at the next picture (a new SPS with its key frame)
                    lv, self._pending = self._pending, None
                    self.width, self.height, self.fps, self.bitrate = lv.width, lv.height, lv.fps, lv.bitrate
                    ctx = self._make_ctx()
                    self._force.set()
                now = time.monotonic()
                if now - last_out < 0.9 / self.fps:   # frame rate of the level: skip pictures
                    continue
                last_out = now
                src = self._decode(dec, data)
                if src is None:
                    continue
                p1 = time.perf_counter()
                frame = src.reformat(width=self.width, height=self.height, format="yuv420p")
                p2 = time.perf_counter()
                if self.overlay:   # the capture time as wall clock: the counter then also shows the delay of the whole chain
                    overlay.draw(frame, overlay.text_for(n, time.time() - (time.monotonic() - t_cap), self.level.name if self.level else ""))
                p3 = time.perf_counter()
                frame.pts = n
                n += 1
                # A decoded JPEG is marked as an intra picture and the encoder obeys that mark: every frame would become a key frame. Reset it.
                frame.pict_type = av.video.frame.PictureType.NONE
                if self._force.is_set():
                    self._force.clear()
                    frame.pict_type = av.video.frame.PictureType.I
                t0 = time.monotonic()
                for pkt in ctx.encode(frame):
                    out, key = self._cache.process(bytes(pkt))
                    self._emit(AccessUnit(out, key, t_cap))
                p4 = time.perf_counter()
                self.encode_ms = 0.9 * self.encode_ms + 0.1 * (time.monotonic() - t0) * 1000
                for k, v in (("dec", p1 - p0), ("conv", p2 - p1), ("ovl", p3 - p2), ("enc", p4 - p3), ("loop", p4 - p0)):
                    self.stage[k] = 0.9 * self.stage[k] + 0.1 * v * 1000
                self.loop_max = max(self.loop_max, (p4 - p0) * 1000)
        finally:
            self._stop_capture_wait(t)

    def stage_text(self):
        """Where the time of one picture goes (ms, smoothed) and how many pictures the encoder could not keep up with (dropped: newest wins)."""
        cap, over = self._latest.captured, self._latest.overwritten
        now = time.monotonic()
        dt = max(0.001, now - getattr(self, "_stage_t", now - 5.0))
        self._stage_t = now
        d_cap, d_over = (cap - self._cap_prev[0]) / dt, (over - self._cap_prev[1]) / dt
        self._cap_prev = (cap, over)
        s = self.stage
        out = "cam %s: captured %.0f/s dropped %.1f/s | dec %.0f conv %.0f ovl %.0f enc %.0f = %.0f ms (slowest %.0f, budget %.0f)" % (
            self.role, d_cap, d_over, s["dec"], s["conv"], s["ovl"], s["enc"], s["loop"], self.loop_max, 1000.0 / max(1, self.fps))
        self.loop_max = 0.0
        return out

    def _stop_capture_wait(self, t):
        self._cycle.set()   # makes the capture thread leave (and close the camera)
        t.join(timeout=2)


class CsiH264Camera(Camera):
    def __init__(self, cfg, log=print):
        super().__init__(cfg, log)
        self._enc = None

    def _run(self):
        from picamera2 import Picamera2   # noqa: PLC0415 - only on a Pi with the camera stack
        from picamera2.encoders import H264Encoder
        from picamera2.outputs import Output

        sink = _Sink(self)

        class _Out(Output):
            def outputframe(self, frame, keyframe=True, timestamp=None, *args, **kwargs):
                sink.put(bytes(frame), time.monotonic())   # one encoded picture per call

        c = self.cfg
        cam = Picamera2(c.get("index", 0))
        try:
            frame_us = int(1e6 / self.fps)
            cam.configure(cam.create_video_configuration(
                main={"size": (self.width, self.height), "format": "YUV420"},
                controls={"FrameDurationLimits": (frame_us, frame_us)},
                buffer_count=c.get("buffers", 4)))
            kwargs = {"bitrate": self.bitrate, "repeat": True, "iperiod": c.get("iperiod", self.fps), "framerate": self.fps}
            try:
                enc = H264Encoder(profile=c.get("profile", "baseline"), **kwargs)   # profile: newer Picamera2 versions
            except TypeError:
                enc = H264Encoder(**kwargs)
            self._enc = enc
            cam.start_recording(enc, _Out())
            self.state = "ok"
            self.log("camera %s: CSI %dx%d at %d fps, %d bit/s, key frame every %d frames" % (
                self.name, self.width, self.height, self.fps, self.bitrate, kwargs["iperiod"]))
            while not self._stop.wait(0.5):
                if self._cycle.is_set():
                    break
        finally:
            self._enc = None
            try:
                cam.stop_recording()
            except Exception:   # noqa: BLE001
                pass
            cam.close()

    def _apply(self, level):
        same_stream = (level.width, level.height, level.fps) == (self.width, self.height, self.fps)
        if same_stream and self._enc is not None:
            try:
                self._enc.bitrate = level.bitrate   # the hardware encoder takes a new bitrate while running (Picamera2 versions differ: else restart)
                return True
            except Exception:   # noqa: BLE001
                pass
        self.width, self.height, self.fps = level.width, level.height, level.fps
        self._cycle.set()
        return True

    def request_keyframe(self):
        super().request_keyframe()
        for name in ("request_key_frame", "force_key_frame", "force_keyframe"):   # present in some Picamera2 versions
            fn = getattr(self._enc, name, None)
            if callable(fn):
                try:
                    fn()
                except Exception:   # noqa: BLE001
                    pass
                return


class TestCamera(Camera):
    """A moving bar on a gradient, encoded by libx264 (baseline, zero latency, key frame interval `iperiod`). Follows any quality level live."""

    def __init__(self, cfg, log=print):
        cfg = dict(cfg)
        cfg.setdefault("width", 640)
        cfg.setdefault("height", 360)
        cfg.setdefault("overlay", True)
        super().__init__(cfg, log)
        self._force = threading.Event()
        self._cache = h264.HeaderCache()
        self._pending = None

    def request_keyframe(self):
        super().request_keyframe()
        self._force.set()

    def _apply(self, level):
        self._pending = level
        return True

    def _make_ctx(self):
        import fractions   # noqa: PLC0415

        import av   # noqa: PLC0415 - PyAV, only for this development camera
        w, h, fps = self.width, self.height, self.fps
        ctx = av.CodecContext.create("libx264", "w")
        ctx.width, ctx.height, ctx.pix_fmt = w, h, "yuv420p"
        ctx.framerate, ctx.time_base = fractions.Fraction(fps, 1), fractions.Fraction(1, fps)
        ctx.bit_rate = self.bitrate
        ctx.profile = "Baseline"
        ctx.options = {"tune": "zerolatency", "preset": "ultrafast", "x264-params": x264_params(fps, self.bitrate, self.cfg)}
        return ctx

    def _run(self):
        import av   # noqa: PLC0415
        ctx = self._make_ctx()
        self.state = "ok"
        nxt = time.monotonic()
        n = 0
        while not self._stop.is_set():
            if self._pending is not None:   # a new quality level: a new encoder (a new SPS at its first key frame)
                lv, self._pending = self._pending, None
                self.width, self.height, self.fps = lv.width, lv.height, lv.fps
                ctx = self._make_ctx()
            w, h, fps = self.width, self.height, self.fps
            frame = av.VideoFrame(w, h, "yuv420p")
            self._paint(frame, n)
            if self.overlay:
                overlay.draw(frame, overlay.text_for(n, time.time(), self.level.name if self.level else ""))
            frame.pts = n
            if self._force.is_set():
                self._force.clear()
                frame.pict_type = av.video.frame.PictureType.I
            t = time.monotonic()
            for pkt in ctx.encode(frame):
                out, key = self._cache.process(bytes(pkt))
                self._emit(AccessUnit(out, key, t))
            n += 1
            nxt += 1.0 / fps
            self._stop.wait(max(0.0, nxt - time.monotonic()))

    def _paint(self, frame, n):
        w, h = self.width, self.height
        y, u, v = frame.planes
        ls = y.line_size
        grad = bytes((16 + (x * 200) // w) for x in range(w)) + bytes(ls - w)
        rows = bytearray(grad * h)
        bar = (n * 8) % max(1, w - 40)
        for r in range(h):
            o = r * ls + bar
            rows[o:o + 40] = bytes([235]) * 40
        y.update(bytes(rows))
        u.update(bytes([128 + (n % 60)]) * (u.line_size * (h // 2)))
        v.update(bytes([128]) * (v.line_size * (h // 2)))


KINDS = {"usb": UsbH264Camera, "usbenc": UsbEncCamera, "csi": CsiH264Camera, "test": TestCamera}


def create(cfg, log=print):
    kind = cfg.get("kind")
    if kind not in KINDS:
        raise ValueError("camera kind must be usb, usbenc, csi or test, not %r" % (kind,))
    return KINDS[kind](cfg, log)
