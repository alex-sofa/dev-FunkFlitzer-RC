"""A frame counter burned into the picture: frame number, capture time (wall clock, milliseconds) and quality level.

It makes frame drops and stutter visible at a glance (a counter that jumps or stands still), and the clock lets you judge the delay of the whole chain:
hold a clock with milliseconds next to the screen, or compare with the PC's clock (both NTP synchronised). Pure Python, no font library: a 5x7 pixel font
drawn into the luma plane of the YUV frame, before it is encoded. Only for cameras whose pictures the Pi encodes itself (usbenc, test): a camera
that delivers finished H.264 (usb with its own encoder, csi) cannot be drawn on without decoding."""

FONT = {
    "0": ("01110", "10001", "10011", "10101", "11001", "10001", "01110"),
    "1": ("00100", "01100", "00100", "00100", "00100", "00100", "01110"),
    "2": ("01110", "10001", "00001", "00010", "00100", "01000", "11111"),
    "3": ("11110", "00001", "00001", "01110", "00001", "00001", "11110"),
    "4": ("00010", "00110", "01010", "10010", "11111", "00010", "00010"),
    "5": ("11111", "10000", "11110", "00001", "00001", "10001", "01110"),
    "6": ("00110", "01000", "10000", "11110", "10001", "10001", "01110"),
    "7": ("11111", "00001", "00010", "00100", "01000", "01000", "01000"),
    "8": ("01110", "10001", "10001", "01110", "10001", "10001", "01110"),
    "9": ("01110", "10001", "10001", "01111", "00001", "00010", "01100"),
    "#": ("01010", "01010", "11111", "01010", "11111", "01010", "01010"),
    ":": ("00000", "00100", "00100", "00000", "00100", "00100", "00000"),
    ".": ("00000", "00000", "00000", "00000", "00000", "01100", "01100"),
    "p": ("00000", "00000", "11110", "10001", "11110", "10000", "10000"),
    " ": ("00000", "00000", "00000", "00000", "00000", "00000", "00000"),
}
FG, BG = 235, 16   # luma: white on black


def text_for(n, wall_time, level_name=""):
    """e.g. '#000123 14:03:07.512 720p30'"""
    import time
    t = time.localtime(wall_time)
    ms = int((wall_time % 1) * 1000)
    s = "#%06d %02d:%02d:%02d.%03d" % (n % 1000000, t.tm_hour, t.tm_min, t.tm_sec, ms)
    return s + (" " + level_name if level_name else "")


def render_rows(text, scale):
    """The pixel rows of the text as bytes (one bytes object per font row, each already `scale` pixels wide per dot, one dot of space between characters)."""
    rows = []
    for r in range(7):
        line = bytearray()
        for ch in text:
            glyph = FONT.get(ch, FONT[" "])
            for bit in glyph[r]:
                line += bytes([FG if bit == "1" else BG]) * scale
            line += bytes([BG]) * scale   # the gap
        rows.append(bytes(line))
    return rows


def draw(frame, text):
    """Draws `text` into the top left corner of a PyAV yuv420p / yuvj420p frame (the luma plane). Returns False when the frame is too small."""
    w, h = frame.width, frame.height
    for scale in sorted({max(1, h // 240), 1}, reverse=True):   # 720 lines: 3 pixels per dot; 1 when the text would not fit
        rows = render_rows(text, scale)
        tw, th, pad = len(rows[0]), 7 * scale, 3 * scale   # pad: a dark frame around the text keeps it readable on any picture
        margin = pad + 2
        if tw + 2 * margin <= w and th + 2 * margin <= h:
            break
    else:
        return False
    plane = frame.planes[0]
    ls = plane.line_size
    mv = memoryview(plane)
    x0, y0 = margin, margin
    box = bytes([BG]) * (tw + 2 * pad)
    for y in range(y0 - pad, y0 + th + pad):
        o = y * ls + x0 - pad
        mv[o:o + len(box)] = box
    for r, rowbytes in enumerate(rows):
        for k in range(scale):
            o = (y0 + r * scale + k) * ls + x0
            mv[o:o + tw] = rowbytes
    return True
