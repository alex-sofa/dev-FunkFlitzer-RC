"""Tests that run on any machine (no camera, no GPIO):   python -m unittest discover -s tests -v   (from the PiStreamer folder)"""
import ctypes
import os
import sys
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

from pistreamer import config, control, frames, outputs, v4l2, wsclient  # noqa: E402

VECTORS = os.path.join(os.path.dirname(__file__), "..", "..", "Shared", "protocol", "vectors.txt")


class ControlFrameTests(unittest.TestCase):
    @unittest.skipUnless(os.path.exists(VECTORS), "Shared/protocol/vectors.txt is not next to this folder (a copy of PiStreamer on its own)")
    def test_reference_vectors(self):
        n = 0
        with open(VECTORS) as f:
            for line in f:
                line = line.strip()
                if not line or line.startswith("#"):
                    continue
                left, right = line.split(":")
                seq, steer, thr, flags = [int(x) for x in left.split()]
                want = bytes.fromhex(right.replace(" ", ""))
                self.assertEqual(control.encode(seq, steer, thr, flags), want, line)
                self.assertEqual(control.Parser().feed(want), [(seq, steer, thr, flags)], line)
                n += 1
        self.assertGreaterEqual(n, 5)

    def test_parser_resynchronises(self):
        good = control.encode(3, 10, -20, 1)
        p = control.Parser()
        junk = b"\x00\xa5\xa5\x01\x02"   # garbage including false sync bytes
        got = p.feed(junk + good + good[:3])
        self.assertEqual(got, [(3, 10, -20, 1)])
        self.assertEqual(p.feed(good[3:]), [(3, 10, -20, 1)])   # a frame split over two reads
        bad = bytearray(good)
        bad[5] ^= 0xFF
        self.assertEqual(control.Parser().feed(bytes(bad)), [])


class FakeClock:
    def __init__(self):
        self.t = 100.0

    def __call__(self):
        return self.t


class ControllerTests(unittest.TestCase):
    def setUp(self):
        self.out = outputs.NullOutput()
        self.clock = FakeClock()
        self.ctl = control.Controller(self.out, failsafe_ms=250, arm_max_throttle=5, clock=self.clock)

    def cmd(self, steer, thr, flags):
        self.ctl.on_command(0, steer, thr, flags)

    def test_arming_rules(self):
        self.cmd(0, 0, control.FLAG_ARM)
        self.assertFalse(self.ctl.armed, "ARM before any disarmed frame is refused")
        self.cmd(0, 0, 0)
        self.cmd(0, 50, control.FLAG_ARM)
        self.assertFalse(self.ctl.armed, "ARM with the throttle away from neutral is refused")
        self.cmd(0, 3, control.FLAG_ARM)
        self.assertTrue(self.ctl.armed)
        self.cmd(20, 60, control.FLAG_ARM)
        self.assertEqual(self.out.last, (20, 60))
        self.cmd(20, 60, 0)
        self.assertFalse(self.ctl.armed)
        self.assertEqual(self.out.last, (0, 0))

    def test_failsafe_stops_and_needs_a_new_disarmed_frame(self):
        self.cmd(0, 0, 0)
        self.cmd(0, 0, control.FLAG_ARM)
        self.cmd(10, 40, control.FLAG_ARM | control.FLAG_LIGHTS)
        self.assertTrue(self.ctl.armed and self.out.lights)
        self.clock.t += 0.2
        self.ctl.tick()
        self.assertTrue(self.ctl.armed, "within the failsafe time nothing happens")
        self.clock.t += 0.1
        self.ctl.tick()
        self.assertFalse(self.ctl.armed)
        self.assertTrue(self.ctl.failsafe)
        self.assertEqual(self.out.last, (0, 0))
        self.assertFalse(self.out.lights, "lights off in the failsafe")
        self.cmd(0, 0, control.FLAG_ARM)
        self.assertFalse(self.ctl.armed, "after a stop, ARM needs a frame without ARM first")

    def test_link_lost_stops(self):
        self.cmd(0, 0, 0)
        self.cmd(0, 0, control.FLAG_ARM)
        self.cmd(5, 30, control.FLAG_ARM)
        self.ctl.link_lost()
        self.assertFalse(self.ctl.armed)
        self.assertEqual(self.out.last, (0, 0))


