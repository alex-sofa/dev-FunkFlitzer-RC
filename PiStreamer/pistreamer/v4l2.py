"""Webcam capture straight from the kernel's V4L2 interface (memory-mapped buffers), no ffmpeg, no pipe in between.

The Logitech C920 compresses to MJPEG inside the camera. Each dequeued buffer is already one complete JPEG: it is copied once,
the buffer goes back to the driver at once, and the picture is handed over as it is (no decoding, no encoding on the Pi).

The structures are built with ctypes, so their sizes (and with them the ioctl numbers) follow the CPU: 64-bit Pi OS and 32-bit Pi OS both work.
Linux only: fcntl, mmap and select are imported where they are needed, so the constants can be tested on any machine.
"""
import ctypes
import os
import subprocess
import time
from ctypes import Structure, Union, c_int, c_int32, c_size_t, c_ssize_t, c_ubyte, c_uint32, c_void_p, sizeof

V4L2_BUF_TYPE_VIDEO_CAPTURE = 1
V4L2_MEMORY_MMAP = 1
V4L2_FIELD_ANY = 0
V4L2_BUF_FLAG_ERROR = 0x40
V4L2_PIX_FMT_MJPEG = ord("M") | ord("J") << 8 | ord("P") << 16 | ord("G") << 24
V4L2_PIX_FMT_YUYV = ord("Y") | ord("U") << 8 | ord("Y") << 16 | ord("V") << 24   # raw 4:2:2, two bytes per pixel (USB 2 carries 720p of it at about 10 fps only)
V4L2_PIX_FMT_H264 = ord("H") | ord("2") << 8 | ord("6") << 16 | ord("4") << 24   # the camera's own H.264 encoder (UVC cameras that offer it)


class v4l2_pix_format(Structure):
    _fields_ = [("width", c_uint32), ("height", c_uint32), ("pixelformat", c_uint32), ("field", c_uint32), ("bytesperline", c_uint32),
                ("sizeimage", c_uint32), ("colorspace", c_uint32), ("priv", c_uint32), ("flags", c_uint32), ("ycbcr_enc", c_uint32),
                ("quantization", c_uint32), ("xfer_func", c_uint32)]


class _FmtUnion(Union):   # the kernel's union also holds structures with pointers: that is what makes it pointer-aligned
    _fields_ = [("pix", v4l2_pix_format), ("raw", c_ubyte * 200), ("_align", c_void_p)]


class v4l2_format(Structure):
    _fields_ = [("type", c_uint32), ("fmt", _FmtUnion)]


class v4l2_requestbuffers(Structure):
    _fields_ = [("count", c_uint32), ("type", c_uint32), ("memory", c_uint32), ("capabilities", c_uint32), ("flags", c_ubyte),
                ("reserved", c_ubyte * 3)]


class _timeval(Structure):
    _fields_ = [("tv_sec", c_ssize_t), ("tv_usec", c_ssize_t)]


class v4l2_timecode(Structure):
    _fields_ = [("type", c_uint32), ("flags", c_uint32), ("frames", c_ubyte), ("seconds", c_ubyte), ("minutes", c_ubyte), ("hours", c_ubyte),
                ("userbits", c_ubyte * 4)]


class _BufM(Union):
    _fields_ = [("offset", c_uint32), ("userptr", c_size_t), ("planes", c_void_p), ("fd", c_int32)]


class v4l2_buffer(Structure):
    _fields_ = [("index", c_uint32), ("type", c_uint32), ("bytesused", c_uint32), ("flags", c_uint32), ("field", c_uint32),
                ("timestamp", _timeval), ("timecode", v4l2_timecode), ("sequence", c_uint32), ("memory", c_uint32), ("m", _BufM),
                ("length", c_uint32), ("reserved2", c_uint32), ("request_fd", c_uint32)]


class _CaptureParm(Structure):
    _fields_ = [("capability", c_uint32), ("capturemode", c_uint32), ("tpf_numerator", c_uint32), ("tpf_denominator", c_uint32),
                ("extendedmode", c_uint32), ("readbuffers", c_uint32), ("reserved", c_uint32 * 4)]


