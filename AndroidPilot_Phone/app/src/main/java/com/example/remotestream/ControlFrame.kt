package com.example.remotestream

/**
 * 6-byte control frame (see AndroidPilot_Bridge/README.md): SYNC 0xA5, seq, steer i8, throttle i8, flags, CRC-8(poly 0x07).
 * The browser sends these over the WebRTC data channel; the app re-encodes them for the USB serial link.
 */
object ControlFrame {
    const val SYNC = 0xA5
    const val LEN = 6
    const val FLAG_ARM = 0x01
    const val FLAG_LIGHTS = 0x02

    data class Command(val steer: Int, val throttle: Int, val flags: Int) {
        val armed get() = (flags and FLAG_ARM) != 0
        val lights get() = (flags and FLAG_LIGHTS) != 0
    }

    fun crc8(data: ByteArray, len: Int): Int {
        var crc = 0
        for (i in 0 until len) {
            crc = crc xor (data[i].toInt() and 0xFF)
            repeat(8) { crc = if (crc and 0x80 != 0) ((crc shl 1) xor 0x07) and 0xFF else (crc shl 1) and 0xFF }
        }
        return crc
    }

    fun encode(seq: Int, steer: Int, throttle: Int, flags: Int): ByteArray {
        val b = ByteArray(LEN)
        b[0] = SYNC.toByte()
        b[1] = seq.toByte()
        b[2] = steer.coerceIn(-100, 100).toByte()
        b[3] = throttle.coerceIn(-100, 100).toByte()
        b[4] = flags.toByte()
        b[5] = crc8(b, LEN - 1).toByte()
        return b
    }

    /** Returns the command if [data] is exactly one valid frame, else null. */
    fun decode(data: ByteArray): Command? {
        if (data.size != LEN) return null
        if ((data[0].toInt() and 0xFF) != SYNC) return null
        if (crc8(data, LEN - 1) != (data[5].toInt() and 0xFF)) return null
        return Command(
            steer = data[2].toInt().coerceIn(-100, 100),
            throttle = data[3].toInt().coerceIn(-100, 100),
            flags = data[4].toInt() and 0xFF,
        )
    }
}