class MappingTests(unittest.TestCase):
    def test_from_percent(self):
        f = outputs.from_percent
        self.assertEqual(f(0, 3, 50, 100, False), outputs.Motor(0, 0))
        self.assertEqual(f(3, 3, 50, 100, False), outputs.Motor(0, 0), "the dead zone itself is off")
        self.assertEqual(f(4, 3, 50, 100, False), outputs.Motor(1, 50))
        self.assertEqual(f(100, 3, 50, 100, False), outputs.Motor(1, 100))
        self.assertEqual(f(-100, 3, 50, 100, False), outputs.Motor(-1, 100))
        self.assertEqual(f(100, 3, 50, 100, True), outputs.Motor(-1, 100), "inverted")
        mid = f(50, 3, 50, 100, False).duty
        self.assertTrue(50 < mid < 100)

    def test_steer_filter(self):
        flt = outputs.SteerFilter(5, 20)
        self.assertEqual([flt(x) for x in (0, 30, 60, 100)], [0, 30, 60, 100])
        self.assertEqual(flt(90), 100, "a small fall keeps the held value")
        self.assertEqual(flt(60), 0, "a fall of more than 20 % releases at once")
        self.assertEqual(flt(80), 0, "and stays released until the dead zone")
        self.assertEqual(flt(0), 0)
        self.assertEqual(flt(40), 40, "a new deflection works again")
        self.assertEqual(flt(-40), -40, "the other side starts a new deflection")


class FakeGpio:
    def __init__(self):
        self.pwm_calls = {}
        self.outs = {}
        self.released = set()
        self.closed = False

    def pwm(self, pin, hz, duty):
        self.pwm_calls[pin] = (hz, duty)

    def out(self, pin, level=0):
        self.outs[pin] = level
        self.released.discard(pin)

    def release(self, pin):
        self.released.add(pin)

    def servo(self, pin, us):
        self.pwm_calls[pin] = ("servo", us)

    def close(self):
        self.closed = True


class FakePwm:
    def __init__(self, chip, channel, hz):
        self.chip, self.channel, self.hz = chip, channel, hz
        self.duty, self.on, self.history = 0, False, []

    def set(self, duty):
        self.duty, self.on = duty, True
        self.history.append("set")

    def off(self):
        self.on = False
        self.history.append("off")

    def is_off(self):
        return not self.on


class FakeMux:
    def __init__(self):
        self.state, self.log, self.closed = {}, [], False

    def low(self, pin):
        self.state[pin] = "low"
        self.log.append(("low", pin))

    def route(self, pin):
        self.state[pin] = "pwm"
        self.log.append(("route", pin))

    def close(self):
        self.closed = True


