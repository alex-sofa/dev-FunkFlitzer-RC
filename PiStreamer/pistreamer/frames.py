"""Frame hand-over between capture and network, UDP fragmenting, JPEG splitting."""
import struct
import threading

UDP_FRAG = 1400   # payload bytes per datagram (as ESPPilot): 12 bytes header + 1400 stays below the Ethernet / Wi-Fi MTU
MAX_FRAGS = 255   # fragment count is one byte: 255 * 1400 = 357 KB per frame


class LatestFrame:
    """One slot, newest wins. The capture thread never waits for the network, and a slow network never builds a queue
    (a queue is delay): a frame that is still in the slot when the next one arrives is dropped (counted in `overwritten`)."""

    def __init__(self):
        self._cv = threading.Condition()
        self._item = None
        self.overwritten = 0
        self.captured = 0

    def put(self, data, t_capture):
        with self._cv:
            if self._item is not None:
                self.overwritten += 1
            self._item = (data, t_capture)
            self.captured += 1
            self._cv.notify()

    def get(self, timeout):
        with self._cv:
            if self._item is None:
                self._cv.wait(timeout)
            item, self._item = self._item, None
            return item


def fragments(key, frame_id, jpeg):
    """Datagrams for one JPEG: key (8) | frame id (u16 BE) | fragment index (u8) | fragment count (u8) | up to 1400 bytes.
    Returns None when the frame needs more than 255 fragments (it is skipped)."""
    count = (len(jpeg) + UDP_FRAG - 1) // UDP_FRAG
    if count == 0 or count > MAX_FRAGS:
        return None
    out = []
    for i in range(count):
        head = key + struct.pack(">HBB", frame_id & 0xFFFF, i, count)
        out.append(head + jpeg[i * UDP_FRAG:(i + 1) * UDP_FRAG])
    return out


class JpegSplitter:
    """Cuts a byte stream of concatenated JPEGs into pictures (SOI ff d8 ... EOI ff d9). Inside the entropy-coded data an ff is always
    followed by 00 or a restart marker, so the first ff d9 after the start is the end of that picture."""

    def __init__(self, max_buffer=8 << 20):
        self.buf = bytearray()
        self.max_buffer = max_buffer

    def feed(self, data):
        self.buf += data
        out = []
        while True:
            s = self.buf.find(b"\xff\xd8")
            if s < 0:
                keep = 1 if self.buf.endswith(b"\xff") else 0
                del self.buf[:len(self.buf) - keep]
                break
            if s > 0:
                del self.buf[:s]
            e = self.buf.find(b"\xff\xd9", 2)
            if e < 0:
                if len(self.buf) > self.max_buffer:
                    self.buf.clear()
                break
            out.append(bytes(self.buf[:e + 2]))
            del self.buf[:e + 2]
        return out
