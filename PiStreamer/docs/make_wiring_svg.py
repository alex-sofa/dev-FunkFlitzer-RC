"""Draws pi4-wiring.svg: the Raspberry Pi 40-pin header with the PiStreamer wires, in the order of the ESP32-S3 wires.   python make_wiring_svg.py"""
import os
from xml.sax.saxutils import escape

# (physical pin, BCM or label, note) for the two header columns, as printed on a Pi held with pin 1 at the top left
ODD = [(1, "3V3", ""), (3, "GPIO2", "I2C SDA"), (5, "GPIO3", "I2C SCL"), (7, "GPIO4", ""), (9, "GND", ""), (11, "GPIO17", ""), (13, "GPIO27", ""), (15, "GPIO22", ""),
       (17, "3V3", ""), (19, "GPIO10", "SPI MOSI"), (21, "GPIO9", "SPI MISO"), (23, "GPIO11", "SPI SCLK"), (25, "GND", ""), (27, "GPIO0", "ID EEPROM"), (29, "GPIO5", ""),
       (31, "GPIO6", ""), (33, "GPIO13", "PWM1"), (35, "GPIO19", "PWM1"), (37, "GPIO26", ""), (39, "GND", "")]
EVEN = [(2, "5V", ""), (4, "5V", ""), (6, "GND", ""), (8, "GPIO14", "UART TX"), (10, "GPIO15", "UART RX"), (12, "GPIO18", "PWM0"), (14, "GND", ""), (16, "GPIO23", ""),
        (18, "GPIO24", ""), (20, "GND", ""), (22, "GPIO25", ""), (24, "GPIO8", "SPI CE0"), (26, "GPIO7", "SPI CE1"), (28, "GPIO1", "ID EEPROM"), (30, "GND", ""),
        (32, "GPIO12", "PWM0"), (34, "GND", ""), (36, "GPIO16", ""), (38, "GPIO20", ""), (40, "GPIO21", "")]

# the wires: physical pin -> (signal, goes to, part, colour)
WIRES = {
    12: ("DRIVE_INB (PWM channel 0)", "MX1919 INB1 + INB2 (pins 3 + 7, tied together)", "1 kohm in series, at the Pi end", "#c4321c"),
    32: ("DRIVE_INA (PWM channel 0)", "MX1919 INA1 + INA2 (pins 2 + 6, tied together)", "1 kohm in series, at the Pi end", "#e07b00"),
    33: ("STEER_INA (PWM channel 1)", "MX08L INA (pin 2)", "1 kohm in series, at the Pi end", "#1d8a3c"),
    35: ("STEER_INB (PWM channel 1)", "MX08L INB (pin 3)", "1 kohm in series, at the Pi end", "#1769e0"),
    36: ("LED_A", "LED cathode pad (low side)", "direct", "#a07800"),
    34: ("GND", "common GND (battery minus side, buck minus)", "", "#1b1f24"),
}
POWER = {2: "5 V from the buck converter (470 to 1000 uF across its output): powers the Pi", 6: "GND of the buck converter (any GND pin)"}

W, H = 1300, 1130
out = []
add = out.append


def text(x, y, s, size=12, fill="#1b1f24", anchor="start", bold=False):
    add('<text x="%d" y="%d" font-size="%s" fill="%s" text-anchor="%s" font-weight="%s">%s</text>' % (x, y, size, fill, anchor, "bold" if bold else "normal", escape(s)))


add('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 %d %d" width="%d" height="%d" font-family="Segoe UI, Arial, sans-serif">' % (W, H, W, H))
add('<rect width="%d" height="%d" fill="#ffffff"/>' % (W, H))
text(20, 30, "PiStreamer on a Raspberry Pi 4 (hardware PWM): the 40-pin header, wires in the order of the ESP32-S3 wires", 19, bold=True)
text(20, 52, "Hold the Pi so that the header is at the top edge and pin 1 (3V3, square pad) is at the top left; pins run 1, 3, 5 ... in the left column and 2, 4, 6 ... in the right column.", 12, "#667085")
text(20, 70, "Each motor uses BOTH pins of one hardware PWM channel (channel 0: GPIO12 + 18, channel 1: GPIO13 + 19): the 20 kHz signal is switched to input A for forward, to input B for reverse.", 12, "#667085")

