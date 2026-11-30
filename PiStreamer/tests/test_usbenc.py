"""The camera type for webcams without H.264 (Logitech C270): JPEG in, H.264 out, quality levels live. Needs PyAV (skipped otherwise).
python -m unittest discover -s tests -v   (from the PiStreamer folder)"""
import importlib.util
import os
import sys
import tempfile
import threading
import time
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

HAVE_AV = importlib.util.find_spec("av") is not None


def make_jpeg(path, w=640, h=480):
    import av
    import fractions
    ctx = av.CodecContext.create("mjpeg", "w")
    ctx.width, ctx.height, ctx.pix_fmt, ctx.time_base = w, h, "yuvj420p", fractions.Fraction(1, 30)
    f = av.VideoFrame(w, h, "yuvj420p")
    y, u, v = f.planes
    y.update(bytes((x * 255) // w for _ in range(h) for x in list(range(w)) + [0] * (y.line_size - w)))
    u.update(bytes([120]) * (u.line_size * (h // 2)))
    v.update(bytes([140]) * (v.line_size * (h // 2)))
    data = b"".join(bytes(p) for p in ctx.encode(f)) + b"".join(bytes(p) for p in ctx.encode(None))
    with open(path, "wb") as fh:
        fh.write(data)


@unittest.skipUnless(HAVE_AV, "PyAV not installed")
class UsbEncTests(unittest.TestCase):
    def test_jpeg_to_h264_and_live_level_change(self):
        from pistreamer import adapt, cameras, h264
        with tempfile.TemporaryDirectory() as d:
            path = os.path.join(d, "pic.jpg")
            make_jpeg(path)
            cam = cameras.create({"role": "main", "kind": "usbenc", "source": "jpegfile", "test_image": path, "width": 640, "height": 480,
                                  "capture_width": 640, "capture_height": 480, "fps": 30, "bitrate": 1_000_000}, log=lambda t: None)
            got, lock = [], threading.Lock()

            def on_au(au):
                with lock:
                    got.append((time.monotonic(), au))
            cam.start(on_au)
            try:
                time.sleep(2.0)
                with lock:
                    first = list(got)
                self.assertGreater(len(first), 25, "about 30 pictures per second")
                self.assertLess(sum(1 for _, a in first if a.key), len(first) // 4, "key frames only now and then (a JPEG is an intra picture, the encoder must not copy that)")
                nals = h264.split_nals(first[0][1].data)
                self.assertTrue(first[0][1].key)
                self.assertEqual([h264.nal_type(n) for n in nals[:2]], [7, 8], "SPS and PPS in front of the key frame")
                sps1 = nals[0]
                ladder = cam.profiles()
                self.assertEqual(ladder[0].width, 640, "the ladder never goes above what the camera delivers")
                low = adapt.Level("240p15", 320, 240, 15, 150_000)
                cam.set_profile(low)
                with lock:
                    got.clear()
                time.sleep(2.0)
                with lock:
                    after = list(got)
                keys = [a for _, a in after if a.key]
                self.assertTrue(keys, "a key frame after the change")
                sps2 = h264.split_nals(keys[0].data)[0]
                self.assertNotEqual(sps1, sps2, "a new SPS: the size changed")
                rate = len(after) / 2.0
                self.assertLess(rate, 20, "the frame rate follows the level (%.1f per second)" % rate)
                self.assertGreater(rate, 8)
            finally:
                cam.stop()

    def test_profiles_follow_the_capture_size(self):
        from pistreamer import cameras
        cam = cameras.create({"role": "main", "kind": "usbenc", "source": "jpegfile", "test_image": "x", "width": 1280, "height": 720,
                              "capture_width": 1280, "capture_height": 720, "fps": 30}, log=lambda t: None)
        self.assertEqual(cam.profiles()[0].name, "720p30")
        rear = cameras.create({"role": "rear", "kind": "usbenc", "source": "jpegfile", "test_image": "x", "width": 320, "height": 240, "fps": 15},
                              log=lambda t: None)
        self.assertEqual(rear.profiles()[0].name, "240p15")


class X264ParamsTests(unittest.TestCase):
    def test_intra_refresh_is_the_default_with_a_one_frame_buffer(self):
        from pistreamer import cameras
        p = cameras.x264_params(30, 2_000_000, {})
        self.assertIn("intra-refresh=1", p)
        self.assertIn("vbv-bufsize=66", p)     # 2000 kbit / 30 fps
        self.assertIn("keyint=30", p)

    def test_key_frame_mode_gets_a_real_buffer_and_a_long_interval(self):
        from pistreamer import cameras
        p = cameras.x264_params(30, 2_000_000, {"intra_refresh": False})
        self.assertNotIn("intra-refresh", p)
        self.assertIn("vbv-bufsize=500", p)    # 250 ms of 2000 kbit/s
        self.assertIn("keyint=150", p)         # 5 s
        self.assertIn("vbv-bufsize=300", cameras.x264_params(30, 2_000_000, {"intra_refresh": False, "vbv_ms": 150}))


if __name__ == "__main__":
    unittest.main()
