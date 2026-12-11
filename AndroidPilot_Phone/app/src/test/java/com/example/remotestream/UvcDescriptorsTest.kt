package com.example.remotestream

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class UvcDescriptorsTest {

    private fun bytes(vararg v: Int) = ByteArray(v.size) { v[it].toByte() }

    // Interface association, video control interface, class-specific header, camera input terminal (id 1), processing unit, video streaming interface.
    private val webcam = bytes(
        8, 11, 0, 2, 14, 3, 0, 0,                                   // interface association
        9, 4, 0, 0, 1, 14, 1, 0, 0,                                 // interface 0: video, control
        13, 0x24, 1, 0, 1, 0x4D, 0, 0, 0x6C, 0xDC, 2, 1, 1,         // class-specific header
        18, 0x24, 2, 1, 0x01, 0x02, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, // input terminal 1, ITT_CAMERA (0x0201)
        11, 0x24, 5, 3, 1, 0, 0, 2, 0x7F, 0x17, 0,                  // processing unit
        9, 4, 1, 0, 0, 14, 2, 0, 0,                                 // interface 1: video, streaming
    )

    @Test fun findsTheCameraTerminal() {
        assertEquals(UvcDescriptors.CameraTerminal(1, 0), UvcDescriptors.findCameraTerminal(webcam))
    }

    @Test fun wrongTerminalTypeIsNotACamera() {
        val raw = webcam.copyOf()
        raw[8 + 9 + 13 + 5] = 0x03 // ITT_MEDIA_TRANSPORT_INPUT (0x0301)
        assertNull(UvcDescriptors.findCameraTerminal(raw))
    }

    @Test fun truncatedOrEmptyDescriptorsGiveNull() {
        assertNull(UvcDescriptors.findCameraTerminal(ByteArray(0)))
        assertNull(UvcDescriptors.findCameraTerminal(webcam.copyOf(20)))
        assertNull(UvcDescriptors.findCameraTerminal(bytes(0, 4, 1, 2)))
    }

    @Test fun controlRequestFieldsForTheExposurePriority() {
        val t = UvcDescriptors.CameraTerminal(3, 0)
        assertEquals(0x0300, UvcDescriptors.value(UvcDescriptors.CT_AE_PRIORITY_CONTROL))
        assertEquals(0x0300, UvcDescriptors.index(t))
        assertEquals(0x0301, UvcDescriptors.index(UvcDescriptors.CameraTerminal(3, 1)))
    }
}
