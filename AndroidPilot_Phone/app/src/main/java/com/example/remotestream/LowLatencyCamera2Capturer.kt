package com.example.remotestream

import android.annotation.SuppressLint
import android.content.Context
import android.graphics.SurfaceTexture
import android.hardware.camera2.CameraCaptureSession
import android.hardware.camera2.CameraCharacteristics
import android.hardware.camera2.CameraConstrainedHighSpeedCaptureSession
import android.hardware.camera2.CameraDevice
import android.hardware.camera2.CameraManager
import android.hardware.camera2.CaptureRequest
import android.hardware.camera2.CaptureResult
import android.hardware.camera2.TotalCaptureResult
import android.hardware.camera2.params.OutputConfiguration
import android.hardware.camera2.params.StreamConfigurationMap
import android.os.Build
import android.os.Handler
import android.os.HandlerThread
import android.os.SystemClock
import android.util.Log
import android.util.Range
import android.util.Size
import android.view.Surface
import android.view.Surface.ROTATION_180
import android.view.Surface.ROTATION_270
import android.view.Surface.ROTATION_90
import android.view.WindowManager
import org.webrtc.CameraFrameCompat
import org.webrtc.CapturerObserver
import org.webrtc.SurfaceTextureHelper
import org.webrtc.VideoCapturer
import org.webrtc.VideoFrame
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import kotlin.math.abs

/**
 * EXPERIMENTAL acquisition path (the baseline is libwebrtc's own Camera2 capturer, see AndroidPilot_Phone/BASELINE.md).
 *
 * Same output as the baseline (GL texture frames into the same VideoSource), but the camera session is
 * configured by us so that processing which adds frames of delay can be switched off:
 *   - video stabilization OFF (digital stabilization buffers frames),
 *   - noise reduction / edge enhancement / tonemap / aberration / hot pixel / shading on FAST (or OFF),
 *   - TEMPLATE_PREVIEW instead of TEMPLATE_RECORD,
 *   - fixed AE fps range (30,30) when the camera offers it, so exposure cannot grow in dim light.
 * It also measures the camera side: exposure time and the time from the start of the sensor exposure until
 * the capture result arrives ("sensor->result"), shown in the app's debug panel.
 *
 * Only the settings the camera reports as available are applied; the applied list is shown in [statusLine].
 */