X0, Y0, DY = 560, 120, 36
add('<rect x="%d" y="%d" width="160" height="%d" rx="10" fill="#e9f7ee" stroke="#1d8a3c" stroke-width="2"/>' % (X0, Y0 - 24, 20 * DY + 8))
text(X0 + 80, Y0 - 8, "Raspberry Pi 4 header", 12, bold=True, anchor="middle")
for i in range(20):
    y = Y0 + 12 + i * DY
    for col, (items, cx) in enumerate(((ODD, X0 + 38), (EVEN, X0 + 122))):
        pin, name, note = items[i]
        wire = WIRES.get(pin)
        power = pin in POWER
        fill = "#98a2b3"
        if name == "GND":
            fill = "#1b1f24"
        elif name in ("3V3", "5V"):
            fill = "#d0392b"
        elif wire:
            fill = wire[3]
        shape = '<rect x="%d" y="%d" width="14" height="14"' % (cx - 7, y - 7) if pin == 1 else '<circle cx="%d" cy="%d" r="7"' % (cx, y)
        add('%s fill="%s" stroke="#1b1f24" stroke-width="1"/>' % (shape, fill))
        text(cx, y + 4, str(pin), 9, "#ffffff" if fill != "#98a2b3" else "#1b1f24", "middle", True)
        label = name + (" (%s)" % note if note else "")
        if col == 0:
            text(X0 - 12, y + 4, label, 12.5, "#1b1f24" if (wire or name == "GND") else "#667085", "end", bool(wire))
        else:
            text(X0 + 172, y + 4, label, 12.5, "#1b1f24" if (power or wire or name == "GND") else "#667085", "start", power or bool(wire))
        if wire and col == 1:
            add('<path d="M%d %d L%d %d" stroke="%s" stroke-width="3" fill="none"/>' % (cx + 7, y, X0 + 166, y, wire[3]))
            add('<path d="M%d %d L%d %d" stroke="%s" stroke-width="3" fill="none"/>' % (X0 + 300, y, X0 + 450, y, wire[3]))
            text(X0 + 458, y + 4, wire[0], 12.5, wire[3], "start", True)
        elif wire:
            add('<path d="M%d %d L%d %d" stroke="%s" stroke-width="3" fill="none"/>' % (cx - 7, y, X0 - 6, y, wire[3]))
            add('<path d="M%d %d L%d %d" stroke="%s" stroke-width="3" fill="none"/>' % (X0 - 300, y, X0 - 150, y, wire[3]))
            text(X0 - 308, y + 4, wire[0], 12.5, wire[3], "end", True)

# the connection list under the drawing
ty = Y0 + 20 * DY + 60
text(20, ty, "Connections", 15, bold=True)
cols = (20, 130, 380, 850)
for x, h in zip(cols, ("Header pin", "Signal", "Goes to", "Part")):
    text(x, ty + 24, h, 12, "#667085", bold=True)
rows = [(pin, wire) for pin, wire in WIRES.items()]
bcm = {p: n for items in (ODD, EVEN) for p, n, _ in items}
for r, (pin, wire) in enumerate(rows):
    y = ty + 46 + r * 22
    add('<circle cx="%d" cy="%d" r="5" fill="%s"/>' % (cols[0] + 4, y - 4, wire[3]))
    text(cols[0] + 16, y, "%d  (%s)" % (pin, bcm[pin]), 12)
    text(cols[1], y, wire[0], 12, bold=True)
    text(cols[2], y, wire[1], 12)
    text(cols[3], y, wire[2], 12)
y = ty + 46 + len(rows) * 22
for pin, s in POWER.items():
    text(cols[0] + 16, y, "%d  (%s)" % (pin, bcm[pin] if pin != 6 else "GND"), 12)
    text(cols[1], y, "power", 12, bold=True)
    text(cols[2], y, s, 12)
    y += 22
y += 14
for line in (
    "The ESP32-S3 pads SHUNT_VOLTAGE and battery (analog) have no counterpart: the Pi has no analog input. Leave those two wires open (or add an ADS1115 on the I2C pins 3 / 5 later).",
    "All five signal pins are GPIO12 to GPIO19: low while the Pi boots, so no driver input is pulled high. The four PWM pins are the only header pins of the two hardware PWM channels, so they cannot be moved.",
    "Check each of the four motor pins (11, 12, 33, 35) with a meter before connecting the car board: about 0 V while the Pi is on. The Pi gives 3.3 V, the car logic ran at 3.0 V: the 1 kohm resistors protect both.",
):
    text(20, y, line, 11.5, "#667085")
    y += 18
add("</svg>")

path = os.path.join(os.path.dirname(os.path.abspath(__file__)), "pi4-wiring.svg")
with open(path, "w", encoding="utf-8", newline="\n") as f:
    f.write("\n".join(out) + "\n")
print("wrote", path)
