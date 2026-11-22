package com.example.remotestream

import android.annotation.SuppressLint
import android.content.Context
import android.hardware.camera2.CameraCaptureSession
import android.hardware.camera2.CameraCharacteristics
import android.hardware.camera2.CameraDevice
import android.hardware.camera2.CameraManager
import android.hardware.camera2.CaptureRequest
import android.media.MediaCodec
import android.media.MediaCodecInfo
import android.media.MediaFormat
import android.os.Bundle
import android.os.Handler
import android.os.HandlerThread
import android.util.Log
import android.util.Range
import android.util.Size
import android.view.Surface
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.ByteString.Companion.toByteString
import org.json.JSONObject
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger

/**
 * Track camera: the back camera films the track and ONE H.264 stream goes to the relay, which forwards it to every viewer
 * (lobby page and cockpit). No WebRTC here: Camera2 -> MediaCodec hardware encoder (input surface) -> WebSocket binary messages,
 * format in [TrackFrame]. The relay URL is the car's URL turned into a track URL by [TrackUrl.fromRoomUrl]; a track camera needs no password.
 *
 * While nobody watches (the relay reports the viewer count) no frames are sent; when the first viewer arrives a key frame is requested.
 */
class TrackStreamer(private val context: Context, private val listener: Listener) {

    interface Listener {
        fun onState(text: String)
        fun onViewers(count: Int)
        fun onStopped(reason: String)
    }

    private val client = OkHttpClient.Builder().pingInterval(10, TimeUnit.SECONDS).readTimeout(0, TimeUnit.MILLISECONDS).build()
    private var socket: WebSocket? = null
    private var thread: HandlerThread? = null
    private var handler: Handler? = null
    private var camera: CameraDevice? = null
    private var session: CameraCaptureSession? = null
    private var encoder: MediaCodec? = null
    private var inputSurface: Surface? = null
    private var drain: Thread? = null
    private val running = AtomicBoolean(false)
    private val viewers = AtomicInteger(0)
    @Volatile private var config: ByteArray? = null
    @Volatile private var size = Size(1280, 720)
    private var sentFrames = 0L

    /** Start filming and streaming to [trackUrl] (ws:// or wss:// URL with `track=<name>`). */
    @SuppressLint("MissingPermission")   // the caller checks the CAMERA permission before it starts
    fun start(trackUrl: String, targetWidth: Int = 1280, targetHeight: Int = 720, fps: Int = 30, bitrate: Int = 2_000_000) {
        if (!running.compareAndSet(false, true)) return
        val t = HandlerThread("track-camera").also { it.start() }
        thread = t
        val h = Handler(t.looper)
        handler = h
        try {
            val manager = context.getSystemService(Context.CAMERA_SERVICE) as CameraManager
            val id = manager.cameraIdList.firstOrNull {
                manager.getCameraCharacteristics(it).get(CameraCharacteristics.LENS_FACING) == CameraCharacteristics.LENS_FACING_BACK
            } ?: manager.cameraIdList.first()
            val map = manager.getCameraCharacteristics(id).get(CameraCharacteristics.SCALER_STREAM_CONFIGURATION_MAP)!!
            size = pickSize(map.getOutputSizes(MediaCodec::class.java), targetWidth, targetHeight)

            val format = MediaFormat.createVideoFormat(MediaFormat.MIMETYPE_VIDEO_AVC, size.width, size.height).apply {
                setInteger(MediaFormat.KEY_COLOR_FORMAT, MediaCodecInfo.CodecCapabilities.COLOR_FormatSurface)
                setInteger(MediaFormat.KEY_BIT_RATE, bitrate)
                setInteger(MediaFormat.KEY_FRAME_RATE, fps)
                setInteger(MediaFormat.KEY_I_FRAME_INTERVAL, 1)   // a key frame every second: a viewer that joins waits at most a second
                setInteger(MediaFormat.KEY_BITRATE_MODE, MediaCodecInfo.EncoderCapabilities.BITRATE_MODE_CBR)
                setInteger(MediaFormat.KEY_PRIORITY, 0)           // real time
            }
            val enc = MediaCodec.createEncoderByType(MediaFormat.MIMETYPE_VIDEO_AVC)
            enc.configure(format, null, null, MediaCodec.CONFIGURE_FLAG_ENCODE)
            inputSurface = enc.createInputSurface()
            enc.start()
            encoder = enc

            connect(trackUrl, fps)
            val surface = inputSurface!!
            drain = Thread({ drainLoop(enc) }, "track-encoder-drain").also { it.start() }

            manager.openCamera(id, object : CameraDevice.StateCallback() {
                override fun onOpened(device: CameraDevice) {
                    camera = device
                    try {
                        @Suppress("DEPRECATION")
                        device.createCaptureSession(listOf(surface), object : CameraCaptureSession.StateCallback() {
                            override fun onConfigured(s: CameraCaptureSession) {
                                session = s
                                val req = device.createCaptureRequest(CameraDevice.TEMPLATE_RECORD).apply {
                                    addTarget(surface)
                                    set(CaptureRequest.CONTROL_AE_TARGET_FPS_RANGE, Range(fps, fps))
                                }
                                s.setRepeatingRequest(req.build(), null, h)
                                listener.onState("Track camera filming ${size.width}x${size.height} at $fps fps")
                            }
                            override fun onConfigureFailed(s: CameraCaptureSession) = fail("camera session failed")
                        }, h)
                    } catch (e: Exception) { fail("camera: ${e.message}") }
                }
                override fun onDisconnected(device: CameraDevice) = fail("camera disconnected")
                override fun onError(device: CameraDevice, error: Int) = fail("camera error $error")
            }, h)
        } catch (e: Exception) {
            fail("start failed: ${e.message}")
        }
    }