class OutputTests(unittest.TestCase):
    def test_hbridge_pins(self):
        cfg = config.load()["drive"]
        g = FakeGpio()
        o = outputs.HBridgeOutput(g, cfg)
        self.assertEqual(g.pwm_calls[cfg["drive_ina"]][1], 0)
        o.write(0, 100)   # full forward: PWM on input A, input B low
        hz = outputs.SOFT_PWM_MAX_HZ   # the default 20 kHz is for the hardware PWM: software PWM is capped
        self.assertEqual(g.pwm_calls[cfg["drive_ina"]], (hz, 100))
        self.assertEqual(g.pwm_calls[cfg["drive_inb"]][1], 0)
        o.write(0, -100)
        self.assertEqual(g.pwm_calls[cfg["drive_inb"]], (hz, 100))
        self.assertEqual(g.pwm_calls[cfg["drive_ina"]][1], 0)
        o.write(100, 0)
        self.assertEqual(g.pwm_calls[cfg["steer_ina"]][1], 100)
        o.neutral()
        for pin in (cfg["drive_ina"], cfg["drive_inb"], cfg["steer_ina"], cfg["steer_inb"]):
            self.assertEqual(g.pwm_calls[pin][1], 0)
        o.set_lights(True)
        self.assertEqual(g.outs[cfg["led_pins"][0]], 0, "active low: pulled low = on")
        o.set_lights(False)
        self.assertIn(cfg["led_pins"][0], g.released, "off = open pin")
        o.close()
        self.assertTrue(g.closed)

    def _hw(self, **over):
        cfg = dict(config.load()["drive"], **over)
        g, made, mux = FakeGpio(), {}, FakeMux()

        def factory(chip, channel, hz):
            made[channel] = FakePwm(chip, channel, hz)
            return made[channel]

        return cfg, g, made, mux, outputs.HBridgeHwOutput(g, cfg, factory, lambda: mux)

    def test_hardware_pwm_forward_reverse_and_off(self):
        cfg, g, made, mux, o = self._hw()
        self.assertEqual(cfg["pwm_hz"], 20000)
        drive, steer = made[0], made[1]
        da, db = cfg["drive_ina"], cfg["drive_inb"]
        self.assertEqual((drive.hz, steer.hz, drive.chip), (20000, 20000, 0))
        self.assertTrue(drive.is_off() and steer.is_off())
        self.assertEqual({mux.state[p] for p in (da, db, cfg["steer_ina"], cfg["steer_inb"])}, {"low"}, "all four inputs low at the start")
        o.write(0, 100)   # full forward: PWM on input A, input B low
        self.assertEqual((mux.state[da], mux.state[db], drive.duty, drive.on), ("pwm", "low", 100, True))
        o.write(0, 54)    # 54 % command -> duty 50 + (54 - 3) * 50 / 97 = 76
        self.assertEqual(drive.duty, 76)
        self.assertEqual(drive.history[-2:], ["set", "set"], "no switching off in between within one direction")
        o.write(0, -54)   # reverse: PWM on input B, input A low; the same duty (no inversion)
        self.assertEqual((mux.state[da], mux.state[db], drive.duty), ("low", "pwm", 76))
        # the PWM was off while the signal moved from one pin to the other, and the old pin went low before the new one was connected
        moves = [e for e in mux.log if e[1] in (da, db)][-2:]
        self.assertEqual(moves, [("low", da), ("route", db)])
        o.write(0, 100)
        self.assertEqual((mux.state[da], mux.state[db], drive.duty), ("pwm", "low", 100))
        o.write(0, 0)
        self.assertTrue(drive.is_off())
        self.assertEqual((mux.state[da], mux.state[db]), ("low", "low"))
        o.write(100, 0)   # steering uses its own channel and pins; the drive motor is unaffected
        sa, sb = cfg["steer_ina"], cfg["steer_inb"]
        live = sb if cfg["steer_invert"] else sa
        self.assertEqual((mux.state[live], steer.duty, steer.on), ("pwm", 100, True))
        self.assertTrue(drive.is_off())
        o.write(100, 100)
        o.neutral()
        self.assertTrue(drive.is_off() and steer.is_off())
        self.assertEqual({mux.state[p] for p in (da, db, sa, sb)}, {"low"})
        o.close()
        self.assertTrue(g.closed and mux.closed)

    def test_hardware_pwm_pins_must_belong_to_their_channel(self):
        with self.assertRaises(ValueError):
            self._hw(drive_ina=12, drive_inb=13)   # GPIO13 is on channel 1
        with self.assertRaises(ValueError):
            self._hw(steer_ina=17)                 # not a PWM pin at all
        with self.assertRaises(ValueError):
            self._hw(drive_pwm_channel=1)          # pins 12 / 18 are channel 0

    def test_create_falls_back_to_software_pwm(self):
        cfg = dict(config.load()["drive"], mode="hbridge")
        msgs = []
        real = outputs.LgpioBackend, outputs.SysfsPwm, outputs.GpioMem
        try:
            outputs.LgpioBackend = lambda chip: FakeGpio()
            def missing(chip, channel, hz):
                raise OSError("no hardware PWM")
            outputs.SysfsPwm = missing
            outputs.GpioMem = lambda: FakeMux()
            o = outputs.create(cfg, log=msgs.append)
        finally:
            outputs.LgpioBackend, outputs.SysfsPwm, outputs.GpioMem = real
        self.assertIsInstance(o, outputs.HBridgeOutput)
        self.assertTrue(any("software PWM" in m for m in msgs))

    def test_sysfs_pwm_writes_the_kernel_files(self):
        import tempfile
        with tempfile.TemporaryDirectory() as root:
            ch = os.path.join(root, "pwmchip0", "pwm1")
            os.makedirs(ch)
            for name in ("enable", "duty_cycle", "period"):
                open(os.path.join(ch, name), "w").close()
            def read(n):
                with open(os.path.join(ch, n)) as f:
                    return f.read()
            p = outputs.SysfsPwm(0, 1, 20000, root=root)
            self.assertEqual(read("period"), "50000")
            self.assertEqual(read("enable"), "0")
            p.set(50)
            self.assertEqual((read("duty_cycle"), read("enable")), ("25000", "1"))
            p.set(100)
            self.assertEqual(read("duty_cycle"), "50000")
            p.set(250)   # clamped
            self.assertEqual(read("duty_cycle"), "50000")
            p.off()
            self.assertEqual(read("enable"), "0")
            with self.assertRaises(OSError):
                outputs.SysfsPwm(0, 0, 20000, root=root, wait_s=0.1)   # channel not exported and no kernel to export it
            with self.assertRaises(OSError):
                outputs.SysfsPwm(0, 0, 20000, root=os.path.join(root, "nothing"))

    def test_gpiomem_register_writes(self):
        import struct
        mem = outputs.GpioMem.__new__(outputs.GpioMem)   # no /dev/gpiomem here: a plain buffer stands in for the register block
        mem._struct, mem.m = struct, bytearray(4096)
        reg = lambda off: struct.unpack_from("<I", mem.m, off)[0]
        struct.pack_into("<I", mem.m, 4, 0xFFFFFFFF)     # GPFSEL1 (GPIO10..19) full of ones: neighbours must survive
        mem.route(18)                                    # GPIO18: ALT5 = 0b010 at bits 24..26
        self.assertEqual((reg(4) >> 24) & 7, 2)
        self.assertEqual(reg(4) | (7 << 24), 0xFFFFFFFF, "the other pins keep their function")
        mem.route(12)                                    # GPIO12: ALT0 = 0b100 at bits 6..8
        self.assertEqual((reg(4) >> 6) & 7, 4)
        mem.low(18)                                      # output (0b001), the level is cleared through GPCLR0 first
        self.assertEqual((reg(4) >> 24) & 7, 1)
        self.assertEqual(reg(0x28), 1 << 18)
        mem.route(13); mem.route(19)
        self.assertEqual(((reg(4) >> 9) & 7, (reg(4) >> 27) & 7), (4, 2))
        self.assertEqual(outputs.PWM_PINS, {12: (0, 4), 18: (0, 2), 13: (1, 4), 19: (1, 2)})

    def test_servo_pulses(self):
        cfg = config.load()["drive"]
        g = FakeGpio()
        o = outputs.ServoOutput(g, cfg)
        self.assertEqual(g.pwm_calls[cfg["esc_pin"]], ("servo", 1500))
        o.write(100, 100)
        self.assertEqual(g.pwm_calls[cfg["servo_pin"]], ("servo", 1900))
        self.assertEqual(g.pwm_calls[cfg["esc_pin"]], ("servo", 1750))
        o.write(-100, -100)
        self.assertEqual(g.pwm_calls[cfg["servo_pin"]], ("servo", 1100))
        self.assertEqual(g.pwm_calls[cfg["esc_pin"]], ("servo", 1250))


