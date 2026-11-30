"""PiStreamer: python3 -m pistreamer [--config config.toml] [--video webrtc|udp|ws] [--source v4l2|test] [--output hbridge|servo|none]

  video = webrtc  H.264 from the cameras (USB and CSI side by side) as a WebRTC car, control over the data channel (default)
  video = udp|ws  MJPEG fallback for a wired link: JPEGs from one USB camera to the relay (the ESP32 camera protocol)"""
import argparse
import signal
import sys
import threading
import time

from . import __version__, config, control, frames, outputs, relay, v4l2


def log(text):
    print(time.strftime("%H:%M:%S ") + text, flush=True)


def read_temp():
    try:
        with open("/sys/class/thermal/thermal_zone0/temp") as f:
            return int(f.read()) / 1000.0
    except (OSError, ValueError):
        return 0.0


def read_throttled():
    """Raspberry Pi firmware flags: bit 0 under-voltage now, bit 2 throttled now, bit 16 under-voltage since boot (0 = all fine)."""
    for p in ("/sys/devices/platform/soc/soc:firmware/get_throttled", "/sys/class/hwmon/hwmon0/in0_lcrit_alarm"):
        try:
            with open(p) as f:
                return int(f.read().strip(), 0)
        except (OSError, ValueError):
            pass
    return 0


# ---- WebRTC (H.264) ---------------------------------------------------------------------------------------------------
def run_webrtc(cfg):
    import asyncio

    from . import adapt, cameras, signaling, webrtc

    out = outputs.create(cfg["drive"], log)
    ctl = control.Controller(out, cfg["drive"]["failsafe_ms"], cfg["drive"]["arm_max_throttle"])
    cams = [cameras.create(c, log) for c in cfg["cameras"]]
    if not cams:
        raise SystemExit("no camera configured ([[cameras]] in the config file)")
    stop = threading.Event()
    adapter = None
    if cfg["adapt"]["enabled"]:
        ladders = {}
        for c in cams:   # the first camera of a role decides its ladder
            ladders.setdefault(c.role, c.profiles())
        adapter = adapt.Adapter(ladders, cfg["adapt"])
        for c in cams:
            if c.role in ladders and c is next(x for x in cams if x.role == c.role):
                c.set_profile(adapter.level(c.role))   # start at the level that fits the start budget
        log("quality adaptation on: start %s" % ", ".join("%s %s" % (r, adapter.level(r).name) for r in ladders))

    async def amain():
        loop = asyncio.get_running_loop()
        stopped = asyncio.Event()
        sig = None

        def send_signal(obj):
            if sig is not None:
                sig.send(obj)

        sender = webrtc.WebRtcSender(cams, ctl, send_signal, log, adapter, cfg["adapt"]["debug_cap_file"], sfu=cfg["relay"]["sfu"])
        sender.attach(loop)
        sig = signaling.Signaling(cfg, sender, loop, log)
        for c in cams:
            c.start(lambda au, c=c: sender.on_au(c, au))
        threading.Thread(target=sig.run, args=(stop,), name="signaling", daemon=True).start()

        def request_stop(*_):
            stop.set()
            loop.call_soon_threadsafe(stopped.set)
        signal.signal(signal.SIGINT, request_stop)
        signal.signal(signal.SIGTERM, request_stop)

        async def failsafe():
            while not stopped.is_set():
                ctl.tick()
                await asyncio.sleep(0.02)

        async def status():
            prev = {c: (0, 0) for c in cams}
            tick = 0
            while not stopped.is_set():
                await asyncio.sleep(1.0)
                await sender.adapt_step()
                parts = []
                for c in cams:
                    f0, k0 = prev[c]
                    prev[c] = (c.frames, c.keyframes)
                    t = sender.tracks[c]
                    parts.append("%s=%s,%dfps,key%d,drop%d" % (c.role, c.state, c.frames - f0, c.keyframes - k0, t.dropped))
                text = "PiStreamer armed=%d fs=%d steer=%d thr=%d lt=%d cams=%s %s peer=%s watch=%s ctl=%d temp=%.0fC pwr=%#x" % (
                    ctl.armed, ctl.failsafe, ctl.steer, ctl.throttle, ctl.lights, ";".join(parts), sender.adapt_text(), sender.state,
                    "-" if sender.watchers is None else sender.watchers,
                    sender.control_frames, read_temp(), read_throttled())
                sender.send_status(text)
                tick += 1
                if sender.pc is not None and tick % 5 == 0:
                    log(sender.stat_line())

        tasks = [asyncio.create_task(failsafe()), asyncio.create_task(status())]
        await stopped.wait()
        for t in tasks:
            t.cancel()
        await sender.peer_left()

    try:
        asyncio.run(amain())
    finally:
        stop.set()
        for c in cams:
            c.stop()
        ctl.safe_stop()
        out.close()
        log("stopped")