class _ParmUnion(Union):
    _fields_ = [("capture", _CaptureParm), ("raw", c_ubyte * 200)]


class v4l2_streamparm(Structure):
    _fields_ = [("type", c_uint32), ("parm", _ParmUnion)]


def _ioc(direction, nr, size):
    return (direction << 30) | (size << 16) | (ord("V") << 8) | nr


def _iowr(nr, struct_type):
    return _ioc(3, nr, sizeof(struct_type))


def _iow(nr, struct_type):
    return _ioc(1, nr, sizeof(struct_type))


VIDIOC_S_FMT = _iowr(5, v4l2_format)
VIDIOC_REQBUFS = _iowr(8, v4l2_requestbuffers)
VIDIOC_QUERYBUF = _iowr(9, v4l2_buffer)
VIDIOC_QBUF = _iowr(15, v4l2_buffer)
VIDIOC_DQBUF = _iowr(17, v4l2_buffer)
VIDIOC_STREAMON = _iow(18, c_int)
VIDIOC_STREAMOFF = _iow(19, c_int)
VIDIOC_S_PARM = _iowr(22, v4l2_streamparm)


def capture_time(now, ts):
    """The time of a picture in CLOCK_MONOTONIC seconds. The driver's buffer timestamp is used only when it is plausible (the same clock, a little in the past):
    some cameras / kernels hand out 0, and a stream whose pictures all carry the same time is one picture over and over to the receiver."""
    return ts if 0.0 < now - ts < 2.0 else now


def apply_controls(device, controls, log):
    """Camera controls through v4l2-ctl (package v4l-utils). One call per control: a camera without that control must not stop the others."""
    for c in controls:
        try:
            r = subprocess.run(["v4l2-ctl", "-d", device, "-c", c], capture_output=True, text=True, timeout=5)
            if r.returncode != 0:
                log("camera control %s not applied: %s" % (c, (r.stderr or r.stdout).strip()))
        except FileNotFoundError:
            log("v4l2-ctl not found (apt install v4l-utils): camera controls not applied")
            return
        except subprocess.TimeoutExpired:
            log("camera control %s timed out" % c)


