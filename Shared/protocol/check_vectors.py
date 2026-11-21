"""Checks vectors.txt against an independent implementation of the control frame (plain Python, no dependencies).

    python Shared/protocol/check_vectors.py

The same file is read by the browser test (AndroidPilot_Cockpit/test/test-control.js) and the phone test
(ControlFrameTest.kt), so all implementations agree with this one definition. The firmware (esp/src/protocol.h) uses
the same algorithm; compile it on a host or flash it and send a vector to check it against the same file.
"""
import pathlib
import sys

SYNC = 0xA5


def crc8(data: bytes) -> int:
    crc = 0
    for b in data:
        crc ^= b
        for _ in range(8):
            crc = ((crc << 1) ^ 0x07) & 0xFF if crc & 0x80 else (crc << 1) & 0xFF
    return crc


def encode(seq: int, steer: int, throttle: int, flags: int) -> bytes:
    clamp = lambda v: max(-100, min(100, v))
    body = bytes([SYNC, seq & 0xFF, clamp(steer) & 0xFF, clamp(throttle) & 0xFF, flags & 0xFF])
    return body + bytes([crc8(body)])


def read_vectors(path: pathlib.Path):
    for line in path.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line or line.startswith("#"):
            continue
        args, expected = line.split(":")
        yield [int(x) for x in args.split()], bytes(int(x, 16) for x in expected.split())


if __name__ == "__main__":
    path = pathlib.Path(__file__).with_name("vectors.txt")
    bad = 0
    n = 0
    for args, expected in read_vectors(path):
        n += 1
        got = encode(*args)
        if got != expected:
            bad += 1
            print("MISMATCH", args, "expected", expected.hex(" "), "got", got.hex(" "))
    print(f"{n - bad} of {n} vectors match")
    sys.exit(1 if bad else 0)
