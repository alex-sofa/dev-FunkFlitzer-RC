package com.example.remotestream

import android.content.Context
import android.hardware.usb.UsbConstants
import android.hardware.usb.UsbDevice
import android.os.Handler
import android.os.HandlerThread
import android.util.Log
import android.view.Surface
import com.serenegiant.usb.USBMonitor
import com.serenegiant.usb.UVCCamera
import org.webrtc.CapturerObserver
import org.webrtc.SurfaceTextureHelper
import org.webrtc.VideoCapturer
import org.webrtc.VideoFrame
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

/**
 * A USB webcam (UVC class, plugged into the phone's USB-OTG port, usually through a hub together with the controller board)
 * as a libwebrtc [VideoCapturer]. Android's Camera2 does not see such cameras on most phones, so a UVC library talks to the
 * webcam directly: it draws the pictures into the SurfaceTexture of the [SurfaceTextureHelper], and from there the frames
 * take the same road as those of a built-in camera.
 *
 * The library is the saki4510t UVCCamera as built by AndroidUSBCamera 3.2.7 (AAR files in app/libs). It was chosen over UVCAndroid
 * because on the Huawei nova 5T it delivers MJPEG pictures complete up to 1280x960, which UVCAndroid does not (see the README).
 * Only its low-level classes are used (USBMonitor, UVCCamera).
 *
 * [onState] gets short texts for the debug overlay; those starting with "error", "disconnected" or "no usb webcam" mean that
 * there is no picture to expect (the caller then leaves the track out of the offer).
 * The USB permission dialog appears on the first use: tick "use by default" so it stays out of the way afterwards.
 */
class UvcVideoCapturer(private val onState: (String) -> Unit) : VideoCapturer {

    private var context: Context? = null
    private var helper: SurfaceTextureHelper? = null
    private var observer: CapturerObserver? = null

    // Everything that touches the library runs on this thread.
    private var thread: HandlerThread? = null
    private var handler: Handler? = null
    private var monitor: USBMonitor? = null
    private var camera: UVCCamera? = null
    private var surface: Surface? = null

    private var wantW = 640
    private var wantH = 480
    private var wantFps = 15
    @Volatile private var stopped = true
    private var requested: String? = null     // device name of the webcam asked for / in use
    @Volatile private var frames = 0L
    @Volatile private var truncated = 0      // sampled pictures of the running attempt that arrived cut off
    @Volatile private var sampled = 0
    @Volatile private var lastFill = 100     // percent of the picture height that arrived in the last sample
    @Volatile private var activeMode = "-"      // the mode being tried or running, for the statistics page
    @Volatile private var exposureText = "not set"
    @Volatile private var deliveredFps = 0.0    // pictures per second that really arrive from the webcam
    private var fpsWindowStart = 0L
    private var fpsWindowFrames = 0L
    private var exposureTried = false   // library thread: the exposure request is sent once per start
    private var generation = 0             // library thread: a new value cancels the pending attempts

    override fun initialize(surfaceTextureHelper: SurfaceTextureHelper, applicationContext: Context, capturerObserver: CapturerObserver) {
        helper = surfaceTextureHelper
        context = applicationContext.applicationContext
        observer = capturerObserver
    }

    /** Rows for the statistics page ("label|value"): format and size, measured rate, exposure setting, pictures that arrived cut off. */
    fun modeRows(): String =
        if (activeMode == "-") "usb mode|-\n" else
            "usb mode|$activeMode\n" +
            "usb rate|%.1f fps arrive from the webcam\n".format(deliveredFps) +
            "exposure|auto priority $exposureText\n" +
            "cut off|%d of %d checked pictures\n".format(truncated, sampled)
    override fun startCapture(width: Int, height: Int, framerate: Int) {
        wantW = width; wantH = height; wantFps = framerate
        stopped = false
        requested = null
        exposureTried = false
        onState("starting")
        val t = HandlerThread("uvc-webcam").also { it.start() }
        thread = t
        val h = Handler(t.looper)
        handler = h
        h.post { startMonitor(h) }
    }

    private fun startMonitor(h: Handler) {
        val ctx = context ?: return
        if (stopped) return
        try {
            val m = USBMonitor(ctx, listener)
            monitor = m
            m.register()    // reports devices that are already plugged in with onAttach
        } catch (e: Exception) {
            Log.e(TAG, "usb monitor failed", e)
            onState("error: ${e.message}")
            return
        }
        h.postDelayed({ if (!stopped && requested == null) onState("no usb webcam") }, ATTACH_WAIT_MS)
    }

