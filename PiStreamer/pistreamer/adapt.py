"""Quality adaptation for a weak or changing link: picks, once a second, a quality level per camera from what the link tells us.

Pure logic, no I/O: update(signals, now) returns the levels that changed. It is tested against a simulated link (tests/test_adapt.py).

Idea
  * One link budget in bit/s, estimated from the signals: it drops fast (x down_factor) when the link is in trouble, climbs slowly (x up_factor per second after
    up_hold_s calm seconds) while it is quiet, and never exceeds the receiver's own estimate (REMB x remb_factor) nor a little above the next step up.
  * The receiver's bandwidth estimate (REMB) counts when it falls below what we send.
  * The budget is shared out: the rear camera takes at most rear_share of it, the main camera the rest. Each camera takes the best level of its ladder that fits.
  * Down is immediate, up needs headroom (the level must fit with `headroom` to spare) and a hold time since the last change: no flapping.
  * After trouble the quality that caused it is not tried again for probe_block_s: on a steady link the loop does not keep probing above the capacity.
  * What counts as trouble: packet loss in the receiver report, pictures dropped on our side (queue overflow), repeated picture loss reports (PLI), and a round
    trip time well above its floor (a queue is building up in the Wi-Fi or the router).
"""
from dataclasses import dataclass


@dataclass(frozen=True)
class Level:
    name: str
    width: int
    height: int
    fps: int
    bitrate: int   # bit/s (what the encoder is asked for; some cameras only roughly follow it)


@dataclass
class Signals:
    remb: int = 0           # the receiver's estimate of the available bandwidth in bit/s, 0 = none received
    loss: float = 0.0       # fraction of packets lost in the last receiver report (0..1)
    rtt_ms: float = 0.0     # round trip time, 0 = unknown
    drops: int = 0          # pictures dropped on our side since the last update
    plis: int = 0           # picture loss reports since the last update
    sent_bps: float = 0.0   # what we actually sent in the last second


DEFAULTS = {
    "start_bps": 2_000_000, "min_bps": 150_000, "max_bps": 5_500_000,
    "loss_down": 0.02, "loss_quiet": 0.005, "rtt_margin_ms": 60,
    "down_factor": 0.8, "up_factor": 1.08, "up_hold_s": 8.0, "down_cooldown_s": 1.5,
    "headroom": 1.25, "rear_share": 0.15, "remb_factor": 0.85, "probe_block_s": 20.0, "probe_block_max_s": 240.0,
}

# Ladders (best first). Main: bitrate, frame rate and resolution steps; rear: small and cheap.
MAIN_LADDER = [
    Level("720p30 HQ", 1280, 720, 30, 3_500_000),   # about what the Android app sends (it gets 4 Mbit/s at most); needs a budget of 1.25 x this plus the rear camera
    Level("720p30", 1280, 720, 30, 2_000_000),
    Level("540p30", 960, 540, 30, 1_200_000),
    Level("360p30", 640, 360, 30, 600_000),
    Level("360p15", 640, 360, 15, 300_000),
    Level("180p15", 320, 180, 15, 150_000),
]
REAR_LADDER = [
    Level("240p15", 320, 240, 15, 300_000),
    Level("240p10", 320, 240, 10, 150_000),
    Level("120p5", 160, 120, 5, 60_000),
]


def _best(ladder, avail):
    """Index of the best level that fits `avail` (the lowest one when none does)."""
    for i, lv in enumerate(ladder):
        if lv.bitrate <= avail:
            return i
    return len(ladder) - 1


