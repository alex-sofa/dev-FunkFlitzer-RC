package com.example.remotestream

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

/** Reference vectors from Shared/protocol/vectors.txt (also read by the browser test, checked by check_vectors.py). */
class ControlFrameTest {
    private fun hex(s: String) = s.split(" ").map { it.toInt(16).toByte() }.toByteArray()

    private fun vectorsFile(): File {
        var dir: File? = File("").absoluteFile
        while (dir != null) {
            val f = File(dir, "Shared/protocol/vectors.txt")
            if (f.exists()) return f
            dir = dir.parentFile
        }
        throw AssertionError("Shared/protocol/vectors.txt not found above " + File("").absolutePath)
    }

    @Test fun encodeMatchesVectors() {
        val lines = vectorsFile().readLines().map { it.trim() }.filter { it.isNotEmpty() && !it.startsWith("#") }
        assertTrue("no vectors", lines.size >= 5)
        for (line in lines) {
            val (args, bytes) = line.split(":")
            val a = args.trim().split(Regex("\\s+")).map { it.toInt() }
            assertArrayEquals(line, hex(bytes.trim()), ControlFrame.encode(a[0], a[1], a[2], a[3]))
        }
    }

    @Test fun decodeRoundTrip() {
        val c = ControlFrame.decode(ControlFrame.encode(9, -35, 80, 1))!!
        assertEquals(-35, c.steer); assertEquals(80, c.throttle); assertEquals(true, c.armed)
    }

    @Test fun rejectsBadCrcSyncAndLength() {
        assertNull(ControlFrame.decode(hex("a5 07 9c 64 01 88")))
        assertNull(ControlFrame.decode(hex("a4 07 9c 64 01 89")))
        assertNull(ControlFrame.decode(hex("a5 07 9c 64 01")))
    }

    @Test fun lightsBitIsIndependentOfArm() {
        val c = ControlFrame.decode(ControlFrame.encode(1, 0, 0, ControlFrame.FLAG_LIGHTS))!!
        assertEquals(true, c.lights); assertEquals(false, c.armed)
        val d = ControlFrame.decode(ControlFrame.encode(1, 10, 20, ControlFrame.FLAG_ARM or ControlFrame.FLAG_LIGHTS))!!
        assertEquals(true, d.lights); assertEquals(true, d.armed)
        assertEquals(false, ControlFrame.decode(ControlFrame.encode(1, 0, 0, 0))!!.lights)
    }

    @Test fun clampsOutOfRange() {
        val f = ControlFrame.encode(0, 500, -500, 0)
        assertEquals(100, f[2].toInt()); assertEquals(-100, f[3].toInt())
    }
}