    // The library calls these on a thread of its own: everything is handed over to the library thread.
    private val listener = object : USBMonitor.OnDeviceConnectListener {
        override fun onAttach(device: UsbDevice) {
            // The monitor reports every USB device (the controller board too): only take cameras, one at a time.
            if (stopped || requested != null || !isWebcam(device)) return
            requested = device.deviceName
            Log.i(TAG, "usb webcam %04x:%04x attached".format(device.vendorId, device.productId))
            onState("opening")
            monitor?.requestPermission(device)    // asks the user when needed, then calls onConnect
        }

        override fun onConnect(device: UsbDevice, ctrlBlock: USBMonitor.UsbControlBlock, createNew: Boolean) {
            if (stopped || device.deviceName != requested) return
            handler?.post {
                if (stopped || surface != null) return@post
                try {
                    open(ctrlBlock)
                } catch (e: Exception) {
                    Log.e(TAG, "usb webcam could not be started", e)
                    closeCamera()
                    onState("error: ${e.message}")
                }
            }
        }

        override fun onDisconnect(device: UsbDevice, ctrlBlock: USBMonitor.UsbControlBlock) {
            // Not a reason to close: the library reports this for every camera object that is destroyed (an attempt that is given up).
        }

        override fun onDetach(device: UsbDevice) {
            if (stopped || device.deviceName != requested) return
            requested = null          // plugging it in again starts it again (onAttach)
            handler?.post { closeCamera() }
            onState("disconnected")
        }

        override fun onCancel(device: UsbDevice) {
            if (stopped || device.deviceName != requested) return
            requested = null
            onState("error: USB permission for the webcam was refused")
        }
    }

    /** One way to run the webcam: a picture size, a frame rate and the format (compressed MJPEG or raw YUYV). */
    private data class Attempt(val width: Int, val height: Int, val fps: Int, val mjpeg: Boolean)

    private fun open(ctrlBlock: USBMonitor.UsbControlBlock) {
        val help = helper ?: return
        val obs = observer ?: return
        val attempts = candidates()
        val s = Surface(help.surfaceTexture)
        surface = s
        help.setTextureSize(attempts[0].width, attempts[0].height)
        help.startListening { frame ->
            if (frames++ == 0L) Log.i(TAG, "usb webcam: first frame ${frame.buffer.width}x${frame.buffer.height}")
            val now = android.os.SystemClock.elapsedRealtime()
            if (now - fpsWindowStart >= 1000) {
                if (fpsWindowStart > 0) deliveredFps = (frames - fpsWindowFrames) * 1000.0 / (now - fpsWindowStart)
                fpsWindowStart = now; fpsWindowFrames = frames
            }
            if (frames % SAMPLE_EVERY == 0L) sample(frame)
            obs.onFrameCaptured(frame)
        }
        obs.onCapturerStarted(true)
        tryAttempt(ctrlBlock, attempts, 0)
    }

    /**
     * Is this picture cut off? When the USB link cannot carry a mode, only the upper part of each picture arrives and the rest stays
     * exactly black (a real scene has noise there). Runs on the SurfaceTextureHelper thread, which may read the texture back.
     */
    private fun sample(frame: VideoFrame) {
        val i420 = try { frame.buffer.toI420() } catch (e: Exception) { Log.w(TAG, "sample", e); null } ?: return
        try {
            val y = i420.dataY
            // A row the camera never filled is one flat black; a real row, even in a dark room, has noise.
            fun empty(row: Int): Boolean {
                val first = y.get(row * i420.strideY).toInt() and 0xFF
                if (first > BLACK_LUMA) return false
                for (col in 4 until i420.width step 4) if ((y.get(row * i420.strideY + col).toInt() and 0xFF) != first) return false
                return true
            }
            var last = i420.height - 1
            while (last >= 0 && empty(last)) last -= 4
            if (last < 0) return                       // all flat black (lens covered): nothing to judge
            sampled++
            lastFill = (last + 1) * 100 / i420.height
            if (lastFill < MIN_FILL_PERCENT) truncated++
        } finally {
            i420.release()
        }
    }

