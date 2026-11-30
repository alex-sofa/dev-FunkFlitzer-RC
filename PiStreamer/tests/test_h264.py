"""H.264 helpers and the camera-to-track hand-over policy.   python -m unittest discover -s tests -v   (from the PiStreamer folder)"""
import os
import sys
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

from pistreamer import h264  # noqa: E402

SPS = bytes([0x67, 0x42, 0xC0, 0x1F, 0xAA])
PPS = bytes([0x68, 0xCE, 0x3C, 0x80])
IDR = bytes([0x65, 0x88, 0x84, 0x00, 0x10])
P = bytes([0x41, 0x9A, 0x01, 0x02])


class H264Tests(unittest.TestCase):
    def test_split_and_join(self):
        au = b"\x00\x00\x00\x01" + SPS + b"\x00\x00\x00\x01" + PPS + b"\x00\x00\x01" + IDR
        nals = h264.split_nals(au)
        self.assertEqual(nals, [SPS, PPS, IDR])
        self.assertEqual(h264.split_nals(h264.join_nals(nals)), nals)
        self.assertEqual([h264.nal_type(n) for n in nals], [7, 8, 5])
        self.assertTrue(h264.is_key(nals))
        self.assertFalse(h264.is_key([P]))

    def test_trailing_zero_bytes_of_a_nal_are_kept_when_it_is_the_last(self):
        nal = bytes([0x41, 0x01, 0x00])   # a NAL may end in 00 only with trailing_zero_8bits: the last one is not cut
        self.assertEqual(h264.split_nals(b"\x00\x00\x00\x01" + nal), [nal])

    def test_profile_info(self):
        self.assertEqual(h264.profile_info(SPS), (0x42, 0xC0, 0x1F))

    def test_header_cache_prepends_sps_pps_to_key_frames_only(self):
        hc = h264.HeaderCache()
        first, key = hc.process(h264.join_nals([SPS, PPS, IDR]))
        self.assertTrue(key)
        self.assertTrue(hc.ready())
        self.assertEqual(h264.split_nals(first), [SPS, PPS, IDR])
        delta, key = hc.process(h264.join_nals([P]))
        self.assertFalse(key)
        self.assertEqual(h264.split_nals(delta), [P])
        bare, key = hc.process(h264.join_nals([IDR]))   # an IDR without headers gets them
        self.assertTrue(key)
        self.assertEqual(h264.split_nals(bare), [SPS, PPS, IDR])

    def test_header_cache_without_headers_yet(self):
        hc = h264.HeaderCache()
        out, key = hc.process(h264.join_nals([IDR]))
        self.assertTrue(key)
        self.assertEqual(h264.split_nals(out), [IDR])
        self.assertFalse(hc.ready())


if __name__ == "__main__":
    unittest.main()
