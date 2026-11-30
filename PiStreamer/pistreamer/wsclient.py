"""A small WebSocket client (RFC 6455), standard library only, so the Pi needs no extra packages.
Non-blocking style: poll(timeout) returns the messages that have arrived, so the caller can run its failsafe between polls."""
import base64
import hashlib
import os
import select
import socket
import ssl
import struct
import threading
import time

GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
OP_CONT, OP_TEXT, OP_BIN, OP_CLOSE, OP_PING, OP_PONG = 0x0, 0x1, 0x2, 0x8, 0x9, 0xA


def accept_key(key):
    return base64.b64encode(hashlib.sha1((key + GUID).encode()).digest()).decode()


def encode_frame(opcode, payload, mask_key=None):
    """One masked client frame (a client must mask)."""
    n = len(payload)
    head = bytes([0x80 | opcode])
    if n < 126:
        head += bytes([0x80 | n])
    elif n < 65536:
        head += bytes([0x80 | 126]) + struct.pack(">H", n)
    else:
        head += bytes([0x80 | 127]) + struct.pack(">Q", n)
    mk = mask_key if mask_key is not None else os.urandom(4)
    if n:
        stream = (mk * (n // 4 + 1))[:n]
        payload = (int.from_bytes(payload, "big") ^ int.from_bytes(stream, "big")).to_bytes(n, "big")
    return head + mk + payload


class FrameParser:
    """Collects bytes from the server, returns complete messages: (opcode, payload). Control frames come out as they are."""

    def __init__(self):
        self.buf = bytearray()
        self.msg_op = None
        self.msg = bytearray()

    def feed(self, data):
        self.buf += data
        out = []
        while True:
            b = self.buf
            if len(b) < 2:
                break
            fin, op = b[0] & 0x80, b[0] & 0x0F
            masked, n, pos = b[1] & 0x80, b[1] & 0x7F, 2
            if n == 126:
                if len(b) < 4:
                    break
                n, pos = struct.unpack(">H", b[2:4])[0], 4
            elif n == 127:
                if len(b) < 10:
                    break
                n, pos = struct.unpack(">Q", b[2:10])[0], 10
            if masked:
                pos += 4
            if len(b) < pos + n:
                break
            payload = bytes(b[pos:pos + n])   # servers do not mask; a masked frame is not expected
            del self.buf[:pos + n]
            if op >= 0x8:
                out.append((op, payload))
            else:
                if op != OP_CONT:
                    self.msg_op, self.msg = op, bytearray()
                self.msg += payload
                if fin and self.msg_op is not None:
                    out.append((self.msg_op, bytes(self.msg)))
                    self.msg_op, self.msg = None, bytearray()
        return out


class WebSocketClient:
    def __init__(self, host, port, path, tls=False, timeout=5.0):
        self.host, self.port, self.path, self.tls, self.timeout = host, port, path, tls, timeout
        self.sock = None
        self.parser = FrameParser()
        self._lock = threading.Lock()
        self.last_rx = time.monotonic()   # when anything (also a pong) last arrived: the idle check of the callers

    def connect(self):
        raw = socket.create_connection((self.host, self.port), self.timeout)
        raw.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
        if self.tls:
            raw = ssl.create_default_context().wrap_socket(raw, server_hostname=self.host)
        key = base64.b64encode(os.urandom(16)).decode()
        req = ("GET %s HTTP/1.1\r\nHost: %s:%d\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
               "Sec-WebSocket-Key: %s\r\nSec-WebSocket-Version: 13\r\n\r\n") % (self.path, self.host, self.port, key)
        raw.sendall(req.encode())
        resp = b""
        while b"\r\n\r\n" not in resp:
            chunk = raw.recv(4096)
            if not chunk:
                raise ConnectionError("the relay closed the connection during the handshake")
            resp += chunk
            if len(resp) > 16384:
                raise ConnectionError("handshake answer too long")
        head, _, rest = resp.partition(b"\r\n\r\n")
        lines = head.decode("latin-1").split("\r\n")
        if " 101 " not in lines[0] + " ":
            raise ConnectionError("the relay refused the WebSocket: " + lines[0])
        accept = [l.split(":", 1)[1].strip() for l in lines[1:] if l.lower().startswith("sec-websocket-accept:")]
        if not accept or accept[0] != accept_key(key):
            raise ConnectionError("wrong Sec-WebSocket-Accept")
        self.sock = raw
        self.last_rx = time.monotonic()
        self.parser.buf += rest   # frames that came with the handshake answer are parsed by the first poll()

    def _send(self, opcode, payload):
        with self._lock:
            self.sock.sendall(encode_frame(opcode, payload))

    def send_text(self, text):
        self._send(OP_TEXT, text.encode())

    def send_binary(self, data):
        self._send(OP_BIN, data)

    def send_ping(self):
        self._send(OP_PING, b"")

    def poll(self, timeout):
        """Messages that arrived within `timeout` seconds: a list of (opcode, payload) for text and binary messages. Pings are answered here.
        Raises ConnectionError when the connection is closed."""
        out = []
        pending = self.parser.feed(b"")   # frames already buffered from the handshake
        r = [] if pending else select.select([self.sock], [], [], timeout)[0]
        if r:
            try:
                data = self.sock.recv(65536)
            except (BlockingIOError, ssl.SSLWantReadError):
                data = None
            if data == b"":
                raise ConnectionError("the relay closed the connection")
            if data:
                self.last_rx = time.monotonic()
                pending = self.parser.feed(data)
        for op, payload in pending:
            if op == OP_PING:
                self._send(OP_PONG, payload)
            elif op == OP_CLOSE:
                raise ConnectionError("the relay closed the WebSocket")
            elif op in (OP_TEXT, OP_BIN):
                out.append((op, payload))
        return out

    def close(self):
        try:
            if self.sock:
                self.sock.close()
        except OSError:
            pass
        self.sock = None