    /** Runs attempts[i]; if the pictures do not keep coming within [MODE_WAIT_MS] the camera is reopened with the next one. */
    private fun tryAttempt(ctrlBlock: USBMonitor.UsbControlBlock, attempts: List<Attempt>, i: Int) {
        if (stopped) return
        val gen = generation
        if (i >= attempts.size) { onState("error: the webcam delivers no pictures in any mode (cable / power?)"); return }
        val a = attempts[i]
        val name = describe(a)
        activeMode = "$name asked"
        onState("trying $name")
        val before = frames
        truncated = 0; sampled = 0
        val cam: UVCCamera
        try {
            if (!exposureTried) { exposureTried = true; exposurePriorityOff(ctrlBlock) }
            cam = UVCCamera()
            camera = cam
            cam.open(ctrlBlock)
            cam.setPreviewSize(a.width, a.height, a.fps, a.fps, if (a.mjpeg) UVCCamera.FRAME_FORMAT_MJPEG else UVCCamera.FRAME_FORMAT_YUYV, UVCCamera.DEFAULT_BANDWIDTH)
            helper?.setTextureSize(a.width, a.height)
            cam.setPreviewDisplay(surface)
            cam.startPreview()
            tune(cam)
            Log.i(TAG, "usb webcam: trying $name")
        } catch (e: Exception) {
            Log.w(TAG, "usb webcam: $name refused: ${e.message}")
            destroyCamera()
            handler?.postDelayed({ if (gen == generation) tryAttempt(ctrlBlock, attempts, i + 1) }, 300)
            return
        }
        handler?.postDelayed({
            if (stopped || gen != generation || camera !== cam) return@postDelayed
            val got = frames - before
            val cut = sampled > 0 && truncated * 2 > sampled
            if (got >= MIN_FRAMES && !cut) { Log.i(TAG, "usb webcam: RUNNING $name, $got frames, $truncated of $sampled samples cut off"); onState("running"); return@postDelayed }
            Log.w(TAG, "usb webcam: no steady picture in $name ($got frames, $truncated of $sampled samples cut off)")
            destroyCamera()
            handler?.postDelayed({ if (gen == generation) tryAttempt(ctrlBlock, attempts, i + 1) }, 500)
        }, MODE_WAIT_MS)
    }

    /**
     * Webcam settings for a driving picture. "Auto exposure priority" lets a webcam lower its frame rate in dim light (a C270
     * halves it): off, so the rate stays and the picture gets darker instead. The library has no call for it, so it is sent as a
     * plain UVC control request on a connection of its own. Android only lets a connection send a request to an interface it has
     * claimed, and the library claims that interface while it runs: so this must happen before the library opens the camera.
     * The webcam keeps the setting. A webcam without the control simply keeps its default.
     */
    private fun exposurePriorityOff(ctrlBlock: USBMonitor.UsbControlBlock) {
        Log.i(TAG, "usb webcam: setting the exposure priority")
        var conn: android.hardware.usb.UsbDeviceConnection? = null
        var claimed: android.hardware.usb.UsbInterface? = null
        try {
            val usb = context?.getSystemService(Context.USB_SERVICE) as? android.hardware.usb.UsbManager ?: run { Log.w(TAG, "usb webcam: no USB service"); return }
            val device = ctrlBlock.device
            conn = usb.openDevice(device) ?: run { Log.w(TAG, "usb webcam: no connection for the exposure setting"); return }
            val terminal = UvcDescriptors.findCameraTerminal(conn.rawDescriptors) ?: run { Log.w(TAG, "usb webcam: no camera terminal found"); return }
            val intf = (0 until device.interfaceCount).map { device.getInterface(it) }.firstOrNull { it.id == terminal.controlInterface }
                ?: run { Log.w(TAG, "usb webcam: control interface ${terminal.controlInterface} not found"); return }
            if (!conn.claimInterface(intf, true)) { Log.w(TAG, "usb webcam: control interface busy"); return }
            claimed = intf
            val value = UvcDescriptors.value(UvcDescriptors.CT_AE_PRIORITY_CONTROL)
            val index = UvcDescriptors.index(terminal)
            val buf = ByteArray(1)
            val read = conn.controlTransfer(UvcDescriptors.REQUEST_TYPE_GET, UvcDescriptors.GET_CUR, value, index, buf, 1, CONTROL_TIMEOUT_MS)
            val before = if (read == 1) buf[0].toInt() else -1
            val sent = conn.controlTransfer(UvcDescriptors.REQUEST_TYPE_SET, UvcDescriptors.SET_CUR, value, index, byteArrayOf(0), 1, CONTROL_TIMEOUT_MS)
            Log.i(TAG, "usb webcam: exposure priority $before -> 0 (request result $sent)")
            exposureText = if (sent >= 0) "off (was ${if (before == 1) "on" else if (before == 0) "off" else "?"})" else "unchanged (request refused)"
        } catch (e: Exception) {
            Log.w(TAG, "usb webcam: exposure priority not applied: ${e.message}")
        } finally {
            try { claimed?.let { conn?.releaseInterface(it) }; conn?.close() } catch (e: Exception) { Log.w(TAG, "usb webcam: closing the control connection", e) }
        }
    }

