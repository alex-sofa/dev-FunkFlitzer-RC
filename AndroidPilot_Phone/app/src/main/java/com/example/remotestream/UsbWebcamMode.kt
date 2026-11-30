package com.example.remotestream

import kotlin.math.abs

/** Picks the mode of a USB webcam (UVC) that comes closest to the wanted picture. Pure, so it can be tested without a camera. */
object UsbWebcamMode {

    /** One size a webcam offers. [fps] is the rate of the mode, [mjpeg] tells compressed (true) from raw YUYV (false). */
    data class Mode(val width: Int, val height: Int, val fps: Int, val mjpeg: Boolean)

    /**
     * Lower score = better: the aspect ratio matters most, then the size, then a frame rate below the wanted one (raw modes
     * of big sizes often only do 5 to 10 fps over USB 2). At equal quality compressed modes win: they use less USB bandwidth.
     */
    fun score(m: Mode, w: Int, h: Int, fps: Int): Double {
        val aspect = abs(m.width.toDouble() / m.height - w.toDouble() / h)
        val area = abs(m.width.toLong() * m.height - w.toLong() * h) / 1000.0
        val slow = maxOf(0, fps - m.fps) * 15.0
        return aspect * 1000 + area + slow + (if (m.mjpeg) 0.0 else 5.0)
    }

    fun pick(modes: List<Mode>, w: Int, h: Int, fps: Int): Mode? =
        modes.filter { it.width > 0 && it.height > 0 }.minByOrNull { score(it, w, h, fps) }

    /** The frame rate to ask for: the wanted one if the mode offers it, else the closest one it does offer. */
    fun fpsFor(offered: List<Int>, wanted: Int, fallback: Int): Int =
        offered.filter { it > 0 }.minByOrNull { abs(it - wanted) } ?: fallback
}
