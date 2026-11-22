package com.example.remotestream

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Test

class TrackFrameTest {
    private fun bytes(vararg v: Int) = ByteArray(v.size) { v[it].toByte() }

    @Test fun headerIsKeyFlagAndBigEndianMicroseconds() {
        // 100000 us = 0x0186A0, the same vector as the browser test (AndroidPilot_Cockpit/test/test-trackview.js)
        assertArrayEquals(bytes(1, 0, 0, 0, 0, 0, 0x01, 0x86, 0xa0), TrackFrame.header(true, 100000))
        assertArrayEquals(bytes(0, 0, 0, 0, 0, 0, 0, 0, 0), TrackFrame.header(false, 0))
        assertArrayEquals(bytes(0, 0x7f, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff), TrackFrame.header(false, Long.MAX_VALUE))
    }

    @Test fun keyFrameCarriesTheConfigDeltaFrameDoesNot() {
        val config = bytes(0, 0, 0, 1, 0x67, 1, 2, 0, 0, 0, 1, 0x68, 3)
        val picture = bytes(0, 0, 0, 1, 0x65, 9, 9)
        val key = TrackFrame.build(true, 5, picture, config)
        assertArrayEquals(TrackFrame.header(true, 5) + config + picture, key)
        val delta = TrackFrame.build(false, 6, picture, config)
        assertArrayEquals(TrackFrame.header(false, 6) + picture, delta)
        // no config known yet: the key frame is sent as it is
        assertArrayEquals(TrackFrame.header(true, 7) + picture, TrackFrame.build(true, 7, picture, null))
    }

    @Test fun roomUrlBecomesTrackUrl() {
        assertEquals("ws://h:8080/?lobby=Default&track=Turn3", TrackUrl.fromRoomUrl("ws://h:8080/?lobby=Default&room=Turn3"))
        assertEquals("wss://game.malpy.de/?lobby=My%20Club&track=Pit", TrackUrl.fromRoomUrl("wss://game.malpy.de/?lobby=My%20Club&room=Pit&password=secret"))
        assertEquals("ws://h:8080/?track=Track", TrackUrl.fromRoomUrl("ws://h:8080/"))
        assertEquals("ws://h:8080/?lobby=Default&track=Track", TrackUrl.fromRoomUrl("ws://h:8080/?lobby=Default"))
        assertEquals("ws://h:8080/?track=Pit", TrackUrl.fromRoomUrl("ws://h:8080/?room=&track=Pit"))
    }

    @Test fun nameIsReadFromTheTrackUrl() {
        assertEquals("Turn3", TrackUrl.nameOf("ws://h:8080/?lobby=Default&track=Turn3"))
        assertEquals("Track", TrackUrl.nameOf("ws://h:8080/"))
        assertEquals("Track", TrackUrl.nameOf("ws://h:8080/?lobby=Default"))
    }
}
