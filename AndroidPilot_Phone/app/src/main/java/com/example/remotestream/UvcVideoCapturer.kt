package com.example.remotestream

import android.content.Context
import android.hardware.usb.UsbDevice
import android.os.Handler
import android.os.Looper
import android.util.Log
import android.view.Surface
import com.herohan.uvcapp.CameraHelper
import com.herohan.uvcapp.ICameraHelper
import com.serenegiant.usb.Size
import com.serenegiant.usb.UVCCamera
import org.webrtc.CapturerObserver
import org.webrtc.SurfaceTextureHelper
import org.webrtc.VideoCapturer

/**
 * A USB webcam (UVC class, plugged into the phone's USB-OTG port, usually through a hub together with the controller board)
 * as a libwebrtc [VideoCapturer]. Android's Camera2 does not see such cameras on most phones, so the UVC library (UVCAndroid)
 * talks to the webcam directly and draws its pictures into the SurfaceTexture of the [SurfaceTextureHelper]; from there the
 * frames take the same road as those of a built-in camera.
 *
 * [onState] gets short texts for the debug overlay; those starting with "error", "disconnected" or "no usb webcam" mean that
 * there is no picture to expect (the caller then leaves the track out of the offer).
 * The USB permission dialog appears on the first use: tick "use by default" so it stays out of the way afterwards.
 */
class UvcVideoCapturer(private val onState: (String) -> Unit) : VideoCapturer {

    private val main = Handler(Looper.getMainLooper())
    private var helper: SurfaceTextureHelper? = null
    private var observer: CapturerObserver? = null
    private var uvc: ICameraHelper? = null
    private var surface: Surface? = null
    private var wantW = 640
    private var wantH = 480
    private var wantFps = 15
    private var selected = false
    @Volatile private var stopped = true
    private var deviceName = ""

    override fun initialize(surfaceTextureHelper: SurfaceTextureHelper, applicationContext: Context, capturerObserver: CapturerObserver) {
        helper = surfaceTextureHelper
        observer = capturerObserver
    }

    override fun startCapture(width: Int, height: Int, framerate: Int) {
        wantW = width; wantH = height; wantFps = framerate
        stopped = false
        selected = false
        onState("starting")
        main.post { open() }
    }

    private fun open() {
        if (stopped) return
        val h: ICameraHelper = CameraHelper()
        uvc = h
        h.setStateCallback(object : ICameraHelper.StateCallback {
            override fun onAttach(device: UsbDevice) {
                if (stopped || selected) return
                selected = true
                deviceName = "%04x:%04x".format(device.vendorId, device.productId)
                onState("opening")
                h.selectDevice(device)    // asks for the USB permission when needed, then calls onDeviceOpen
            }

            override fun onDeviceOpen(device: UsbDevice, isFirstOpen: Boolean) {
                if (stopped) return
                val size = chooseSize(h)
                if (size == null) { onState("error: webcam offers no picture size"); return }
                h.openCamera(size)
            }

            override fun onCameraOpen(device: UsbDevice) {
                if (stopped) return
                val sz = h.previewSize
                val helperNow = helper ?: return
                val obs = observer ?: return
                helperNow.setTextureSize(sz.width, sz.height)
                val s = Surface(helperNow.surfaceTexture)
                surface = s
                // Frames from the webcam are drawn into this surface; the helper hands them over as ready GL texture frames.
                helperNow.startListening { frame -> obs.onFrameCaptured(frame) }
                h.addSurface(s, false)
                h.startPreview()
                obs.onCapturerStarted(true)
                onState("running")
                Log.i(TAG, "usb webcam $deviceName running at ${sz.width}x${sz.height}")
            }

            override fun onCameraClose(device: UsbDevice) { if (!stopped) onState("closed") }
            override fun onDeviceClose(device: UsbDevice) {}
            override fun onDetach(device: UsbDevice) {
                if (stopped) return
                selected = false
                onState("disconnected")   // plugging it in again starts it again (onAttach)
            }
            override fun onCancel(device: UsbDevice) {
                if (stopped) return
                selected = false
                onState("error: USB permission for the webcam was refused")
            }
            override fun onError(device: UsbDevice, e: com.herohan.uvcapp.CameraException) {
                Log.e(TAG, "usb webcam error: ${e.message}")
                if (!stopped) onState("error: ${e.message}")
            }
        })
        // The library reports devices that are already plugged in with onAttach a moment after the callback is set. If it does
        // not, say so instead of staying silent.
        main.postDelayed({
            if (!stopped && !selected) {
                val first = h.deviceList.firstOrNull()
                if (first != null) {
                    selected = true
                    deviceName = "%04x:%04x".format(first.vendorId, first.productId)
                    h.selectDevice(first)
                } else onState("no usb webcam")
            }
        }, ATTACH_WAIT_MS)
    }

    /** The webcam mode closest to what was asked for, as the library's own Size (with a fitting frame rate). */
    private fun chooseSize(h: ICameraHelper): Size? {
        val sizes = h.supportedSizeList.orEmpty()
        val modes = sizes.map { UsbWebcamMode.Mode(it.width, it.height, bestFps(it), it.type == UVCCamera.UVC_VS_FRAME_MJPEG) }
        val best = UsbWebcamMode.pick(modes, wantW, wantH, wantFps) ?: return null
        val src = sizes[modes.indexOf(best)]
        return src.clone().also { it.fps = UsbWebcamMode.fpsFor(src.fpsList.orEmpty(), wantFps, src.fps) }
    }

    private fun bestFps(s: Size): Int = s.fpsList?.maxOrNull() ?: s.fps

    override fun stopCapture() {
        stopped = true
        val h = uvc
        val s = surface
        uvc = null; surface = null
        val work = Runnable {
            try { helper?.stopListening() } catch (e: Exception) { Log.w(TAG, "stopListening", e) }
            if (h != null) {
                try { if (s != null) h.removeSurface(s) } catch (e: Exception) { Log.w(TAG, "removeSurface", e) }
                try { h.stopPreview() } catch (e: Exception) { Log.w(TAG, "stopPreview", e) }
                try { h.closeCamera() } catch (e: Exception) { Log.w(TAG, "closeCamera", e) }
                try { h.release() } catch (e: Exception) { Log.w(TAG, "release", e) }
            }
            try { s?.release() } catch (_: Exception) {}
            observer?.onCapturerStopped()
        }
        if (Looper.myLooper() == Looper.getMainLooper()) work.run() else main.post(work)
    }

    override fun changeCaptureFormat(width: Int, height: Int, framerate: Int) {
        // The picture size of a webcam is fixed while it runs; the sender scales and drops frames (adaptOutputFormat).
    }

    override fun dispose() { if (!stopped) stopCapture() }

    override fun isScreencast() = false

    companion object {
        private const val TAG = "UvcVideoCapturer"
        private const val ATTACH_WAIT_MS = 4000L
    }
}
