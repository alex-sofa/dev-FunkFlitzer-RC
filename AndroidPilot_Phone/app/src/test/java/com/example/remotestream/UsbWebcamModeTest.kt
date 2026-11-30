package com.example.remotestream

import com.example.remotestream.UsbWebcamMode.Mode
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class UsbWebcamModeTest {
    private val typical = listOf(
        Mode(1920, 1080, 30, true), Mode(1280, 720, 30, true), Mode(640, 480, 30, true), Mode(320, 240, 30, true),
        Mode(1920, 1080, 5, false), Mode(640, 480, 30, false),
    )

    @Test fun exactSizeWins() {
        assertEquals(Mode(640, 480, 30, true), UsbWebcamMode.pick(typical, 640, 480, 15))
    }

    @Test fun compressedBeatsRawAtTheSameSize() {
        val only = listOf(Mode(640, 480, 30, false), Mode(640, 480, 30, true))
        assertEquals(Mode(640, 480, 30, true), UsbWebcamMode.pick(only, 640, 480, 15))
    }

    @Test fun aspectRatioBeforeSize() {
        // 16:9 webcam asked for 4:3: the 4:3 mode wins over the nearer-sized 16:9 one
        val modes = listOf(Mode(640, 360, 30, true), Mode(352, 288, 30, true))
        assertEquals(Mode(352, 288, 30, true), UsbWebcamMode.pick(modes, 640, 480, 15))
    }

    @Test fun slowModeLosesWhenTheWantedRateIsMissed() {
        val modes = listOf(Mode(640, 480, 5, true), Mode(800, 600, 30, true))
        assertEquals(Mode(800, 600, 30, true), UsbWebcamMode.pick(modes, 640, 480, 30))
    }

    @Test fun noModes() {
        assertNull(UsbWebcamMode.pick(emptyList(), 640, 480, 15))
        assertNull(UsbWebcamMode.pick(listOf(Mode(0, 0, 30, true)), 640, 480, 15))
    }

    @Test fun fpsClosestToWanted() {
        assertEquals(15, UsbWebcamMode.fpsFor(listOf(5, 10, 15, 30), 15, 30))
        assertEquals(10, UsbWebcamMode.fpsFor(listOf(5, 10, 30), 15, 30))
        assertEquals(30, UsbWebcamMode.fpsFor(emptyList(), 15, 30))
    }
}
