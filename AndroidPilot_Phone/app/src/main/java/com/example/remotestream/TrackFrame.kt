package com.example.remotestream

/**
 * Track camera helpers (no Android classes, so they are unit tested on the JVM).
 *
 * Frame sent to the relay (binary WebSocket message), see Relay/server.js "track cameras":
 *   byte 0: 1 = key frame (SPS + PPS first), 0 = delta frame;   bytes 1-8: capture time in microseconds, big endian;
 *   rest: one H.264 access unit in Annex B form (start codes), exactly what MediaCodec delivers.
 */
object TrackFrame {
    const val HEADER_BYTES = 9

    /** The 9 byte header. */
    fun header(key: Boolean, timestampUs: Long): ByteArray {
        val h = ByteArray(HEADER_BYTES)
        h[0] = if (key) 1 else 0
        for (i in 0 until 8) h[1 + i] = (timestampUs ushr (8 * (7 - i))).toByte()
        return h
    }

    /**
     * A frame message. For a key frame the encoder's SPS / PPS (the codec-config buffer, Annex B) go in front of the picture, so every key frame
     * can start a viewer on its own.
     */
    fun build(key: Boolean, timestampUs: Long, data: ByteArray, config: ByteArray?): ByteArray {
        val prefix = if (key && config != null) config else ByteArray(0)
        val out = ByteArray(HEADER_BYTES + prefix.size + data.size)
        header(key, timestampUs).copyInto(out)
        prefix.copyInto(out, HEADER_BYTES)
        data.copyInto(out, HEADER_BYTES + prefix.size)
        return out
    }
}

/** Turns the URL of a car ("ws://host:8080/?lobby=Default&room=car1&password=...") into the URL of a track camera. */
object TrackUrl {
    const val DEFAULT_NAME = "Track"

    /**
     * `room=<name>` becomes `track=<name>` (the room field is the camera's name; "Track" when there is none). A password is dropped: track
     * cameras join a lobby without one. The lobby is kept. Everything else is left as it is.
     */
    fun fromRoomUrl(url: String): String {
        val q = url.indexOf('?')
        val base = if (q < 0) url else url.substring(0, q)
        val params = (if (q < 0) emptyList() else url.substring(q + 1).split('&')).filter { it.isNotEmpty() }
        var name: String? = null
        val kept = ArrayList<String>()
        for (p in params) {
            val key = p.substringBefore('=')
            val value = if (p.contains('=')) p.substringAfter('=') else ""
            when (key) {
                "room" -> if (name == null && value.isNotEmpty()) name = value
                "track" -> if (value.isNotEmpty()) name = value
                "password" -> Unit
                else -> kept.add(p)
            }
        }
        kept.add("track=" + (name ?: DEFAULT_NAME))
        return base + "?" + kept.joinToString("&")
    }

    /** The camera's name in a track URL (or "Track"). */
    fun nameOf(url: String): String {
        val q = url.indexOf('?')
        if (q < 0) return DEFAULT_NAME
        for (p in url.substring(q + 1).split('&')) if (p.startsWith("track=") && p.length > 6) return p.substring(6)
        return DEFAULT_NAME
    }
}