class FrameTests(unittest.TestCase):
    def test_fragments(self):
        key = bytes(range(8))
        jpeg = b"\xff\xd8" + os.urandom(3000) + b"\xff\xd9"
        parts = frames.fragments(key, 0x1234, jpeg)
        self.assertEqual(len(parts), 3)
        self.assertEqual(parts[1][:12], key + bytes([0x12, 0x34, 1, 3]))
        self.assertEqual(b"".join(p[12:] for p in parts), jpeg)
        self.assertIsNone(frames.fragments(key, 0, b"x" * (frames.UDP_FRAG * 256)), "more than 255 fragments: skipped")
        self.assertIsNone(frames.fragments(key, 0, b""))

    def test_splitter(self):
        a = b"\xff\xd8\xff\xe0" + b"\x01\x02" * 50 + b"\xff\x00" + b"\xff\xd9"
        b = b"\xff\xd8" + b"\x05" * 20 + b"\xff\xd9"
        stream = a + b + a
        sp = frames.JpegSplitter()
        got = []
        for i in range(0, len(stream), 7):   # arbitrary read sizes
            got += sp.feed(stream[i:i + 7])
        self.assertEqual(got, [a, b, a])
        sp = frames.JpegSplitter()
        self.assertEqual(sp.feed(b"junk" + a[:10]), [])
        self.assertEqual(sp.feed(a[10:]), [a], "garbage in front of a picture is skipped")

    def test_latest_frame_newest_wins(self):
        lf = frames.LatestFrame()
        lf.put(b"1", 1.0)
        lf.put(b"2", 2.0)
        self.assertEqual(lf.get(0.01), (b"2", 2.0))
        self.assertEqual(lf.overwritten, 1)
        self.assertIsNone(lf.get(0.01))


