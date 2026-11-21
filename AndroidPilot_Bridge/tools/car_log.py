"""Read the RC controller's status and log over Wi-Fi (http://<host>/car/state, see src/carpage.h).

    python tools/car_log.py                    # one snapshot: counters and the last 40 log lines
    python tools/car_log.py --follow           # keep printing new log lines (poll once a second), Ctrl+C to stop
    python tools/car_log.py --host 192.168.178.174

Login: user "admin", password = OTA_PASSWORD from src/secrets.h. The password is NOT read from that file: it is taken from the
environment variable CAR_PASSWORD, or asked for without echo. It is never printed.
"""
import argparse
import base64
import getpass
import json
import os
import sys
import time
import urllib.error
import urllib.request


def fetch(host: str, auth: str) -> dict:
    req = urllib.request.Request(f"http://{host}/car/state", headers={"Authorization": "Basic " + auth})
    with urllib.request.urlopen(req, timeout=25) as r:
        return json.loads(r.read().decode("utf-8", "replace"))


def stamp(line: str) -> float:
    try:
        return float(line.split(" ", 1)[0])
    except ValueError:
        return -1.0


def summary(s: dict) -> str:
    return "\n".join([
        f"car       : {'ARMED' if s['armed'] else 'disarmed'}{', failsafe' if s['failsafe'] else ''}  steer {s['steer']} thr {s['thr']} lights {s['lt']}",
        f"frames    : ok {s['frames']} (usb {s['usb']}, web {s['web']})  last usb {s['usbAge']} ms, last web {s['webAge']} ms",
        f"serial in : {s['rx']} bytes, {s['dropped']} dropped by the parser",
        f"failsafes : {s['failsafes']}   arms {s['arms']}   slowest loop {s['loopMax']} ms",
        f"wifi      : {s['ip']} ({s['rssi']} dBm)   heap {s['heap']} B   up {s['up']} s",
        f"restart   : {s['reset']}",
        f"debug mode: {'on' if s['debug'] else 'off'}   build {s['build']}",
    ])


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--host", default="rc-car.local")
    ap.add_argument("--follow", action="store_true")
    a = ap.parse_args()

    pw = os.environ.get("CAR_PASSWORD") or getpass.getpass("OTA password (admin login, not shown): ")
    auth = base64.b64encode(f"admin:{pw}".encode()).decode()
    try:
        s = fetch(a.host, auth)
    except urllib.error.HTTPError as e:
        print("login refused (wrong password?)" if e.code == 401 else f"HTTP {e.code}")
        return 1
    except Exception as e:  # noqa: BLE001
        print(f"cannot reach {a.host}: {e}")
        return 1

    print(summary(s))
    print("--- log (board uptime in seconds, oldest first)")
    last = -1.0
    for line in s["log"]:
        print(line)
        last = max(last, stamp(line))
    if not a.follow:
        return 0
    print("--- following, Ctrl+C to stop")
    try:
        while True:
            time.sleep(1)
            try:
                s = fetch(a.host, auth)
            except Exception as e:  # noqa: BLE001
                print(f"(no answer: {e})")
                continue
            for line in s["log"]:
                if stamp(line) > last:
                    print(line)
                    last = stamp(line)
    except KeyboardInterrupt:
        return 0


if __name__ == "__main__":
    sys.exit(main())
