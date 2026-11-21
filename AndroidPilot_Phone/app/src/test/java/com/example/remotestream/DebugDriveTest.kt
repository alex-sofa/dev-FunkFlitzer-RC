package com.example.remotestream

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class DebugDriveTest {
    private val neutral = ControlFrame.Command(0, 0, 0)

    @Test fun buttonsMapToSignedPercent() {
        val c = DebugDrive.command(steerDir = -1, throttleDir = 1, armed = true, lights = false, throttlePct = 15)
        assertEquals(-100, c.steer); assertEquals(15, c.throttle); assertTrue(c.armed); assertEquals(false, c.lights)
        val r = DebugDrive.command(1, -1, armed = false, lights = true, throttlePct = 10, steerPct = 60)
        assertEquals(60, r.steer); assertEquals(-10, r.throttle); assertEquals(false, r.armed); assertTrue(r.lights)
    }

    @Test fun throttleNeverExceedsTheLimit() {
        assertEquals(DebugDrive.MAX_THROTTLE, DebugDrive.command(0, 1, true, false, throttlePct = 100).throttle)
        assertEquals(-DebugDrive.MAX_THROTTLE, DebugDrive.command(0, -1, true, false, throttlePct = 99).throttle)
        assertTrue(DebugDrive.THROTTLE_CHOICES.all { it <= DebugDrive.MAX_THROTTLE })
    }

    @Test fun nothingHeldIsNeutralButKeepsArmAndLights() {
        val c = DebugDrive.command(0, 0, armed = true, lights = true, throttlePct = 25)
        assertEquals(0, c.steer); assertEquals(0, c.throttle); assertEquals(3, c.flags)
        assertEquals(neutral, DebugDrive.command(0, 0, false, false, 25))
    }

    @Test fun badDirectionsAreClamped() {
        val c = DebugDrive.command(steerDir = 7, throttleDir = -9, armed = false, lights = false, throttlePct = 20)
        assertEquals(100, c.steer); assertEquals(-20, c.throttle)
    }

    @Test fun freshButtonsBeatTheBrowser() {
        val local = ControlFrame.Command(10, 5, 1)
        val remote = ControlFrame.Command(-50, 90, 1)
        assertEquals(local, DebugDrive.pick(1000, local, 900, remote, 990, 200))
    }

    @Test fun browserIsUsedWhenTheButtonsWentStale() {
        val local = ControlFrame.Command(10, 5, 1)
        val remote = ControlFrame.Command(-50, 90, 1)
        assertEquals(remote, DebugDrive.pick(1000, local, 700, remote, 990, 200))
    }

    @Test fun neutralWhenBothAreStaleOrNeverSet() {
        val c = ControlFrame.Command(10, 5, 1)
        assertEquals(neutral, DebugDrive.pick(1000, c, 100, c, 100, 200))
        assertEquals(neutral, DebugDrive.pick(1000, c, 0, c, 0, 200))
    }

    @Test fun exactlyAtTheStaleLimitIsStillFresh() {
        val c = ControlFrame.Command(10, 5, 1)
        assertEquals(c, DebugDrive.pick(1200, c, 1000, neutral, 0, 200))
        assertEquals(neutral, DebugDrive.pick(1201, c, 1000, neutral, 0, 200))
    }
}
