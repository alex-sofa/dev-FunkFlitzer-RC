"""Configuration: built-in defaults, overridden key by key by a TOML file (see config.example.toml)."""
import copy
import tomllib

DEFAULTS = {
    "relay": {
        "host": "127.0.0.1",      # the relay (Relay/server.js); the Cockpit opens http://<host>:<port>/
        "port": 8080,
        "tls": False,             # wss:// through a TLS proxy. UDP video is plain LAN only (the datagrams carry a key, no encryption)
        "lobby": "Default",
        "password": "",           # lobby password, empty = open lobby
        "room": "pi1",            # the car's room name (letters, digits, - and _)
        "sfu": True,              # webrtc: send ONE stream to the relay, which copies it to the driver and to every spectator (VIEW page, split screens);
                                  # False = the stream goes straight to the one driver (peer to peer, no spectators). The car's uplink is one stream either way.
        "video": "webrtc",        # "webrtc" (H.264 from the cameras, control channel; like the Android app), or the MJPEG fallback for a wired link:
                                  # "udp" (JPEGs as UDP datagrams, falls back to ws when the relay offers no key) or "ws" (JPEGs over the WebSocket)
        "udp_pace_us": 0,         # pause after every datagram, 0 = none (wired LAN needs none; try 100 on a weak Wi-Fi)
    },
    # H.264 cameras (video = "webrtc"): any mix of USB and CSI cameras at the same time. role "main" is the driving picture, role "rear" the mirror.
    "cameras": [
        {"role": "main", "kind": "usb", "device": "/dev/video0", "width": 1280, "height": 720, "fps": 30, "bitrate": 2_000_000, "buffers": 3,
         "controls": ["exposure_dynamic_framerate=0", "focus_automatic_continuous=0", "power_line_frequency=1"]},
        # {"role": "rear", "kind": "csi", "index": 0, "width": 640, "height": 480, "fps": 30, "bitrate": 500_000, "iperiod": 30},
    ],
    # Quality adaptation to the link (video = "webrtc"); the numbers are explained in adapt.py
    "adapt": {
        "enabled": True,
        "start_bps": 2_000_000, "min_bps": 150_000, "max_bps": 5_500_000,
        "loss_down": 0.02, "rtt_margin_ms": 60, "down_factor": 0.8, "up_factor": 1.08, "up_hold_s": 8.0, "headroom": 1.25, "rear_share": 0.15,
        "debug_cap_file": "",   # testing: a file with a bit/s number simulates a bottleneck of that size (edit it while running)
    },
    # MJPEG fallback (video = "udp" / "ws"): one USB camera
    "camera": {
        "source": "v4l2",         # "v4l2" (the webcam) or "test" (a JPEG file repeated, for trying the link without a camera)
        "device": "/dev/video0",
        "width": 1280,
        "height": 720,
        "fps": 30,
        "buffers": 3,             # V4L2 buffers in the driver; fewer = less queueing, 3 is the usual minimum for steady capture
        "send_fps": 0,            # upper limit of the frames sent per second, 0 = every captured frame
        "controls": [             # v4l2-ctl -c settings applied at start (a control the camera lacks is ignored)
            "exposure_dynamic_framerate=0",   # C920: keep the frame rate in the dark instead of lengthening the exposure
            "focus_automatic_continuous=0",   # no focus hunting
            "power_line_frequency=1",         # 50 Hz mains (2 = 60 Hz)
        ],
        "test_image": "",         # JPEG file for source = "test"
    },
    "drive": {
        "mode": "hbridge",        # "hbridge" (two DC motors on driver chips, like ESPPilot), "servo" (ESC + steering servo) or "none"
        "gpiochip": 0,            # Pi 4: 0, Pi 5: 4
        "failsafe_ms": 250,       # no valid control frame for this long = neutral, disarmed, lights off
        "arm_max_throttle": 5,    # the throttle must be within +-5 % to arm
        # hbridge: BCM pin numbers (see docs/PINOUT.md)
        "pwm": "hardware",        # "hardware": the two PWM channels of the Pi 4 (20 kHz, needs the pwm-2chan overlay) or "software" (lgpio, at most 10 kHz, any pins)
        "pwm_chip": 0, "drive_pwm_channel": 0, "steer_pwm_channel": 1,
        # hardware PWM: the two inputs of a motor are the two pins of its channel (channel 0: GPIO12 + 18, channel 1: GPIO13 + 19), header pins 32, 12, 33, 35
        "drive_ina": 12, "drive_inb": 18, "steer_ina": 13, "steer_inb": 19,
        "pwm_hz": 20000,          # the MX1919 is specified for 20 kHz (software PWM is limited to 10 kHz)
        "drive_deadzone": 3, "drive_min_duty": 50, "drive_max_duty": 100,
        "steer_deadzone": 5, "steer_min_duty": 50, "steer_max_duty": 100, "steer_hysteresis": 20,
        "drive_invert": False, "steer_invert": False,
        # servo: ESC and steering servo, 50 Hz pulses
        "esc_pin": 12, "servo_pin": 13, "center_us": 1500, "steer_range_us": 400, "throttle_range_us": 250, "steer_trim_us": 0,
        "throttle_invert": False,
        # lights (both modes)
        "led_pins": [16],         # header pin 36
        "led_active_low": True,   # True: the LED is on while the pin is pulled low and the pin is left open (input) when off
    },
}


def merge(base, over):
    out = copy.deepcopy(base)
    for k, v in over.items():
        if isinstance(v, dict) and isinstance(out.get(k), dict):
            out[k] = merge(out[k], v)
        else:
            out[k] = v
    return out


def load(path=None):
    cfg = copy.deepcopy(DEFAULTS)
    if path:
        with open(path, "rb") as f:
            cfg = merge(cfg, tomllib.load(f))
    return cfg
