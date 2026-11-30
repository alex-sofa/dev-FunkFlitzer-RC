"""The adaptation loop against a simulated link.   python -m unittest discover -s tests -v   (from the PiStreamer folder)"""
import os
import sys
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

from pistreamer import adapt  # noqa: E402


class Link:
    """A bottleneck: what is sent above the capacity is lost (and delays the round trip)."""

    def __init__(self, capacity, with_remb=True):
        self.capacity = capacity
        self.with_remb = with_remb

    def signals(self, sent):
        over = max(0.0, sent - self.capacity)
        loss = min(0.5, over / sent) if sent else 0.0
        return adapt.Signals(remb=int(self.capacity * 0.95) if self.with_remb else 0, loss=loss, rtt_ms=30 + (150 if over > 0 else 0),
                             drops=1 if over > 0.2 * self.capacity else 0, plis=2 if over > 0 else 0, sent_bps=min(sent, self.capacity))


def run(adapter, link, seconds, t0=0, caps=None):
    """Runs the loop for `seconds`; caps: {second: capacity} changes. Returns (history of total bitrate, number of level changes)."""
    hist, changes = [], 0
    for t in range(t0, t0 + seconds):
        if caps and t in caps:
            link.capacity = caps[t]
        sent = adapter.total_bitrate()
        changes += len(adapter.update(link.signals(sent), now=float(t)))
        hist.append(adapter.total_bitrate())
    return hist, changes


def make(**cfg):
    return adapt.Adapter({"main": adapt.MAIN_LADDER, "rear": adapt.REAR_LADDER}, cfg)


class AdaptTests(unittest.TestCase):
    def test_plenty_of_bandwidth_reaches_the_best_levels(self):
        a = make()
        run(a, Link(6_000_000), 90)
        self.assertEqual(a.level("main").name, "720p30 HQ")
        self.assertEqual(a.level("rear").name, "240p15")

    def test_a_drop_in_capacity_is_followed_quickly(self):
        a = make()
        link = Link(6_000_000)
        run(a, link, 40)
        hist, _ = run(a, link, 6, t0=40, caps={40: 800_000})
        self.assertLessEqual(hist[-1], 800_000, "within six seconds the total is below the new capacity")
        self.assertIn(a.level("main").name, ("360p30", "360p15", "180p15"))

    def test_recovery_is_slow_and_reaches_the_top_again(self):
        a = make()
        link = Link(800_000)
        run(a, link, 40)
        low = a.total_bitrate()
        hist, _ = run(a, link, 10, t0=40, caps={40: 6_000_000})
        self.assertLess(hist[-1], 2_000_000, "not at the top after ten seconds: one step at a time")
        self.assertGreaterEqual(hist[-1], low)
        run(a, link, 150, t0=50)
        self.assertEqual(a.level("main").name, "720p30 HQ")

    def test_no_flapping_on_a_steady_link_in_between_steps(self):
        a = make()
        hist, changes = run(a, Link(1_700_000), 600)
        self.assertLessEqual(changes, 24, "level changes over ten minutes on a constant link: %d" % changes)
        over = sum(1 for h in hist[60:] if h > 1_700_000 * 1.05)
        self.assertLessEqual(over / len(hist[60:]), 0.06, "above the capacity only during rare short probes (%.1f %% of the time)" % (100 * over / len(hist[60:])))

    def test_works_without_an_estimate_from_the_receiver(self):
        a = make()
        link = Link(1_000_000, with_remb=False)
        hist, _ = run(a, link, 300)
        tail = hist[60:]
        over = sum(1 for h in tail if h > 1_000_000 * 1.05)
        self.assertLessEqual(over / len(tail), 0.08, "above the capacity only during short probes (%.0f %% of the time)" % (100 * over / len(tail)))
        self.assertGreater(sum(tail) / len(tail), 500_000, "and it does use most of the link")

    def test_a_growth_limited_estimate_does_not_block_the_climb(self):
        """Chrome's REMB is only about 1.6 times what it receives: it must not hold the quality down."""
        a = make()
        link = Link(6_000_000)
        for t in range(200):
            sent = a.total_bitrate()
            sig = link.signals(sent)
            sig.remb = int(1.6 * sent)
            a.update(sig, now=float(t))
        self.assertEqual(a.level("main").name, "720p30 HQ")

    def test_an_estimate_below_what_we_send_steps_down(self):
        a = make()
        a.update(adapt.Signals(remb=900_000, sent_bps=2_000_000), now=10.0)
        self.assertLessEqual(a.budget, 0.85 * 900_000 + 1)
        self.assertLess(a.total_bitrate(), 1_100_000)

    def test_rear_takes_at_most_its_share(self):
        a = make(start_bps=1_000_000)
        self.assertLessEqual(a.level("rear").bitrate, 1_000_000 * 0.15)
        self.assertGreaterEqual(a.level("main").bitrate, 600_000)

    def test_never_below_the_lowest_level(self):
        a = make()
        run(a, Link(30_000), 60)
        self.assertEqual(a.level("main").name, "180p15")
        self.assertEqual(a.level("rear").name, "120p5")
        self.assertGreaterEqual(a.budget, a.c["min_bps"])

    def test_one_episode_is_not_counted_twice(self):
        a = make()
        b0 = a.budget
        a.update(adapt.Signals(loss=0.1, sent_bps=2_000_000), now=100.0)
        b1 = a.budget
        a.update(adapt.Signals(loss=0.1, sent_bps=1_600_000), now=101.0)   # a lagging report of the same episode
        self.assertAlmostEqual(a.budget, b1)
        a.update(adapt.Signals(loss=0.1, sent_bps=1_000_000), now=103.0)
        self.assertLess(a.budget, b1)
        self.assertLess(b1, b0)

    def test_main_only(self):
        a = adapt.Adapter({"main": adapt.MAIN_LADDER})
        run(a, Link(500_000), 60)
        self.assertIn(a.level("main").name, ("360p30", "360p15"))


if __name__ == "__main__":
    unittest.main()