class Adapter:
    def __init__(self, ladders, cfg=None):
        """ladders: {role: [Level, ...]} best first; the role "main" is required, "rear" is optional."""
        self.c = dict(DEFAULTS)
        if cfg:
            self.c.update({k: v for k, v in cfg.items() if k in DEFAULTS})
        self.ladders = ladders
        self.budget = float(self.c["start_bps"])
        self.min_rtt = None
        self.calm = 0
        self.last_down = -1e9
        self.cap = 0.0          # after trouble: the total bitrate that caused it (x 0.95) is not tried again until cap_until
        self.cap_until = -1e9
        self.block_s = self.c["probe_block_s"]   # grows when probes keep failing at the same quality (a steady link in between two steps)
        self.last_change = {r: -1e9 for r in ladders}
        self.idx = {}
        for role in self._order():
            self.idx[role] = _best(ladders[role], self._avail(role, self.budget))

    # ---- allocation ---------------------------------------------------------------------------------------------------
    def _order(self):
        return [r for r in ("rear", "main") if r in self.ladders]   # the rear camera is decided first: it takes its share, main gets the rest

    def _avail(self, role, budget):
        if role == "rear":
            return budget * self.c["rear_share"]
        rear = self.ladders.get("rear")
        return budget - (rear[self.idx["rear"]].bitrate if rear else 0)

    def _fit(self, now):
        changed = {}
        for role in self._order():
            lad, cur = self.ladders[role], self.idx[role]
            want = _best(lad, self._avail(role, self.budget))
            if want > cur:   # a worse level: at once
                new = want
            elif want < cur:   # a better level: with headroom, and not too soon after the last change
                room = self._avail(role, self.budget) >= lad[want].bitrate * self.c["headroom"]
                new = want if room and now - self.last_change[role] >= self.c["up_hold_s"] else cur
            else:
                new = cur
            if new != cur:
                self.idx[role] = new
                self.last_change[role] = now
                changed[role] = lad[new]
        return changed

    def total_bitrate(self):
        return sum(self.ladders[r][i].bitrate for r, i in self.idx.items())

    def _ceiling(self):
        """Probing stops a little above the next step up: no running away into the unknown."""
        nxt = sum(lad[max(0, self.idx[r] - 1)].bitrate for r, lad in self.ladders.items())
        return nxt * self.c["headroom"] * 1.1

    # ---- the loop -----------------------------------------------------------------------------------------------------
    def update(self, sig, now):
        """One call per second. Returns {role: Level} of the cameras whose level changed."""
        c = self.c
        if sig.rtt_ms > 0:
            self.min_rtt = sig.rtt_ms if self.min_rtt is None else min(sig.rtt_ms, self.min_rtt + 1.0)   # the floor may drift up 1 ms per second
        rtt_high = self.min_rtt is not None and sig.rtt_ms > self.min_rtt + c["rtt_margin_ms"]
        # The browser's estimate (REMB) only rises as the rate it receives rises (about 1.5 to 1.8 times that), so it is no ceiling to stay under: it would
        # block every step up. It counts only when it falls BELOW what we send: then the receiver sees less bandwidth than we use.
        remb_low = sig.remb > 0 and sig.sent_bps > 0 and sig.remb < 0.9 * sig.sent_bps
        trouble = sig.loss > c["loss_down"] or sig.drops > 0 or sig.plis >= 2 or rtt_high or remb_low
        if trouble:
            self.calm = 0
            if now - self.last_down >= c["down_cooldown_s"]:   # the reports lag: one episode must not be counted twice
                base = min(self.budget, sig.sent_bps) if sig.sent_bps > 0 else self.budget
                self.budget = max(c["min_bps"], base * c["down_factor"])
                if now - self.last_down < 2 * self.block_s:   # the probe after the last block failed again: wait twice as long next time
                    self.block_s = min(self.block_s * 2, c["probe_block_max_s"])
                else:
                    self.block_s = c["probe_block_s"]
                self.last_down = now
                self.cap, self.cap_until = 0.95 * self.total_bitrate(), now + self.block_s
        else:
            rtt_ok = self.min_rtt is None or sig.rtt_ms <= self.min_rtt + c["rtt_margin_ms"] / 2
            self.calm = self.calm + 1 if (sig.loss <= c["loss_quiet"] and rtt_ok) else 0
            if self.calm >= c["up_hold_s"] and now - self.last_down >= c["up_hold_s"]:
                self.budget = min(self.budget * c["up_factor"], c["max_bps"], self._ceiling())
        if now < self.cap_until:
            self.budget = min(self.budget, max(self.cap, c["min_bps"]))
        if remb_low:
            self.budget = min(self.budget, c["remb_factor"] * sig.remb)
        self.budget = max(c["min_bps"], self.budget)
        return self._fit(now)

    def level(self, role):
        return self.ladders[role][self.idx[role]]