class V4L2Capture:
    """One camera. run(sink, stop) calls sink.put(data, t) for every frame (t = kernel timestamp, CLOCK_MONOTONIC seconds)."""
    def __init__(self, device, width, height, fps, buffers=3, log=print, pixfmt=V4L2_PIX_FMT_MJPEG):
        self.device, self.width, self.height, self.fps, self.nbuf, self.log = device, width, height, fps, buffers, log
        self.pixfmt = pixfmt   # V4L2_PIX_FMT_MJPEG: every buffer is one JPEG; V4L2_PIX_FMT_H264: every buffer is one H.264 access unit (Annex B)
        self.fd = -1
        self.maps = []

    def open(self):
        import fcntl
        import mmap
        self.fd = os.open(self.device, os.O_RDWR | os.O_NONBLOCK)
        fmt = v4l2_format()
        fmt.type = V4L2_BUF_TYPE_VIDEO_CAPTURE
        fmt.fmt.pix.width, fmt.fmt.pix.height = self.width, self.height
        fmt.fmt.pix.pixelformat = self.pixfmt
        fmt.fmt.pix.field = V4L2_FIELD_ANY
        fcntl.ioctl(self.fd, VIDIOC_S_FMT, fmt)
        if fmt.fmt.pix.pixelformat != self.pixfmt:
            raise RuntimeError("the camera does not offer %s (v4l2-ctl --list-formats-ext -d %s)" % (self.fourcc(), self.device))
        self.width, self.height = fmt.fmt.pix.width, fmt.fmt.pix.height
        parm = v4l2_streamparm()
        parm.type = V4L2_BUF_TYPE_VIDEO_CAPTURE
        parm.parm.capture.tpf_numerator, parm.parm.capture.tpf_denominator = 1, self.fps
        fcntl.ioctl(self.fd, VIDIOC_S_PARM, parm)
        got = parm.parm.capture
        if got.tpf_numerator:
            self.fps = got.tpf_denominator / got.tpf_numerator
        req = v4l2_requestbuffers()
        req.count, req.type, req.memory = self.nbuf, V4L2_BUF_TYPE_VIDEO_CAPTURE, V4L2_MEMORY_MMAP
        fcntl.ioctl(self.fd, VIDIOC_REQBUFS, req)
        for i in range(req.count):
            b = v4l2_buffer()
            b.index, b.type, b.memory = i, V4L2_BUF_TYPE_VIDEO_CAPTURE, V4L2_MEMORY_MMAP
            fcntl.ioctl(self.fd, VIDIOC_QUERYBUF, b)
            self.maps.append(mmap.mmap(self.fd, b.length, mmap.MAP_SHARED, mmap.PROT_READ, offset=b.m.offset))
            fcntl.ioctl(self.fd, VIDIOC_QBUF, b)
        fcntl.ioctl(self.fd, VIDIOC_STREAMON, c_int(V4L2_BUF_TYPE_VIDEO_CAPTURE))
        self.log("camera %s: %s %dx%d at %.0f fps, %d buffers" % (self.device, self.fourcc(), self.width, self.height, self.fps, req.count))

    def fourcc(self):
        names = {V4L2_PIX_FMT_MJPEG: "MJPEG", V4L2_PIX_FMT_H264: "H264", V4L2_PIX_FMT_YUYV: "YUYV"}
        return names.get(self.pixfmt, hex(self.pixfmt))

    def valid(self, data):
        if self.pixfmt == V4L2_PIX_FMT_MJPEG:
            return data[:2] == b"\xff\xd8"
        if self.pixfmt == V4L2_PIX_FMT_YUYV:
            return len(data) >= self.width * self.height * 2
        return data[:3] == b"\x00\x00\x01" or data[:4] == b"\x00\x00\x00\x01"

    def run(self, latest, stop, idle_limit=3.0):
        """Capture until `stop` is set. Raises when the camera delivers nothing for `idle_limit` seconds (unplugged, crashed)."""
        import fcntl
        import select
        last = time.monotonic()
        while not stop.is_set():
            r, _, _ = select.select([self.fd], [], [], 0.25)
            if not r:
                if time.monotonic() - last > idle_limit:
                    raise RuntimeError("no frames from the camera for %.0f s" % idle_limit)
                continue
            b = v4l2_buffer()
            b.type, b.memory = V4L2_BUF_TYPE_VIDEO_CAPTURE, V4L2_MEMORY_MMAP
            try:
                fcntl.ioctl(self.fd, VIDIOC_DQBUF, b)
            except BlockingIOError:
                continue
            last = now = time.monotonic()
            data = None
            if b.bytesused > 4 and not (b.flags & V4L2_BUF_FLAG_ERROR):
                data = bytes(self.maps[b.index][:b.bytesused])   # one copy; the driver gets the buffer back below
            fcntl.ioctl(self.fd, VIDIOC_QBUF, b)
            if data and self.valid(data):
                # Kernel timestamp of the frame (CLOCK_MONOTONIC, from the camera's own clock) when it is plausible, else the time of the dequeue.
                latest.put(data, capture_time(now, b.timestamp.tv_sec + b.timestamp.tv_usec * 1e-6))

    def close(self):
        try:
            import fcntl
            if self.fd >= 0:
                fcntl.ioctl(self.fd, VIDIOC_STREAMOFF, c_int(V4L2_BUF_TYPE_VIDEO_CAPTURE))
        except Exception:
            pass
        for m in self.maps:
            try:
                m.close()
            except Exception:
                pass
        self.maps = []
        if self.fd >= 0:
            os.close(self.fd)
            self.fd = -1


def run_test_source(path, fps, latest, stop):
    """A JPEG file at a steady rate: the whole link (relay, cockpit) can be tried without a camera."""
    with open(path, "rb") as f:
        data = f.read()
    period = 1.0 / max(1, fps)
    nxt = time.monotonic()
    while not stop.is_set():
        latest.put(data, time.monotonic())
        nxt += period
        stop.wait(max(0.0, nxt - time.monotonic()))
