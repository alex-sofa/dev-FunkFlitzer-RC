"""The burned-in frame counter.   python -m unittest discover -s tests -v   (from the PiStreamer folder; needs PyAV, skipped otherwise)"""
import importlib.util
import os
import sys
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

from pistreamer import overlay  # noqa: E402

HAVE_AV = importlib.util.find_spec("av") is not None


class OverlayTextTests(unittest.TestCase):
    def test_text(self):
        s = overlay.text_for(123, 1_700_000_000.512, "720p30")
        self.assertTrue(s.startswith("#000123 "))
        self.assertTrue(s.endswith(".512 720p30"))
        self.assertTrue(all(c in overlay.FONT for c in s), "every character has a glyph: %r" % s)

    def test_rows_have_equal_length_and_scale(self):
        rows = overlay.render_rows("#0:1", 3)
        self.assertEqual(len(rows), 7)
        self.assertEqual({len(r) for r in rows}, {4 * 6 * 3})   # 4 characters x (5 dots + gap) x scale
        self.assertIn(overlay.FG, rows[0])
        self.assertIn(overlay.BG, rows[0])


@unittest.skipUnless(HAVE_AV, "PyAV not installed")
class OverlayDrawTests(unittest.TestCase):
    def frame(self, w, h):
        import av
        f = av.VideoFrame(w, h, "yuv420p")
        f.planes[0].update(bytes([100]) * (f.planes[0].line_size * h))
        return f

    def test_draws_into_the_corner_only(self):
        f = self.frame(1280, 720)
        self.assertTrue(overlay.draw(f, overlay.text_for(7, 1_700_000_000.0, "720p30")))
        ls = f.planes[0].line_size
        data = bytes(f.planes[0])
        self.assertIn(overlay.FG, data[:ls * 80], "text pixels in the top rows")
        self.assertEqual(set(data[ls * 300:ls * 720][:1280]), {100}, "the rest of the picture is untouched")
        right = bytes(data[ls * 20 + 700:ls * 20 + 1280])
        self.assertEqual(set(right), {100}, "right of the text is untouched")

    def test_changes_with_the_number(self):
        a, b = self.frame(640, 360), self.frame(640, 360)
        overlay.draw(a, overlay.text_for(1, 1_700_000_000.0))
        overlay.draw(b, overlay.text_for(2, 1_700_000_000.0))
        self.assertNotEqual(bytes(a.planes[0]), bytes(b.planes[0]))

    def test_small_frames_are_left_alone_not_overrun(self):
        f = self.frame(64, 48)
        self.assertFalse(overlay.draw(f, overlay.text_for(1, 1_700_000_000.0, "720p30")))
        self.assertEqual(set(bytes(f.planes[0])[:64]), {100})


if __name__ == "__main__":
    unittest.main()