class WebSocketTests(unittest.TestCase):
    def test_accept_key_rfc_example(self):
        self.assertEqual(wsclient.accept_key("dGhlIHNhbXBsZSBub25jZQ=="), "s3pPLMBiTxaQ9kYGzzhZRbK+xOo=")

    def test_masked_frame_matches_rfc_example(self):   # RFC 6455 5.7: "Hello", masked
        mk = bytes([0x37, 0xFA, 0x21, 0x3D])
        self.assertEqual(wsclient.encode_frame(wsclient.OP_TEXT, b"Hello", mk), bytes.fromhex("818537fa213d7f9f4d5158"))

    def test_masking_roundtrip_and_lengths(self):
        for n in (0, 1, 125, 126, 300, 70000):
            payload = os.urandom(n)
            frame = wsclient.encode_frame(wsclient.OP_BIN, payload, b"\x01\x02\x03\x04")
            # unmask like a server would
            hdr = 2 + (0 if n < 126 else 2 if n < 65536 else 8)
            mk = frame[hdr:hdr + 4]
            body = bytes(b ^ mk[i % 4] for i, b in enumerate(frame[hdr + 4:]))
            self.assertEqual(body, payload)

    def test_parser_server_frames(self):
        def srv(op, payload, fin=True):
            n = len(payload)
            head = bytes([(0x80 if fin else 0) | op])
            head += bytes([n]) if n < 126 else bytes([126]) + n.to_bytes(2, "big")
            return head + payload
        p = wsclient.FrameParser()
        data = srv(wsclient.OP_TEXT, b'{"type":"joined"}') + srv(wsclient.OP_PING, b"x") + srv(wsclient.OP_BIN, b"a" * 200, fin=False) \
            + srv(wsclient.OP_CONT, b"b" * 100)
        got = []
        for i in range(0, len(data), 13):
            got += p.feed(data[i:i + 13])
        self.assertEqual(got, [(wsclient.OP_TEXT, b'{"type":"joined"}'), (wsclient.OP_PING, b"x"), (wsclient.OP_BIN, b"a" * 200 + b"b" * 100)])


class V4L2Tests(unittest.TestCase):
    @unittest.skipUnless(ctypes.sizeof(ctypes.c_void_p) == 8, "the reference numbers are those of a 64-bit kernel")
    def test_ioctl_numbers_64bit(self):
        self.assertEqual(v4l2.VIDIOC_S_FMT, 0xC0D05605)
        self.assertEqual(v4l2.VIDIOC_REQBUFS, 0xC0145608)
        self.assertEqual(v4l2.VIDIOC_QUERYBUF, 0xC0585609)
        self.assertEqual(v4l2.VIDIOC_QBUF, 0xC058560F)
        self.assertEqual(v4l2.VIDIOC_DQBUF, 0xC0585611)
        self.assertEqual(v4l2.VIDIOC_STREAMON, 0x40045612)
        self.assertEqual(v4l2.VIDIOC_STREAMOFF, 0x40045613)
        self.assertEqual(v4l2.VIDIOC_S_PARM, 0xC0CC5616)

    def test_capture_time_uses_the_driver_timestamp_only_when_plausible(self):
        now = 1000.0
        self.assertEqual(v4l2.capture_time(now, 999.98), 999.98, "a timestamp a little in the past is the camera's")
        self.assertEqual(v4l2.capture_time(now, 0.0), now, "zero: the driver gave none")
        self.assertEqual(v4l2.capture_time(now, 900.0), now, "far in the past: another clock")
        self.assertEqual(v4l2.capture_time(now, 1001.0), now, "in the future: another clock")

    def test_mjpeg_fourcc(self):
        self.assertEqual(v4l2.V4L2_PIX_FMT_MJPEG, 0x47504A4D)


if __name__ == "__main__":
    unittest.main()

