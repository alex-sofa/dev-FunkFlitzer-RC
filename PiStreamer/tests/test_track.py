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


@unittest.skipUnless(HAVE, "aiortc / PyAV not installed")
class WatchersTests(unittest.TestCase):
    """The relay's forwarder tells the car how many browsers watch: nobody = not sending (the car's Wi-Fi stays quiet)."""

    def make(self, sfu=True):
        from pistreamer import webrtc

        class Cam:
            role = "main"
            fps = 30
            frames = keyframes = 0
            requests = 0

            def request_keyframe(self):
                self.requests += 1

        class Ctl:
            stopped = 0

            def link_lost(self):
                self.stopped += 1
        cam, ctl = Cam(), Ctl()
        return webrtc.WebRtcSender([cam], ctl, lambda o: None, log=lambda t: None, sfu=sfu), cam, ctl

    def test_pause_and_resume(self):
        s, cam, ctl = self.make()
        self.assertFalse(s.paused(), "watchers unknown (no forwarder): never paused")
        s.set_watchers(0)
        self.assertTrue(s.paused())
        self.assertEqual(ctl.stopped, 1, "nobody watches: the car stops")
        s.set_watchers(2)
        self.assertFalse(s.paused())
        self.assertEqual(cam.requests, 1, "the first watcher makes the camera send a key frame")
        s.set_watchers(3)
        self.assertEqual(cam.requests, 1, "more watchers do not")

    def test_nothing_is_queued_while_paused(self):
        from pistreamer.cameras import AccessUnit

        async def go():
            s, cam, ctl = self.make()
            s.attach(asyncio.get_running_loop())
            s.pc = object()   # a connection exists
            s.set_watchers(0)
            s._push(cam, AccessUnit(b"\x00\x00\x00\x01\x65abc", True, time.monotonic()))
            paused_size = s.tracks[cam].q.qsize()
            s.set_watchers(1)
            s._push(cam, AccessUnit(b"\x00\x00\x00\x01\x65abc", True, time.monotonic()))
            return paused_size, s.tracks[cam].q.qsize()
        paused_size, live_size = asyncio.run(go())
        self.assertEqual(paused_size, 0)
        self.assertEqual(live_size, 1)

    def test_the_count_survives_peer_joined_but_not_a_lost_relay(self):
        async def go():
            s, cam, ctl = self.make()
            s.set_watchers(0)
            await s.peer_left(reset_watchers=False)
            kept = s.watchers
            await s.peer_left()
            return kept, s.watchers
        kept, after = asyncio.run(go())
        self.assertEqual(kept, 0)
        self.assertIsNone(after)


if __name__ == "__main__":
    unittest.main()