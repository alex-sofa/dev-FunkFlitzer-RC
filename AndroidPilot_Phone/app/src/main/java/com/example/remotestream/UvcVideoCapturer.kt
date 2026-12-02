package com.example.remotestream

import android.content.Context
import android.hardware.usb.UsbConstants
import android.hardware.usb.UsbDevice
import android.os.Handler
import android.os.HandlerThread
import android.util.Log
import android.view.Surface
import com.serenegiant.usb.Size
import com.serenegiant.usb.USBMonitor
import com.serenegiant.usb.UVCCamera
import com.serenegiant.usb.UVCParam
import org.webrtc.CapturerObserver
import org.webrtc.SurfaceTextureHelper
import org.webrtc.VideoCapturer
import org.webrtc.VideoFrame
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

/**
 * A USB webcam (UVC class, plugged into the phone's USB-OTG port, usually through a hub together with the controller board)
 * as a libwebrtc [VideoCapturer]. Android's Camera2 does not see such cameras on most phones, so the UVC library (UVCAndroid)
 * talks to the webcam directly: it draws the pictures into the SurfaceTexture of the [SurfaceTextureHelper], and from there
 * the frames take the same road as those of a built-in camera.
 *
 * Only the low-level classes of the library are used (USBMonitor, UVCCamera). Its comfortable CameraHelper puts a GL renderer of
 * its own between the camera and the app; on the Huawei nova 5T that renderer never consumed a picture, so the library's preview
 * thread stalled after the first frame and nothing reached the app (no error anywhere).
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
    private var generation = 0             // library thread: a new value cancels the pending attempts

    override fun initialize(surfaceTextureHelper: SurfaceTextureHelper, applicationContext: Context, capturerObserver: CapturerObserver) {
        helper = surfaceTextureHelper
        context = applicationContext.applicationContext
        observer = capturerObserver
    }

    override fun startCapture(width: Int, height: Int, framerate: Int) {
        wantW = width; wantH = height; wantFps = framerate
        stopped = false
        requested = null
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
            val m = USBMonitor(ctx, listener, h)
            monitor = m
            m.register()    // reports devices that are already plugged in with onAttach
        } catch (e: Exception) {
            Log.e(TAG, "usb monitor failed", e)
            onState("error: ${e.message}")
            return
        }
        h.postDelayed({ if (!stopped && requested == null) onState("no usb webcam") }, ATTACH_WAIT_MS)
    }

    private val listener = object : USBMonitor.OnDeviceConnectListener {
        override fun onAttach(device: UsbDevice) {
            // The monitor reports every USB device (the controller board too): only take cameras, one at a time.
            if (stopped || requested != null || !isWebcam(device)) return
            requested = device.deviceName
            Log.i(TAG, "usb webcam %04x:%04x attached".format(device.vendorId, device.productId))
            onState("opening")
            monitor?.requestPermission(device)    // asks the user when needed, then calls onDeviceOpen
        }

        override fun onDeviceOpen(device: UsbDevice, ctrlBlock: USBMonitor.UsbControlBlock, createNew: Boolean) {
            if (stopped || device.deviceName != requested || surface != null) return
            try {
                open(ctrlBlock)
            } catch (e: Exception) {
                Log.e(TAG, "usb webcam could not be started", e)
                closeCamera()
                onState("error: ${e.message}")
            }
        }

        override fun onDeviceClose(device: UsbDevice, ctrlBlock: USBMonitor.UsbControlBlock) {
            // Not a reason to close: the library reports this for every camera object that is destroyed (an attempt that is given up).
        }

        override fun onDetach(device: UsbDevice) {
            if (stopped || device.deviceName != requested) return
            closeCamera()
            requested = null          // plugging it in again starts it again (onAttach)
            onState("disconnected")
        }

        override fun onCancel(device: UsbDevice) {
            if (stopped || device.deviceName != requested) return
            requested = null
            onState("error: USB permission for the webcam was refused")
        }
    }

    /** One way to run the webcam: a picture size / format and whether the library's bandwidth fix is on. */
    private data class Attempt(val size: Size, val quirks: Int)

    private fun open(ctrlBlock: USBMonitor.UsbControlBlock) {
        val help = helper ?: return
        val obs = observer ?: return
        // First look at what the webcam offers.
        val probe = UVCCamera(UVCParam())
        camera = probe
        val result = probe.open(ctrlBlock)
        check(result == 0) { "open failed ($result)" }
        val offered = probe.supportedSizeList.orEmpty()
        Log.i(TAG, "usb webcam offers: " + offered.joinToString { "${it.width}x${it.height}@${bestFps(it)} type ${it.type}" })
        probe.destroy(); camera = null
        val sizes = candidates(offered)
        check(sizes.isNotEmpty()) { "webcam offers no picture size" }
        val attempts = listOf(UVCCamera.UVC_QUIRK_FIX_BANDWIDTH, 0).flatMap { q -> sizes.map { Attempt(it, q) } }
        val s = Surface(help.surfaceTexture)
        surface = s
        help.setTextureSize(sizes[0].width, sizes[0].height)
        help.startListening { frame ->
            if (frames++ == 0L) Log.i(TAG, "usb webcam: first frame ${frame.buffer.width}x${frame.buffer.height}")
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
        val name = describe(a.size) + if (a.quirks != 0) " (bandwidth fix)" else ""
        onState("trying $name")
        val before = frames
        truncated = 0; sampled = 0
        val cam: UVCCamera
        try {
            cam = UVCCamera(UVCParam().also { it.quirks = a.quirks })
            camera = cam
            val result = cam.open(ctrlBlock)
            check(result == 0) { "open failed ($result)" }
            cam.setPreviewSize(a.size)
            helper?.setTextureSize(a.size.width, a.size.height)
            cam.setPreviewDisplay(surface)
            cam.startPreview()
            tune(cam)
            Log.i(TAG, "usb webcam: trying $name")
        } catch (e: Exception) {
            Log.w(TAG, "usb webcam: $name refused: ${e.message}")
            destroyCamera()
            tryAttempt(ctrlBlock, attempts, i + 1)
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
     * halves it): off, so the rate stays and the picture gets darker instead. Mains flicker filter for 50 Hz. A webcam without
     * these controls simply keeps its defaults.
     */
    private fun tune(cam: UVCCamera) {
        try {
            val c = cam.control ?: return
            c.updateAutoExposurePriorityLimit()
            val before = c.autoExposurePriority
            c.autoExposurePriority = 0
            c.updatePowerlineFrequencyLimit()
            c.powerlineFrequency = POWERLINE_50HZ
            Log.i(TAG, "usb webcam: exposure priority $before -> ${c.autoExposurePriority}, power line ${c.powerlineFrequency}")
        } catch (e: Exception) {
            Log.w(TAG, "usb webcam: settings not applied: ${e.message}")
        }
    }

    private fun describe(s: Size) = "${s.width}x${s.height} ${if (s.type == UVCCamera.UVC_VS_FRAME_MJPEG) "MJPEG" else "YUYV"} ${s.fps} fps"

    /**
     * Modes to try, best first. Raw YUYV before compressed MJPEG: on the Huawei nova 5T with a Logitech C270 the MJPEG modes
     * delivered no picture at all, raw ones work (with the exposure priority switched off, see [tune]: 640x480 at 20 fps). Modes
     * the USB link cannot carry are refused or arrive cut off, hence the steps down.
     */
    private fun candidates(offered: List<Size>): List<Size> {
        val mjpeg = UVCCamera.UVC_VS_FRAME_MJPEG
        fun find(w: Int, h: Int, compressed: Boolean, fps: Int): Size? {
            val src = offered.firstOrNull { it.width == w && it.height == h && (it.type == mjpeg) == compressed } ?: return null
            return src.clone().also { it.fps = UsbWebcamMode.fpsFor(src.fpsList.orEmpty(), fps, src.fps) }
        }
        val list = listOfNotNull(
            find(wantW, wantH, false, wantFps), find(432, 240, false, 30), find(640, 360, false, 15), find(320, 240, false, 30),
            find(640, 480, false, 10), find(320, 240, false, 15), find(160, 120, false, 15), find(320, 240, true, 30),
            chooseSize(offered),   // a webcam with none of the usual sizes
        )
        return list.distinctBy { listOf(it.width, it.height, it.type, it.fps) }
    }
    /** The webcam mode closest to what was asked for, as the library's own Size (with a fitting frame rate). */
    private fun chooseSize(sizes: List<Size>): Size? {
        val modes = sizes.map { UsbWebcamMode.Mode(it.width, it.height, bestFps(it), it.type == UVCCamera.UVC_VS_FRAME_MJPEG) }
        val best = UsbWebcamMode.pick(modes, wantW, wantH, wantFps) ?: return null
        val src = sizes[modes.indexOf(best)]
        return src.clone().also { it.fps = UsbWebcamMode.fpsFor(src.fpsList.orEmpty(), wantFps, src.fps) }
    }

    private fun bestFps(s: Size): Int = s.fpsList?.maxOrNull() ?: s.fps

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
        private const val POWERLINE_50HZ = 1       // UVC power line frequency control: 1 = 50 Hz, 2 = 60 Hz
        private const val MODE_WAIT_MS = 6000L     // the first data of a webcam arrives about 3 s after the start
        private const val MIN_FRAMES = 20L          // within MODE_WAIT_MS: even 5 fps gets there
        private const val SAMPLE_EVERY = 5L
        private const val BLACK_LUMA = 18          // black as the library leaves unfilled memory (video range black is 16)
        private const val MIN_FILL_PERCENT = 95    // less of the picture height than this = the mode arrives cut off
    }
}