    /** The supported size closest to the wanted one (same or similar aspect ratio first). */
    private fun pickSize(options: Array<Size>?, w: Int, h: Int): Size {
        val list = options?.toList().orEmpty()
        if (list.isEmpty()) return Size(w, h)
        val ratio = w.toDouble() / h
        return list.minByOrNull { Math.abs(it.width.toDouble() / it.height - ratio) * 100000 + Math.abs(it.width * it.height - w * h) / 1000.0 }!!
    }

    private fun connect(url: String, fps: Int) {
        val request = Request.Builder().url(url).build()
        socket = client.newWebSocket(request, object : WebSocketListener() {
            override fun onOpen(webSocket: WebSocket, response: Response) {
                webSocket.send(JSONObject().put("type", "info").put("width", size.width).put("height", size.height).put("fps", fps).toString())
                listener.onState("Track camera connected, no viewer yet")
            }

            override fun onMessage(webSocket: WebSocket, text: String) {
                try {
                    val m = JSONObject(text)
                    when (m.optString("type")) {
                        "viewers" -> {
                            val n = m.optInt("count")
                            val before = viewers.getAndSet(n)
                            listener.onViewers(n)
                            if (n > 0 && before == 0) requestKeyFrame()   // the first viewer: start the picture at once
                        }
                        "error" -> fail("server: ${m.optString("reason")}")
                    }
                } catch (e: Exception) {
                    Log.w(TAG, "Bad message: $text", e)
                }
            }

            override fun onClosed(webSocket: WebSocket, code: Int, reason: String) = fail("closed ($code) $reason")
            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) = fail("connection failed: ${t.message}")
        })
    }

    private fun requestKeyFrame() {
        try {
            encoder?.setParameters(Bundle().apply { putInt(MediaCodec.PARAMETER_KEY_REQUEST_SYNC_FRAME, 0) })
        } catch (e: Exception) { Log.w(TAG, "sync frame request failed", e) }
    }

    /** Encoder output -> relay. Frames are only sent while somebody watches, and a backed-up connection skips delta frames. */
    private fun drainLoop(enc: MediaCodec) {
        val info = MediaCodec.BufferInfo()
        var needKey = true
        while (running.get()) {
            val index = try { enc.dequeueOutputBuffer(info, 20_000) } catch (e: Exception) { break }
            if (index < 0) continue
            try {
                val buf = enc.getOutputBuffer(index)
                if (buf != null && info.size > 0) {
                    val data = ByteArray(info.size)
                    buf.position(info.offset); buf.limit(info.offset + info.size); buf.get(data)
                    if (info.flags and MediaCodec.BUFFER_FLAG_CODEC_CONFIG != 0) {
                        config = data                                        // SPS + PPS (Annex B), put in front of every key frame
                    } else {
                        val key = info.flags and MediaCodec.BUFFER_FLAG_KEY_FRAME != 0
                        val ws = socket
                        if (ws != null && viewers.get() > 0) {
                            if (ws.queueSize() > MAX_QUEUE_BYTES) needKey = true            // connection behind: wait for the next key frame
                            if (!needKey || key) {
                                needKey = false
                                ws.send(TrackFrame.build(key, info.presentationTimeUs, data, config).toByteString())
                                sentFrames++
                            }
                        } else {
                            needKey = true
                        }
                    }
                }
            } finally {
                enc.releaseOutputBuffer(index, false)
            }
        }
    }

    private val failed = AtomicBoolean(false)
    private fun fail(reason: String) {
        if (!running.get() || !failed.compareAndSet(false, true)) return
        listener.onStopped(reason)
    }

    /** Stops everything and releases the camera, the encoder and the connection. Safe to call twice. */
    fun stop() {
        running.set(false)
        try { session?.stopRepeating() } catch (e: Exception) { /* closing anyway */ }
        try { session?.close() } catch (e: Exception) { /* closing anyway */ }
        try { camera?.close() } catch (e: Exception) { /* closing anyway */ }
        session = null; camera = null
        try { drain?.join(500) } catch (e: Exception) { /* ignore */ }
        drain = null
        try { encoder?.stop() } catch (e: Exception) { /* ignore */ }
        try { encoder?.release() } catch (e: Exception) { /* ignore */ }
        encoder = null
        try { inputSurface?.release() } catch (e: Exception) { /* ignore */ }
        inputSurface = null
        try { socket?.close(1000, "stopped") } catch (e: Exception) { /* ignore */ }
        socket = null
        thread?.quitSafely(); thread = null; handler = null
        viewers.set(0); config = null
    }

    fun statusText(): String = "track camera ${size.width}x${size.height}, ${viewers.get()} watching, $sentFrames frames sent"

    companion object {
        private const val TAG = "TrackStreamer"
        private const val MAX_QUEUE_BYTES = 1_000_000L
    }
}
