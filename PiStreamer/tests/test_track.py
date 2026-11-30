"""The pass-through track: timestamps of the pictures and the queue policy.   python -m unittest discover -s tests -v   (needs aiortc, PyAV: skipped otherwise)"""
import asyncio
import importlib.util
import os
import sys
import time
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

HAVE = importlib.util.find_spec("aiortc") is not None and importlib.util.find_spec("av") is not None


@unittest.skipUnless(HAVE, "aiortc / PyAV not installed")
class TrackTests(unittest.TestCase):
    def run_async(self, coro):
        return asyncio.run(coro)

    def au(self, t, key=True):
        from pistreamer.cameras import AccessUnit
        return AccessUnit(b"\x00\x00\x00\x01\x65abc", key, t)

    def test_good_timestamps_pass_through_increasing(self):
        from pistreamer import webrtc

        async def go():
            tr = webrtc.PassthroughTrack("main")
            now = time.monotonic()
            for i in range(3):
                tr.push(self.au(now - 0.1 + i * 0.033, key=(i == 0)))
            return [(await tr.recv()).pts for _ in range(3)], tr.clock_fixed
        pts, fixed = self.run_async(go())
        self.assertEqual(fixed, 0)
        self.assertTrue(pts[0] < pts[1] < pts[2])

    def test_zero_timestamps_do_not_make_every_picture_the_same(self):
        from pistreamer import webrtc

        async def go():
            tr = webrtc.PassthroughTrack("main")
            for i in range(4):
                tr.push(self.au(0.0, key=(i == 0)))   # a driver that gives no capture time
            return [(await tr.recv()).pts for _ in range(4)], tr.clock_fixed
        pts, fixed = self.run_async(go())
        self.assertEqual(fixed, 4, "all four were replaced by the current time")
        self.assertEqual(len(set(pts)), 4, "every picture has its own RTP timestamp")
        self.assertEqual(pts, sorted(pts))

    def test_equal_timestamps_are_made_strictly_increasing(self):
        from pistreamer import webrtc

        async def go():
            tr = webrtc.PassthroughTrack("main")
            now = time.monotonic()
            for i in range(3):
                tr.push(self.au(now, key=(i == 0)))
            return [(await tr.recv()).pts for _ in range(3)]
        pts = self.run_async(go())
        self.assertEqual(len(set(pts)), 3)

    def test_delta_pictures_wait_for_a_key_frame(self):
        from pistreamer import webrtc
        tr = webrtc.PassthroughTrack("main")
        tr.push(self.au(1.0, key=False))
        self.assertEqual(tr.q.qsize(), 0)
        self.assertEqual(tr.dropped, 1)


if __name__ == "__main__":
    unittest.main()