# ---- MJPEG fallback ---------------------------------------------------------------------------------------------------
def capture_loop(cfg, latest, stop, state):
    """The camera, restarted by itself when it disappears (unplugged, USB reset)."""
    cam = cfg["camera"]
    while not stop.is_set():
        try:
            if cam["source"] == "test":
                state["cam"] = "test"
                v4l2.run_test_source(cam["test_image"], cam["fps"], latest, stop)
                return
            v4l2.apply_controls(cam["device"], cam["controls"], log)
            c = v4l2.V4L2Capture(cam["device"], cam["width"], cam["height"], cam["fps"], cam["buffers"], log)
            try:
                c.open()
                state["cam"] = "ok"
                c.run(latest, stop)
            finally:
                c.close()
        except Exception as e:   # noqa: BLE001 - any camera problem: report, wait, try again
            state["cam"] = "none"
            log("camera: %s (retrying in 2 s)" % e)
            stop.wait(2.0)


def run_mjpeg(cfg):
    cfg["_send_fps"] = cfg["camera"]["send_fps"]
    out = outputs.create(cfg["drive"], log)
    ctl = control.Controller(out, cfg["drive"]["failsafe_ms"], cfg["drive"]["arm_max_throttle"])
    latest = frames.LatestFrame()
    state = {"cam": "-"}
    stop = threading.Event()
    rl = None

    def status_text():
        fps, kb, kbps, age, send_ms, skipped = rl.take_stats()
        thr = read_throttled()
        return ("PiStreamer armed=%d fs=%d steer=%d thr=%d lt=%d fps=%d frame=%dKB kbps=%d age=%dms send=%.1fms skip=%d over=%d "
                "tx=%s cam=%s temp=%.0fC pwr=%#x" % (
                    ctl.armed, ctl.failsafe, ctl.steer, ctl.throttle, ctl.lights, fps, kb, kbps, age, send_ms, skipped, latest.overwritten,
                    rl.mode, state["cam"], read_temp(), thr))

    rl = relay.Relay(cfg, ctl, latest, status_text, log)
    threads = [threading.Thread(target=capture_loop, args=(cfg, latest, stop, state), name="capture", daemon=True),
               threading.Thread(target=rl.video_loop, args=(stop,), name="video", daemon=True)]
    for t in threads:
        t.start()

    def on_signal(signum, frame):
        stop.set()
    signal.signal(signal.SIGINT, on_signal)
    signal.signal(signal.SIGTERM, on_signal)
    try:
        rl.run(stop)   # the main thread: control frames, failsafe, status
    finally:
        stop.set()
        ctl.safe_stop()
        out.close()
        log("stopped")


def main(argv=None):
    ap = argparse.ArgumentParser(prog="pistreamer", description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--config", help="TOML file (see config.example.toml)")
    ap.add_argument("--video", choices=["webrtc", "udp", "ws"], help="video path (overrides the file)")
    ap.add_argument("--source", choices=["v4l2", "test"], help="MJPEG fallback: camera source (overrides the file)")
    ap.add_argument("--output", choices=["hbridge", "servo", "none"], help="drive output (overrides the file)")
    ap.add_argument("--room", help="room name (overrides the file)")
    args = ap.parse_args(argv)

    cfg = config.load(args.config)
    if args.video:
        cfg["relay"]["video"] = args.video
    if args.source:
        cfg["camera"]["source"] = args.source
    if args.output:
        cfg["drive"]["mode"] = args.output
    if args.room:
        cfg["relay"]["room"] = args.room
    log("PiStreamer %s, room %s on %s:%d, video %s" % (__version__, cfg["relay"]["room"], cfg["relay"]["host"], cfg["relay"]["port"],
                                                       cfg["relay"]["video"]))
    if cfg["relay"]["video"] == "webrtc":
        run_webrtc(cfg)
    else:
        run_mjpeg(cfg)
    return 0


if __name__ == "__main__":
    sys.exit(main())