    private fun tune(cam: UVCCamera) {
        try { cam.setPowerlineFrequency(POWERLINE_50HZ) } catch (e: Exception) { Log.w(TAG, "usb webcam: power line setting not applied: ${e.message}") }   // mains flicker filter for 50 Hz
    }
    private fun describe(a: Attempt) = "${a.width}x${a.height} ${if (a.mjpeg) "MJPEG" else "YUYV"} ${a.fps} fps"

    /**
     * Modes to try, best first. Compressed MJPEG at the wanted size comes first (complete pictures with this library on the Huawei
     * nova 5T), then raw YUYV, then smaller sizes. A mode the webcam does not have is refused at once and the next one is taken.
     */
    private fun candidates(): List<Attempt> {
        val list = listOf(
            Attempt(wantW, wantH, wantFps, true), Attempt(wantW, wantH, wantFps, false),
            Attempt(640, 480, 20, true), Attempt(640, 480, 10, false),
            Attempt(320, 240, 30, true), Attempt(320, 240, 30, false),
            Attempt(160, 120, 15, true),
        )
        return list.distinct()
    }

    private fun isWebcam(d: UsbDevice): Boolean =
        d.deviceClass == UsbConstants.USB_CLASS_VIDEO ||
            (0 until d.interfaceCount).any { d.getInterface(it).interfaceClass == UsbConstants.USB_CLASS_VIDEO }

    /** Library thread. Frees the camera; the surface and the monitor stay. */
    private fun destroyCamera() {
        val cam = camera ?: return
        camera = null
        try { cam.stopPreview() } catch (e: Exception) { Log.w(TAG, "stopPreview", e) }
        try { cam.destroy() } catch (e: Exception) { Log.w(TAG, "destroy", e) }
    }

    /** Library thread. Stops the pictures and frees camera and surface. */
    private fun closeCamera() {
        generation++   // no pending attempt may reopen it
        destroyCamera()
        if (surface == null) return
        try { helper?.stopListening() } catch (e: Exception) { Log.w(TAG, "stopListening", e) }
        surface?.release(); surface = null
    }

    override fun stopCapture() {
        if (stopped) return
        stopped = true
        val h = handler ?: return
        val done = CountDownLatch(1)
        h.post {
            closeCamera()
            try { monitor?.unregister(); monitor?.destroy() } catch (e: Exception) { Log.w(TAG, "usb monitor", e) }
            monitor = null
            done.countDown()
        }
        // The camera must be gone before the caller disposes of the SurfaceTextureHelper.
        if (!done.await(CLOSE_WAIT_MS, TimeUnit.MILLISECONDS)) Log.w(TAG, "usb webcam: closing takes long")
        thread?.quitSafely(); thread = null; handler = null
        observer?.onCapturerStopped()
    }

    override fun changeCaptureFormat(width: Int, height: Int, framerate: Int) {
        // The picture size of a webcam is fixed while it runs; the sender scales and drops frames (adaptOutputFormat).
    }

    override fun dispose() { stopCapture() }

    override fun isScreencast() = false

    companion object {
        private const val TAG = "UvcVideoCapturer"
        private const val ATTACH_WAIT_MS = 4000L
        private const val CLOSE_WAIT_MS = 2000L
        private const val CONTROL_TIMEOUT_MS = 500
        private const val POWERLINE_50HZ = 1       // UVC power line frequency control: 1 = 50 Hz, 2 = 60 Hz
        private const val MODE_WAIT_MS = 6000L     // the first data of a webcam arrives about 3 s after the start
        private const val MIN_FRAMES = 20L          // within MODE_WAIT_MS: even 5 fps gets there
        private const val SAMPLE_EVERY = 5L
        private const val BLACK_LUMA = 18          // black as the library leaves unfilled memory (video range black is 16)
        private const val MIN_FILL_PERCENT = 95    // less of the picture height than this = the mode arrives cut off
    }
}