class LowLatencyCamera2Capturer(
    private val cameraId: String,
    /** > 0: use the camera's constrained high-speed mode at about this rate (e.g. 120 or 240). */
    private val highSpeedFps: Int = 0,
    /** A lens behind the logical camera [cameraId] to film with (Android 9+), see [CameraPick]. Not with high speed. */
    private val physicalId: String? = null,
    /** Zoom ratio (Android 11+); below 1 the phone switches to its wider lens. */
    private val zoomRatio: Float? = null,
) : VideoCapturer {

    private var appContext: Context? = null
    private var helper: SurfaceTextureHelper? = null
    private var observer: CapturerObserver? = null

    private var thread: HandlerThread? = null
    private var handler: Handler? = null
    private var device: CameraDevice? = null
    private var session: CameraCaptureSession? = null
    private var surface: Surface? = null

    private var sensorOrientation = 0
    private var frontFacing = false
    private var timestampIsRealtime = false

    @Volatile private var sizeText = "-"
    @Volatile private var rangeText = "-"
    @Volatile private var appliedText = ""
    @Volatile private var exposureMs = 0.0
    @Volatile private var frameDurationMs = 0.0
    @Volatile private var sensorToResultMs = 0.0
    @Volatile private var framesDelivered = 0L
    @Volatile private var error: String? = null

    override fun initialize(h: SurfaceTextureHelper, ctx: Context, o: CapturerObserver) {
        helper = h
        appContext = ctx.applicationContext
        observer = o
    }

    @SuppressLint("MissingPermission") // CAMERA is requested by MainActivity before streaming starts
    override fun startCapture(width: Int, height: Int, framerate: Int) {
        val ctx = appContext ?: return
        val t = HandlerThread("LowLatencyCamera").also { it.start() }
        thread = t
        val h = Handler(t.looper)
        handler = h
        val started = CountDownLatch(1)
        h.post {
            try {
                open(ctx, width, height, framerate, started)
            } catch (e: Exception) {
                fail("open failed: ${e.message}", e, started)
            }
        }
        if (!started.await(6, TimeUnit.SECONDS)) Log.e(TAG, "camera start timed out")
    }

    @SuppressLint("MissingPermission")
    private fun open(ctx: Context, width: Int, height: Int, fps: Int, started: CountDownLatch) {
        val manager = ctx.getSystemService(Context.CAMERA_SERVICE) as CameraManager
        val ch = manager.getCameraCharacteristics(cameraId)
        // Sizes and mounting angle are those of the lens that films.
        val lens = physicalId?.let { manager.getCameraCharacteristics(it) } ?: ch
        sensorOrientation = lens.get(CameraCharacteristics.SENSOR_ORIENTATION) ?: 0
        frontFacing = ch.get(CameraCharacteristics.LENS_FACING) == CameraCharacteristics.LENS_FACING_FRONT
        timestampIsRealtime = ch.get(CameraCharacteristics.SENSOR_INFO_TIMESTAMP_SOURCE) ==
            CameraCharacteristics.SENSOR_INFO_TIMESTAMP_SOURCE_REALTIME

        val map = lens.get(CameraCharacteristics.SCALER_STREAM_CONFIGURATION_MAP)
            ?: return fail("no stream configuration map", null, started)
        val size: Size
        val range: Range<Int>
        if (highSpeedFps > 0) {
            val hs = chooseHighSpeed(map, highSpeedFps)
                ?: return fail("this camera offers no constrained high-speed mode", null, started)
            size = hs.first
            range = hs.second
        } else {
            size = chooseSize(map.getOutputSizes(SurfaceTexture::class.java), width, height)
            range = chooseFpsRange(ch.get(CameraCharacteristics.CONTROL_AE_AVAILABLE_TARGET_FPS_RANGES), fps)
        }
        sizeText = "${size.width}x${size.height}"
        rangeText = "${range.lower}-${range.upper}"

        val h = helper ?: return fail("not initialized", null, started)
        h.setTextureSize(size.width, size.height)
        val s = Surface(h.surfaceTexture)
        surface = s
        h.startListening { frame -> deliver(frame) }

        manager.openCamera(cameraId, object : CameraDevice.StateCallback() {
            override fun onOpened(d: CameraDevice) {
                device = d
                createSession(ch, d, s, range, started)
            }

            override fun onDisconnected(d: CameraDevice) {
                d.close()
                fail("camera disconnected", null, started)
            }

            override fun onError(d: CameraDevice, code: Int) {
                d.close()
                fail("camera error $code", null, started)
            }
        }, handler)
    }

    /**
     * Constrained high-speed session: one surface, fixed fps range from the camera's high-speed list.
     * Only a minimal request is allowed here (no per-frame processing controls), the camera pipeline decides the rest.
     */
    @Suppress("DEPRECATION") // createConstrainedHighSpeedCaptureSession works on API 26..35
    private fun createHighSpeedSession(
        ch: CameraCharacteristics, d: CameraDevice, s: Surface, range: Range<Int>, started: CountDownLatch,
    ) {
        d.createConstrainedHighSpeedCaptureSession(listOf(s), object : CameraCaptureSession.StateCallback() {
            override fun onConfigured(cs: CameraCaptureSession) {
                session = cs
                try {
                    val hs = cs as CameraConstrainedHighSpeedCaptureSession
                    val b = d.createCaptureRequest(CameraDevice.TEMPLATE_RECORD)
                    b.addTarget(s)
                    b.set(CaptureRequest.CONTROL_MODE, CaptureRequest.CONTROL_MODE_AUTO)
                    b.set(CaptureRequest.CONTROL_AE_MODE, CaptureRequest.CONTROL_AE_MODE_ON)
                    b.set(CaptureRequest.CONTROL_AE_TARGET_FPS_RANGE, range)
                    val af = ch.get(CameraCharacteristics.CONTROL_AF_AVAILABLE_MODES)
                    if (af?.contains(CaptureRequest.CONTROL_AF_MODE_CONTINUOUS_VIDEO) == true) {
                        b.set(CaptureRequest.CONTROL_AF_MODE, CaptureRequest.CONTROL_AF_MODE_CONTINUOUS_VIDEO)
                    }
                    val burst = hs.createHighSpeedRequestList(b.build())
                    appliedText = "high-speed session, burst of ${burst.size}"
                    Log.i(TAG, "high-speed request: size=$sizeText ae=$rangeText burst=${burst.size}")
                    hs.setRepeatingBurst(burst, resultCallback, handler)
                    observer?.onCapturerStarted(true)
                } catch (e: Exception) {
                    fail("high-speed start failed: ${e.message}", e, started)
                    return
                }
                started.countDown()
            }

            override fun onConfigureFailed(cs: CameraCaptureSession) {
                fail("high-speed session configuration failed", null, started)
            }
        }, handler)
    }

    @Suppress("DEPRECATION") // createCaptureSession(List<Surface>, ...) works on API 26..35
    private fun createSession(
        ch: CameraCharacteristics, d: CameraDevice, s: Surface, range: Range<Int>, started: CountDownLatch,
    ) {
        if (highSpeedFps > 0) return createHighSpeedSession(ch, d, s, range, started)
        val callback = object : CameraCaptureSession.StateCallback() {
            override fun onConfigured(cs: CameraCaptureSession) {
                session = cs
                try {
                    cs.setRepeatingRequest(buildRequest(ch, d, s, range), resultCallback, handler)
                    observer?.onCapturerStarted(true)
                } catch (e: Exception) {
                    fail("setRepeatingRequest failed: ${e.message}", e, started)
                    return
                }
                started.countDown()
            }

            override fun onConfigureFailed(cs: CameraCaptureSession) {
                fail("session configuration failed", null, started)
            }
        }
        try {
            if (physicalId != null && Build.VERSION.SDK_INT >= 28) {
                val output = OutputConfiguration(s).apply { setPhysicalCameraId(physicalId) }
                d.createCaptureSessionByOutputConfigurations(listOf(output), callback, handler)
            } else d.createCaptureSession(listOf(s), callback, handler)
        } catch (e: Exception) {
            fail("session refused: ${e.message}", e, started)
        }
    }

    private fun buildRequest(
        ch: CameraCharacteristics, d: CameraDevice, s: Surface, range: Range<Int>,
    ): CaptureRequest {
        val applied = ArrayList<String>()
        val b = d.createCaptureRequest(CameraDevice.TEMPLATE_PREVIEW)
        b.addTarget(s)
        b.set(CaptureRequest.CONTROL_MODE, CaptureRequest.CONTROL_MODE_AUTO)
        b.set(CaptureRequest.CONTROL_AE_MODE, CaptureRequest.CONTROL_AE_MODE_ON)
        b.set(CaptureRequest.CONTROL_AE_TARGET_FPS_RANGE, range)
        val af = ch.get(CameraCharacteristics.CONTROL_AF_AVAILABLE_MODES)
        if (af?.contains(CaptureRequest.CONTROL_AF_MODE_CONTINUOUS_VIDEO) == true) {
            b.set(CaptureRequest.CONTROL_AF_MODE, CaptureRequest.CONTROL_AF_MODE_CONTINUOUS_VIDEO)
        }
        if (zoomRatio != null && Build.VERSION.SDK_INT >= 30) {
            b.set(CaptureRequest.CONTROL_ZOOM_RATIO, zoomRatio)
            applied.add("zoom=$zoomRatio")
        }
        if (physicalId != null) applied.add("lens=$physicalId")

        fun pick(key: CaptureRequest.Key<Int>, available: IntArray?, prefer: IntArray, name: String) {
            val v = prefer.firstOrNull { available?.contains(it) == true } ?: return
            b.set(key, v)
            applied.add("$name=$v")
        }
        pick(
            CaptureRequest.CONTROL_VIDEO_STABILIZATION_MODE,
            ch.get(CameraCharacteristics.CONTROL_AVAILABLE_VIDEO_STABILIZATION_MODES),
            intArrayOf(CaptureRequest.CONTROL_VIDEO_STABILIZATION_MODE_OFF), "stab",
        )
        pick(
            CaptureRequest.NOISE_REDUCTION_MODE,
            ch.get(CameraCharacteristics.NOISE_REDUCTION_AVAILABLE_NOISE_REDUCTION_MODES),
            intArrayOf(CaptureRequest.NOISE_REDUCTION_MODE_FAST, CaptureRequest.NOISE_REDUCTION_MODE_OFF), "nr",
        )
        pick(
            CaptureRequest.EDGE_MODE,
            ch.get(CameraCharacteristics.EDGE_AVAILABLE_EDGE_MODES),
            intArrayOf(CaptureRequest.EDGE_MODE_FAST, CaptureRequest.EDGE_MODE_OFF), "edge",
        )
        pick(
            CaptureRequest.TONEMAP_MODE,
            ch.get(CameraCharacteristics.TONEMAP_AVAILABLE_TONE_MAP_MODES),
            intArrayOf(CaptureRequest.TONEMAP_MODE_FAST), "tone",
        )
        pick(
            CaptureRequest.COLOR_CORRECTION_ABERRATION_MODE,
            ch.get(CameraCharacteristics.COLOR_CORRECTION_AVAILABLE_ABERRATION_MODES),
            intArrayOf(
                CaptureRequest.COLOR_CORRECTION_ABERRATION_MODE_FAST,
                CaptureRequest.COLOR_CORRECTION_ABERRATION_MODE_OFF,
            ), "aber",
        )
        pick(
            CaptureRequest.HOT_PIXEL_MODE,
            ch.get(CameraCharacteristics.HOT_PIXEL_AVAILABLE_HOT_PIXEL_MODES),
            intArrayOf(CaptureRequest.HOT_PIXEL_MODE_FAST, CaptureRequest.HOT_PIXEL_MODE_OFF), "hot",
        )
        pick(
            CaptureRequest.SHADING_MODE,
            ch.get(CameraCharacteristics.SHADING_AVAILABLE_MODES),
            intArrayOf(CaptureRequest.SHADING_MODE_FAST, CaptureRequest.SHADING_MODE_OFF), "shade",
        )
        appliedText = applied.joinToString(" ").ifEmpty { "none available" }
        Log.i(TAG, "request: size=$sizeText ae=$rangeText applied=$appliedText")
        return b.build()
    }

    private val resultCallback = object : CameraCaptureSession.CaptureCallback() {
        override fun onCaptureCompleted(
            s: CameraCaptureSession, request: CaptureRequest, result: TotalCaptureResult,
        ) {
            val sensorTs = result.get(CaptureResult.SENSOR_TIMESTAMP) ?: return
            val now = if (timestampIsRealtime) SystemClock.elapsedRealtimeNanos() else System.nanoTime()
            val ms = (now - sensorTs) / 1e6
            sensorToResultMs = if (sensorToResultMs == 0.0) ms else sensorToResultMs * 0.9 + ms * 0.1
            exposureMs = (result.get(CaptureResult.SENSOR_EXPOSURE_TIME) ?: 0L) / 1e6
            frameDurationMs = (result.get(CaptureResult.SENSOR_FRAME_DURATION) ?: 0L) / 1e6
        }
    }

    /** Called on the SurfaceTextureHelper thread for every camera frame. */
    private fun deliver(frame: VideoFrame) {
        val obs = observer ?: return
        // Same per-frame step as libwebrtc's Camera2Session: rotate the texture matrix by -sensorOrientation
        // (mirror for front), then tag the frame with the display-dependent rotation. The helper retains the
        // source buffer; the helper that owns `frame` releases it after this callback.
        val buf = CameraFrameCompat.applySensorTransform(frame.buffer, frontFacing, sensorOrientation)
        val out = VideoFrame(buf, frameRotation(), frame.timestampNs)
        obs.onFrameCaptured(out)
        out.release()
        framesDelivered++
    }

    /** Clockwise rotation the consumer must apply to show the sensor image upright (same rule as libwebrtc). */
    @Suppress("DEPRECATION")
    private fun frameRotation(): Int {
        val wm = appContext?.getSystemService(Context.WINDOW_SERVICE) as? WindowManager
        val deviceDegrees = when (wm?.defaultDisplay?.rotation) {
            ROTATION_90 -> 90
            ROTATION_180 -> 180
            ROTATION_270 -> 270
            else -> 0
        }
        return if (frontFacing) (sensorOrientation + deviceDegrees) % 360
        else (sensorOrientation - deviceDegrees + 360) % 360
    }

    override fun stopCapture() {
        val h = handler
        if (h != null) {
            val closed = CountDownLatch(1)
            h.post {
                try { session?.stopRepeating() } catch (e: Exception) { Log.w(TAG, "stopRepeating", e) }
                try { session?.close() } catch (e: Exception) { Log.w(TAG, "session.close", e) }
                session = null
                try { device?.close() } catch (e: Exception) { Log.w(TAG, "device.close", e) }
                device = null
                closed.countDown()
            }
            closed.await(3, TimeUnit.SECONDS)
        }
        helper?.stopListening()
        surface?.release(); surface = null
        thread?.quitSafely(); thread = null; handler = null
        observer?.onCapturerStopped()
    }

    override fun changeCaptureFormat(width: Int, height: Int, framerate: Int) {
        stopCapture()
        startCapture(width, height, framerate)
    }

    override fun dispose() {
        if (thread != null) stopCapture()
    }

    override fun isScreencast() = false

    /** Camera start error, or null. */
    fun lastError(): String? = error

    private var lastFpsMs = 0L
    private var lastFpsFrames = 0L
    private var deliveredFps = 0.0

    /** Lines for the debug panel; call about once a second (it also derives the delivered frame rate). */
    fun statusLine(): String {
        error?.let { return "cam   EXPERIMENTAL FAILED: $it" }
        val now = SystemClock.elapsedRealtime()
        if (lastFpsMs != 0L && now > lastFpsMs) {
            deliveredFps = (framesDelivered - lastFpsFrames) * 1000.0 / (now - lastFpsMs)
        }
        lastFpsMs = now; lastFpsFrames = framesDelivered
        val kind = if (highSpeedFps > 0) "HIGH-SPEED" else "low-latency"
        return "cam   $kind  exposure %.1f ms   sensor->result %.0f ms   frame %.1f ms\n".format(
            exposureMs, sensorToResultMs, frameDurationMs) +
            "      %s  AE %s  into GL %.0f fps  (%d frames)\n      %s".format(
                sizeText, rangeText, deliveredFps, framesDelivered, appliedText)
    }

    private fun fail(message: String, e: Exception?, started: CountDownLatch) {
        error = message
        Log.e(TAG, message, e)
        observer?.onCapturerStarted(false)
        started.countDown()
    }

    private fun chooseSize(sizes: Array<Size>?, w: Int, h: Int): Size {
        if (sizes.isNullOrEmpty()) return Size(w, h)
        sizes.firstOrNull { it.width == w && it.height == h }?.let { return it }
        return sizes.minByOrNull { abs(it.width - w) + abs(it.height - h) }!!
    }

    /**
     * Best (size, fps range) of the camera's high-speed list for [target] fps: the range whose upper bound is
     * closest to the target, fixed ranges (lower == upper) preferred, then the size closest to 1280x720.
     * Null when the camera has no high-speed sizes at all.
     */
    private fun chooseHighSpeed(map: StreamConfigurationMap, target: Int): Pair<Size, Range<Int>>? {
        var best: Pair<Size, Range<Int>>? = null
        var bestScore = Long.MAX_VALUE
        for (size in map.highSpeedVideoSizes) {
            for (r in map.getHighSpeedVideoFpsRangesFor(size)) {
                val score = abs(r.upper - target) * 1_000_000L +
                    (if (r.lower == r.upper) 0L else 500_000L) +
                    abs(size.width.toLong() * size.height - 1280L * 720L) / 10
                if (score < bestScore) { bestScore = score; best = Pair(size, r) }
            }
        }
        return best
    }

    /** Prefer exactly [fps,fps]; else the range ending at fps with the highest floor; else the closest upper bound. */
    private fun chooseFpsRange(ranges: Array<Range<Int>>?, fps: Int): Range<Int> {
        if (ranges.isNullOrEmpty()) return Range(fps, fps)
        ranges.firstOrNull { it.lower == fps && it.upper == fps }?.let { return it }
        ranges.filter { it.upper == fps }.maxByOrNull { it.lower }?.let { return it }
        return ranges.minByOrNull { abs(it.upper - fps) * 1000 + (it.upper - it.lower) }!!
    }

    companion object {
        private const val TAG = "LowLatencyCamera"
    }
}
