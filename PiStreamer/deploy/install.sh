#!/usr/bin/env bash
# Installs PiStreamer on Raspberry Pi OS (Bookworm, Python 3.11+) as a service.   Run from the PiStreamer folder:   sudo bash deploy/install.sh
set -euo pipefail

if [ "$(id -u)" -ne 0 ]; then echo "run with sudo"; exit 1; fi
USER_NAME="${SUDO_USER:-pi}"

apt-get update
apt-get install -y python3 python3-venv python3-lgpio v4l-utils
# The CSI camera stack comes from Raspberry Pi OS; plain Debian does not have it (a USB camera works without it)
apt-get install -y python3-picamera2 || echo "NOTE: python3-picamera2 is not available here: CSI cameras (kind = csi) cannot be used on this system"

install -d -o "$USER_NAME" /opt/pistreamer
cp -r pistreamer /opt/pistreamer/
[ -f /opt/pistreamer/config.toml ] || cp config.example.toml /opt/pistreamer/config.toml
# a virtual environment that still sees the system packages (lgpio, picamera2 come from apt); aiortc and PyAV (libx264, MJPEG decoder) from PyPI
[ -d /opt/pistreamer/venv ] || python3 -m venv --system-site-packages /opt/pistreamer/venv
/opt/pistreamer/venv/bin/pip install --upgrade pip
/opt/pistreamer/venv/bin/pip install aiortc av
chown -R "$USER_NAME" /opt/pistreamer
usermod -aG video,gpio "$USER_NAME"

# Hardware PWM (20 kHz) for the motor drivers: the two PWM channels of the Pi 4 on GPIO18 (channel 0, drive) and GPIO13 (channel 1, steering).
# Takes effect after a reboot. The overlay line must match drive_ina / steer_ina in config.toml (see docs/PINOUT.md).
CFG=/boot/firmware/config.txt; [ -f "$CFG" ] || CFG=/boot/config.txt
if ! grep -q "^dtoverlay=pwm-2chan" "$CFG"; then
  printf "\n# PiStreamer: hardware PWM, channel 0 on GPIO18 (alt5), channel 1 on GPIO13 (alt0)\ndtoverlay=pwm-2chan,pin=18,func=2,pin2=13,func2=4\n" >> "$CFG"
  echo "NOTE: added the pwm-2chan overlay to $CFG: reboot once before the first drive test"
fi
# the kernel creates /sys/class/pwm owned by root: hand it to the gpio group (Raspberry Pi OS does this already; plain Debian does not)
cat > /etc/udev/rules.d/99-pistreamer-pwm.rules <<'RULE'
SUBSYSTEM=="pwm", ACTION=="add|change", RUN+="/bin/sh -c 'chgrp -R gpio /sys%p; chmod -R g+rw /sys%p'"
RULE
echo 'KERNEL=="gpiomem", GROUP="gpio", MODE="0660"' > /etc/udev/rules.d/99-pistreamer-gpiomem.rules   # pin function select (Raspberry Pi OS has this rule already)
udevadm control --reload-rules || true

sed "s/^User=.*/User=$USER_NAME/;s/^Group=.*/Group=$USER_NAME/" deploy/pistreamer.service > /etc/systemd/system/pistreamer.service
systemctl daemon-reload
systemctl enable pistreamer

cat <<EOF

Installed. Next:
  1. edit /opt/pistreamer/config.toml (relay host, room, drive pins)
  2. check the cameras:   v4l2-ctl --list-devices ; v4l2-ctl --list-formats-ext -d /dev/video0
     (a C920 lists H264; a C270 lists only YUYV and MJPG: use kind = "usbenc" for it; a CSI camera: rpicam-hello --list-cameras)
  3. Wi-Fi only: switch the Pi's power save off (it adds latency and jitter):   sudo iw dev wlan0 set power_save off
  4. start:   sudo systemctl start pistreamer ; journalctl -u pistreamer -f
EOF
