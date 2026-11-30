"""Control frames from the Cockpit (6 bytes: A5 | seq | steer i8 | throttle i8 | flags | crc8) and the safety rules of the car:
arm only after a disarmed frame and with the throttle at neutral, and a failsafe that stops everything when the frames stop.
Same behaviour as ESPPilot/src/main.cpp (onCommand, failsafe) and Shared/protocol/PROTOCOL.md; reference vectors in Shared/protocol/vectors.txt."""
import time

SYNC = 0xA5
FRAME_LEN = 6
FLAG_ARM = 0x01
FLAG_LIGHTS = 0x02


def crc8(data):
    crc = 0
    for byte in data:
        crc ^= byte
        for _ in range(8):
            crc = ((crc << 1) ^ 0x07) & 0xFF if crc & 0x80 else (crc << 1) & 0xFF
    return crc


def encode(seq, steer, throttle, flags):
    f = bytes([SYNC, seq & 0xFF, max(-100, min(100, steer)) & 0xFF, max(-100, min(100, throttle)) & 0xFF, flags & 0xFF])
    return f + bytes([crc8(f)])


def _s8(b):
    return b - 256 if b > 127 else b


def _clamp100(v):
    return max(-100, min(100, v))


class Parser:
    """Byte stream in, commands out; tolerant of garbage and lost bytes (resynchronises on the next A5 with a valid CRC)."""

    def __init__(self):
        self.buf = bytearray()
        self.dropped = 0

    def feed(self, data):
        self.buf += data
        out = []
        while True:
            while self.buf and self.buf[0] != SYNC:
                del self.buf[0]
                self.dropped += 1
            if len(self.buf) < FRAME_LEN:
                break
            if crc8(self.buf[:FRAME_LEN - 1]) == self.buf[FRAME_LEN - 1]:
                out.append((self.buf[1], _clamp100(_s8(self.buf[2])), _clamp100(_s8(self.buf[3])), self.buf[4]))
                del self.buf[:FRAME_LEN]
            else:
                del self.buf[0]   # this A5 was a false start
                self.dropped += 1
        return out


class Controller:
    """Arming, failsafe and the hand-over to the drive output (see outputs.py: write(steer, throttle), neutral(), set_lights(on))."""

    def __init__(self, output, failsafe_ms=250, arm_max_throttle=5, clock=time.monotonic):
        self.out = output
        self.failsafe_s = failsafe_ms / 1000.0
        self.arm_max = arm_max_throttle
        self.clock = clock
        self.armed = False
        self.need_disarmed = True   # after a stop, ARM is only accepted again after a frame without ARM
        self.failsafe = True        # nothing received yet
        self.last = clock()
        self.frames = 0
        self.steer = 0
        self.throttle = 0
        self.lights = False

    def safe_stop(self):
        self.armed = False
        self.need_disarmed = True
        self.steer = self.throttle = 0
        self.out.neutral()
        self.lights = False
        self.out.set_lights(False)

    def link_lost(self):
        """The relay connection is gone: control only arrives through it, so nothing may stay commanded."""
        self.failsafe = True
        self.safe_stop()

    def on_command(self, seq, steer, throttle, flags):
        self.last = self.clock()
        self.failsafe = False
        self.frames += 1
        self.lights = bool(flags & FLAG_LIGHTS)
        self.out.set_lights(self.lights)   # lights do not depend on arming
        if not (flags & FLAG_ARM):
            self.need_disarmed = False
            self.armed = False
            self.steer = self.throttle = 0
            self.out.neutral()
            return
        if not self.armed:
            if not self.need_disarmed and abs(throttle) <= self.arm_max:
                self.armed = True
            else:
                self.steer = self.throttle = 0
                self.out.neutral()
                return
        self.steer, self.throttle = steer, throttle
        self.out.write(steer, throttle)

    def tick(self):
        """Call often (at least every 50 ms): the failsafe."""
        if not self.failsafe and self.clock() - self.last > self.failsafe_s:
            self.failsafe = True
            self.safe_stop()
