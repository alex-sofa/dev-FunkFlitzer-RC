package com.example.remotestream

import android.content.Context
import android.util.Log
import org.json.JSONArray
import org.json.JSONObject
import org.webrtc.Camera2Enumerator
import org.webrtc.CapturerObserver
import org.webrtc.VideoFrame
import org.webrtc.DataChannel
import org.webrtc.VideoCapturer
import java.nio.ByteBuffer
import org.webrtc.DefaultVideoDecoderFactory
import org.webrtc.DefaultVideoEncoderFactory
import org.webrtc.EglBase
import org.webrtc.IceCandidate
import org.webrtc.MediaConstraints
import org.webrtc.PeerConnection
import org.webrtc.PeerConnectionFactory
import org.webrtc.RTCStatsReport
import org.webrtc.RtpParameters
import org.webrtc.RtpTransceiver
import org.webrtc.SdpObserver
import org.webrtc.SessionDescription
import org.webrtc.SurfaceTextureHelper
import org.webrtc.SurfaceViewRenderer
import org.webrtc.VideoSource
import org.webrtc.VideoTrack
import org.webrtc.RtpCapabilities

/**
 * Owns the whole send path: Camera2 -> SurfaceTexture -> HW MediaCodec encoder -> RTP.
 *
 * Latency-relevant choices:
 *  - Hardware encoder via DefaultVideoEncoderFactory (zero-copy GL texture path,
 *    because the factory is given the shared EGL context).
 *  - H.264 preferred (widest HW encoder support); falls back to whatever the receiver offers.
 *  - MAINTAIN_FRAMERATE: under congestion drop resolution, not frame rate/responsiveness.
 *  - Bitrate capped (MAX_BITRATE_BPS) so the encoder can't build up a queue the link can't drain.
 *  - 720p60 requested; libwebrtc picks the closest format the camera supports.
 */
class WebRtcStreamer(
    private val context: Context,
    private val signaling: SignalingClient,
    private val listener: Listener,
) {
    interface Listener {
        fun onState(text: String)
        fun onStats(text: String)
        /** The hardware H.264 encoder did not start for the USB webcam track (no frame encoded although the camera delivers): restart with VP8. */
        fun onUsbH264Failed() {}
    }

    private val eglBase: EglBase = EglBase.create()

    private var factory: PeerConnectionFactory? = null
    private var peerConnection: PeerConnection? = null
    private var capturer: VideoCapturer? = null
    private var surfaceHelper: SurfaceTextureHelper? = null

    /**
     * [CameraMode.BASELINE] = libwebrtc's own Camera2 capturer (see AndroidPilot_Phone/BASELINE.md); the other modes use
     * [LowLatencyCamera2Capturer]. Must be set before [start].
     */
    var cameraMode = CameraMode.BASELINE

    /** Which camera films the main picture; the "rear-view" second camera is then the one looking the other way. Set before [start]. */
    var cameraChoice = CameraChoice.REGULAR
    private var mainFront = false
    private var lensText = ""
    private val mainHandler = android.os.Handler(android.os.Looper.getMainLooper())
    private var mainWatchdog: Runnable? = null
    @Volatile private var mainFrames = 0L

    /**
     * Remote control: when true the sender creates an unordered, unreliable data channel "control" that carries
     * [ControlFrame]s from the browser. Off by default so the baseline SDP is unchanged. Set before [start].
     */
    var controlEnabled = false
    var onControlCommand: ((ControlFrame.Command) -> Unit)? = null
    private var controlChannel: DataChannel? = null

    /** Sensor data (accelerometer, GPS) for the cockpit: data channel "telemetry", app -> browser. Off by default. */
    var telemetryEnabled = false
    private var telemetryChannel: DataChannel? = null

    /**
     * Rear-view picture: the phone's front camera (looks backwards when the back camera looks forward) as a second,
     * small video track (240p, at most 5 fps, VP8 so it never competes for the hardware H.264 encoder). Off by default.
     */
    var rearCameraEnabled = false

    /**
     * Second stream from a USB webcam (UVC) on the phone's USB-OTG port, instead of the front camera. It takes the place of the
     * rear-view track (same track id and msid, VP8): the relay and the cockpit show it as the second picture. Bigger and faster
     * than the mirror (see USB_*), but still capped so it never takes room from the main picture. Off by default. Set before [start].
     */
    var usbWebcamEnabled = false

    /**
     * Codec of the USB webcam track: true = H.264 on the hardware encoder (no CPU load, cleaner picture), false = VP8 in software.
     * A phone has only a few hardware encoder sessions and the main picture holds one: if the second does not start,
     * [Listener.onUsbH264Failed] is called and the app restarts with this set to false.
     */
    var usbH264 = true
    private var usbEncStall = 0
    private var usbFailReported = false
    private val secondEnabled get() = rearCameraEnabled || usbWebcamEnabled
    private val secondFps get() = if (usbWebcamEnabled) USB_FPS else REAR_FPS
    private val secondMaxBitrate get() = if (usbWebcamEnabled) USB_MAX_BITRATE_BPS else REAR_MAX_BITRATE_BPS
    private var rearCapturer: VideoCapturer? = null
    private var rearHelper: SurfaceTextureHelper? = null
    private var rearSource: VideoSource? = null
    private var rearTrack: VideoTrack? = null
    @Volatile private var rearState = "-"
    private var prevRearBytes = 0.0
    private val rearEvents = object : org.webrtc.CameraVideoCapturer.CameraEventsHandler {
        // An error or disconnect is kept: the camera closes right after it and must not hide the cause.
        override fun onCameraError(errorDescription: String) {
            Log.e(TAG, "rear camera error: $errorDescription"); rearState = "error: $errorDescription"
            listener.onState(
                if (errorDescription.contains("too many", ignoreCase = true))
                    "This phone cannot run front and back camera at once. Switch \"Rear-view camera\" off: use the USB webcam, or a second phone as rear view."
                else "Rear-view camera unavailable on this phone: $errorDescription"
            )
        }
        override fun onCameraDisconnected() { Log.e(TAG, "rear camera disconnected"); rearState = "disconnected" }
        override fun onCameraFreezed(errorDescription: String) {
            Log.e(TAG, "rear camera frozen: $errorDescription"); rearState = "frozen: $errorDescription"
        }
        override fun onCameraOpening(cameraName: String) { Log.i(TAG, "rear camera opening: $cameraName"); rearState = "opening" }
        override fun onFirstFrameAvailable() { Log.i(TAG, "rear camera: first frame"); rearState = "running" }
        override fun onCameraClosed() {
            Log.i(TAG, "rear camera closed (was: $rearState)")
            if (!rearState.startsWith("error") && !rearState.startsWith("disconnected") && !rearState.startsWith("frozen")) {
                rearState = "closed"
            }
        }
    }
    private var videoSource: VideoSource? = null
    private var videoTrack: VideoTrack? = null
    private var previewView: SurfaceViewRenderer? = null
    private var previewEnabled = true
    private var pcGeneration = 0 // bumped for every new PeerConnection

    // For the debug overlay.
    @Volatile private var peerState = "-"
    @Volatile private var iceState = "-"
    private var prevFramesEncoded = 0.0
    private var prevFramesCaptured = 0.0
    private var prevPacketsSent = 0.0
    private var prevRetransmitted = 0.0

    // Replaced by the relay's list (including TURN) when it answers our join.
    private var iceServers: List<PeerConnection.IceServer> = listOf(
        PeerConnection.IceServer.builder("stun:stun.l.google.com:19302").createIceServer()
    )

    private var lastBytes = 0L
    private var lastStatsTs = 0L

    fun initPreview(view: SurfaceViewRenderer) {
        previewView = view
        view.init(eglBase.eglBaseContext, null)
        view.setMirror(false)
        view.setEnableHardwareScaler(true)
    }

    fun start() {
        val initOptions = PeerConnectionFactory.InitializationOptions.builder(context)
            .createInitializationOptions()
        PeerConnectionFactory.initialize(initOptions)
        // Native libwebrtc log (ICE gathering, network enumeration) to logcat, tag "org.webrtc.Logging".
        // Must come after initialize(): it loads the native library this call needs.
        org.webrtc.Logging.enableLogToDebugOutput(org.webrtc.Logging.Severity.LS_INFO)

        val encoderFactory = DefaultVideoEncoderFactory(
            eglBase.eglBaseContext,
            /* enableIntelVp8Encoder = */ true,
            /* enableH264HighProfile = */ true,
        )
        val decoderFactory = DefaultVideoDecoderFactory(eglBase.eglBaseContext)

        factory = PeerConnectionFactory.builder()
            // On this phone (EMUI 10) libwebrtc's Android network monitor reports 0 networks, so no ICE
            // candidates are gathered at all. Without the monitor it enumerates interfaces itself.
            .setOptions(PeerConnectionFactory.Options().apply { disableNetworkMonitor = true })
            .setVideoEncoderFactory(encoderFactory)
            .setVideoDecoderFactory(decoderFactory)
            .createPeerConnectionFactory()

        // The peer connection is created lazily in onPeerJoined(), after the relay has
        // delivered its ICE server list (STUN + short-lived TURN credentials).
        startCapture()
    }

    /** ICE servers from the relay's "joined" message: [{urls:[..]|"..", username?, credential?}]. */
    fun setIceServers(servers: JSONArray) {
        val list = ArrayList<PeerConnection.IceServer>()
        for (i in 0 until servers.length()) {
            val s = servers.optJSONObject(i) ?: continue
            val urls = ArrayList<String>()
            when (val u = s.opt("urls")) {
                is JSONArray -> for (j in 0 until u.length()) urls.add(u.getString(j))
                is String -> urls.add(u)
            }
            if (urls.isEmpty()) continue
            val builder = PeerConnection.IceServer.builder(urls)
            if (s.has("username")) builder.setUsername(s.getString("username"))
            if (s.has("credential")) builder.setPassword(s.getString("credential"))
            list.add(builder.createIceServer())
        }
        if (list.isNotEmpty()) iceServers = list
    }

    private fun startCapture() {
        val f = factory ?: return
        val enumerator = Camera2Enumerator(context)
        val cameras = CameraSelector.cameras(context)
        Log.i(TAG, "cameras: " + cameras.joinToString { it.summary() })
        if (cameraChoice != CameraChoice.REGULAR && CameraSelector.pick(cameraChoice, cameras) == null) {
            listener.onState("This phone offers apps no ${cameraChoice.label} camera: using the regular one")
        }
        var attempts = CameraSelector.attempts(cameraChoice, cameras, cameraMode)
        if (attempts.isEmpty()) {
            // Android described no camera: take what libwebrtc lists.
            val name = enumerator.deviceNames.firstOrNull { enumerator.isBackFacing(it) }
                ?: enumerator.deviceNames.firstOrNull()
                ?: run { listener.onState("No camera found"); return }
            attempts = listOf(CameraAttempt(CameraPick(name), cameraMode))
        }
        surfaceHelper = SurfaceTextureHelper.create("CaptureThread", eglBase.eglBaseContext)
        videoSource = f.createVideoSource(/* isScreencast = */ false)
        if (cameraMode.highSpeedFps > 0) {
            // The camera runs at 120/240 fps; only cameraMode.sendFps frames per second go on to the encoder.
            // The source drops frames before scaling/encoding, and scales 1080p high-speed output down to 720p.
            videoSource!!.adaptOutputFormat(CAPTURE_WIDTH, CAPTURE_HEIGHT, cameraMode.sendFps)
        }
        startMainCamera(enumerator, attempts, 0)

        videoTrack = f.createVideoTrack(MAIN_TRACK_ID, videoSource).also {
            it.setEnabled(true)
            if (previewEnabled) previewView?.let { v -> it.addSink(v) }
        }
        if (secondEnabled) startRearCamera(f, enumerator)
    }

    /**
     * Films the main picture with attempts[index]. While further attempts exist the start is supervised: a camera that reports an
     * error or delivers no picture within [CAMERA_WAIT_MS] is replaced by the next one (phones differ in what really works).
     * The last attempt, and the only one of the regular camera in the baseline mode, runs exactly as before, unsupervised.
     */
    private fun startMainCamera(enumerator: Camera2Enumerator, attempts: List<CameraAttempt>, index: Int) {
        val source = videoSource ?: return
        val (pick, mode) = attempts[index]
        // A wide lens without a camera id of its own needs our own camera session; high-speed modes cannot be combined with it.
        val cap = if (pick.needsOwnSession) LowLatencyCamera2Capturer(pick.id, 0, pick.physicalId, pick.zoomRatio)
        else if (mode.experimental) LowLatencyCamera2Capturer(pick.id, mode.highSpeedFps)
        else enumerator.createCapturer(pick.id, null)
        capturer = cap
        mainFront = enumerator.isFrontFacing(pick.id)
        lensText = "${cameraChoice.name.lowercase()}: ${pick.describe()}"
        Log.i(TAG, "main camera $lensText, mode ${mode.name}")

        val supervised = index < attempts.lastIndex
        mainFrames = 0
        val observer = if (!supervised) source.capturerObserver else object : CapturerObserver {
            override fun onCapturerStarted(success: Boolean) = source.capturerObserver.onCapturerStarted(success)
            override fun onCapturerStopped() = source.capturerObserver.onCapturerStopped()
            override fun onFrameCaptured(frame: VideoFrame) { mainFrames++; source.capturerObserver.onFrameCaptured(frame) }
        }
        val thrown = try {
            cap.initialize(surfaceHelper, context, observer)
            cap.startCapture(CAPTURE_WIDTH, CAPTURE_HEIGHT, CAPTURE_FPS)
            null
        } catch (e: Exception) {
            if (!supervised) throw e
            e.message ?: e.javaClass.simpleName
        }
        val failure = thrown ?: (cap as? LowLatencyCamera2Capturer)?.lastError()
        if (!supervised) { if (failure != null) listener.onState("Camera: $failure"); return }

        fun next(reason: String) {
            Log.w(TAG, "${pick.describe()} did not work ($reason), trying ${attempts[index + 1].pick.describe()}")
            listener.onState("${pick.describe()} did not work ($reason), trying ${attempts[index + 1].pick.describe()}")
            try { cap.stopCapture() } catch (e: InterruptedException) { Log.w(TAG, "stopCapture interrupted", e) }
            cap.dispose()
            startMainCamera(enumerator, attempts, index + 1)
        }
        if (failure != null) return next(failure)
        val check = Runnable { if (capturer === cap && mainFrames == 0L) next("no picture") }
        mainWatchdog = check
        mainHandler.postDelayed(check, CAMERA_WAIT_MS)
    }

    /**
     * Second camera as a small low-rate track: the phone's front camera, or the USB webcam. Both are VideoCapturers, the rest of
     * the path is the same. A failure only affects this track.
     */
    private fun startRearCamera(f: PeerConnectionFactory, enumerator: Camera2Enumerator) {
        val usb = usbWebcamEnabled
        val name = if (usb) "usb" else enumerator.deviceNames.firstOrNull { enumerator.isFrontFacing(it) != mainFront }
        if (name == null) { rearState = "no second camera"; return }
        val w = if (usb) USB_WIDTH else REAR_WIDTH
        val h = if (usb) USB_HEIGHT else REAR_HEIGHT
        try {
            rearState = "starting"
            val cap = if (usb) UvcVideoCapturer { text ->
                rearState = text
                if (text.startsWith("error")) listener.onState("USB webcam: $text")
            } else enumerator.createCapturer(name, rearEvents)
            val helper = SurfaceTextureHelper.create("RearCaptureThread", eglBase.eglBaseContext)
            val source = f.createVideoSource(false)
            // Whatever rate the camera picks, at most secondFps frames per second reach the encoder.
            source.adaptOutputFormat(w, h, secondFps)
            cap.initialize(helper, context, source.capturerObserver)
            cap.startCapture(w, h, secondFps)
            rearCapturer = cap; rearHelper = helper; rearSource = source
            rearTrack = f.createVideoTrack(REAR_TRACK_ID, source).also { it.setEnabled(true) }
        } catch (e: Exception) {
            Log.e(TAG, "rear camera failed", e)
            rearState = "failed: ${e.message}"
        }
    }

    private fun stopRearCamera() {
        try { rearCapturer?.stopCapture() } catch (e: InterruptedException) { Log.w(TAG, "rear stopCapture interrupted", e) }
        rearCapturer?.dispose(); rearCapturer = null
        rearTrack?.dispose(); rearTrack = null
        rearSource?.dispose(); rearSource = null
        rearHelper?.dispose(); rearHelper = null
    }

    /**
     * Preview on/off at runtime. With the sink removed the camera frames are no longer drawn
     * to the screen at all (no extra GL pass, no compositing); the encoder path is unaffected.
     */
    fun setPreviewEnabled(enabled: Boolean) {
        previewEnabled = enabled
        val view = previewView ?: return
        val track = videoTrack ?: return
        if (enabled) {
            track.addSink(view)
        } else {
            track.removeSink(view)
            view.clearImage()
        }
    }

    private fun createPeerConnection() {
        val f = factory ?: return

        val config = PeerConnection.RTCConfiguration(iceServers).apply {
            sdpSemantics = PeerConnection.SdpSemantics.UNIFIED_PLAN
            continualGatheringPolicy = PeerConnection.ContinualGatheringPolicy.GATHER_CONTINUALLY
            // Keep media bundled on one transport; fewer ports, faster setup.
            bundlePolicy = PeerConnection.BundlePolicy.MAXBUNDLE
            rtcpMuxPolicy = PeerConnection.RtcpMuxPolicy.REQUIRE
            // Lets libwebrtc lower encode load if the phone runs hot (thermal throttling).
            enableCpuOveruseDetection = true
        }

        // Callbacks of an already replaced connection (its close() reports late) must not
        // overwrite the state of the current one.
        val generation = ++pcGeneration

        peerConnection = f.createPeerConnection(config, object : PeerConnection.Observer {
            override fun onIceCandidate(c: IceCandidate) {
                Log.d(TAG, "local candidate (gen $generation, current $pcGeneration): ${c.sdp}")
                if (generation != pcGeneration) return
                signaling.send(
                    JSONObject()
                        .put("type", "candidate")
                        .put("sdpMid", c.sdpMid)
                        .put("sdpMLineIndex", c.sdpMLineIndex)
                        .put("candidate", c.sdp)
                )
            }

            override fun onConnectionChange(state: PeerConnection.PeerConnectionState) {
                Log.d(TAG, "peer connection: $state (gen $generation, current $pcGeneration)")
                if (generation != pcGeneration) return
                peerState = state.name
                listener.onState("Peer: $state")
                if (state == PeerConnection.PeerConnectionState.CONNECTED) {
                    applySenderTuning()
                }
            }

            override fun onSignalingChange(s: PeerConnection.SignalingState) {
                Log.d(TAG, "signaling state: $s (gen $generation)")
            }
            override fun onIceConnectionChange(s: PeerConnection.IceConnectionState) {
                Log.d(TAG, "ICE: $s (gen $generation, current $pcGeneration)")
                if (generation != pcGeneration) return
                iceState = s.name
            }
            override fun onIceConnectionReceivingChange(b: Boolean) {}
            override fun onIceGatheringChange(s: PeerConnection.IceGatheringState) {
                Log.d(TAG, "ICE gathering: $s (gen $generation)")
            }
            override fun onIceCandidatesRemoved(c: Array<out IceCandidate>) {}
            override fun onAddStream(s: org.webrtc.MediaStream) {}
            override fun onRemoveStream(s: org.webrtc.MediaStream) {}
            override fun onDataChannel(d: org.webrtc.DataChannel) {}
            override fun onRenegotiationNeeded() {}
            override fun onAddTrack(r: org.webrtc.RtpReceiver, s: Array<out org.webrtc.MediaStream>) {}
        })

        val pc = peerConnection ?: return
        // Stream ids only when a second video track exists, so the browser can tell them apart; without the rear
        // camera the SDP stays exactly as in the baseline.
        // A rear track whose camera could not be opened would only show black in the browser: leave it out.
        val rearUsable = !(rearState.startsWith("error") || rearState.startsWith("failed") ||
            rearState.startsWith("disconnected") || rearState.startsWith("no front") || rearState.startsWith("no usb"))
        val rearTrackNow = if (rearUsable) rearTrack else null
        val transceiver = pc.addTransceiver(
            videoTrack,
            if (rearTrackNow != null)
                RtpTransceiver.RtpTransceiverInit(RtpTransceiver.RtpTransceiverDirection.SEND_ONLY, listOf("main"))
            else RtpTransceiver.RtpTransceiverInit(RtpTransceiver.RtpTransceiverDirection.SEND_ONLY)
        )
        preferH264(f, transceiver)
        if (rearTrackNow != null) {
            val rearTransceiver = pc.addTransceiver(
                rearTrackNow,
                RtpTransceiver.RtpTransceiverInit(RtpTransceiver.RtpTransceiverDirection.SEND_ONLY, listOf("rear"))
            )
            preferCodec(f, rearTransceiver, if (usbWebcamEnabled && usbH264) "H264" else "VP8")
        }
        if (controlEnabled) createControlChannel(pc)
        if (telemetryEnabled) createTelemetryChannel(pc)
        // Start the bandwidth estimator high instead of at ~300 kbps (which means 640x360 for the first
        // seconds) and keep a floor under it.
        pc.setBitrate(MIN_BITRATE_BPS, START_BITRATE_BPS, MAX_BITRATE_BPS)
    }

    /** Unordered + no retransmits: a late steering command is useless, only the newest one matters. */
    private fun createControlChannel(pc: PeerConnection) {
        val init = DataChannel.Init().apply { ordered = false; maxRetransmits = 0 }
        val dc = pc.createDataChannel("control", init) ?: run { Log.w(TAG, "createDataChannel failed"); return }
        dc.registerObserver(object : DataChannel.Observer {
            override fun onBufferedAmountChange(previousAmount: Long) {}
            override fun onStateChange() { Log.d(TAG, "control channel: ${dc.state()}") }
            override fun onMessage(buffer: DataChannel.Buffer) {
                if (!buffer.binary) return
                val bytes = ByteArray(buffer.data.remaining())
                buffer.data.get(bytes)
                ControlFrame.decode(bytes)?.let { onControlCommand?.invoke(it) }
            }
        })
        controlChannel = dc
    }

    private fun closeControlChannel() {
        controlChannel?.let { it.unregisterObserver(); it.close(); it.dispose() }
        controlChannel = null
    }

    /** Status text for the browser HUD over the control channel (ignored while the channel is not open). */
    fun sendControlText(text: String) {
        val dc = controlChannel ?: return
        if (dc.state() != DataChannel.State.OPEN) return
        dc.send(DataChannel.Buffer(ByteBuffer.wrap(text.toByteArray()), false))
    }

    private fun createTelemetryChannel(pc: PeerConnection) {
        val init = DataChannel.Init().apply { ordered = false; maxRetransmits = 0 }
        val dc = pc.createDataChannel("telemetry", init) ?: run { Log.w(TAG, "telemetry channel failed"); return }
        dc.registerObserver(object : DataChannel.Observer {
            override fun onBufferedAmountChange(previousAmount: Long) {}
            override fun onStateChange() { Log.d(TAG, "telemetry channel: ${dc.state()}") }
            override fun onMessage(buffer: DataChannel.Buffer) {}
        })
        telemetryChannel = dc
    }

    private fun closeTelemetryChannel() {
        telemetryChannel?.let { it.unregisterObserver(); it.close(); it.dispose() }
        telemetryChannel = null
    }

    /** JSON text from [TelemetrySource] (any thread). Dropped while the channel is not open or backed up. */
    fun sendTelemetry(json: String) {
        val dc = telemetryChannel ?: return
        if (dc.state() != DataChannel.State.OPEN || dc.bufferedAmount() > 16_384) return
        dc.send(DataChannel.Buffer(ByteBuffer.wrap(json.toByteArray()), false))
    }

    /** Put H.264 first in the codec preference list (best HW encoder coverage). */
    private fun preferH264(f: PeerConnectionFactory, transceiver: RtpTransceiver) = preferCodec(f, transceiver, "H264")

    private fun preferCodec(f: PeerConnectionFactory, transceiver: RtpTransceiver, codec: String) {
        try {
            val caps: RtpCapabilities = f.getRtpSenderCapabilities(
                org.webrtc.MediaStreamTrack.MediaType.MEDIA_TYPE_VIDEO
            )
            val sorted = caps.codecs.sortedBy { if (it.name.equals(codec, true)) 0 else 1 }
            transceiver.setCodecPreferences(sorted)
        } catch (e: Throwable) {
            Log.w(TAG, "Could not set codec preferences; using default order", e)
        }
    }

    /**
     * Media forwarder (relay joined with sfu=true): number of browsers that watch, -1 = unknown (older relay, peer to peer).
     * With nobody watching the encoders are switched off (RtpEncodingParameters.active), so the car sends nothing on the
     * Wi-Fi and the phone saves the battery; the next watcher switches them on and the relay asks for a key picture.
     */
    @Volatile private var watchers = -1
    fun setWatchers(count: Int) {
        watchers = count
        applyActive()
    }

    private fun applyActive() {
        val on = watchers != 0
        for (s in peerConnection?.senders ?: return) {
            val p = s.parameters
            if (p.encodings.none { it.active != on }) continue
            p.encodings.forEach { it.active = on }
            s.setParameters(p)
        }
    }

    /** Called once connected: cap bitrate and prefer dropping resolution over frame rate. */
    private fun applySenderTuning() {
        val senders = peerConnection?.senders ?: return
        // The rear-view track is tiny: cap its rate and bitrate so it never takes room from the main picture.
        senders.firstOrNull { it.track()?.id() == REAR_TRACK_ID }?.let { rear ->
            val rp = rear.parameters
            // The webcam picture keeps its full size (otherwise libwebrtc steps 720p down to 540p on its own); the rate may drop.
            if (usbWebcamEnabled) rp.degradationPreference = RtpParameters.DegradationPreference.MAINTAIN_RESOLUTION
            rp.encodings.forEach { enc -> enc.maxBitrateBps = secondMaxBitrate; enc.maxFramerate = secondFps; enc.active = watchers != 0 }
            rear.setParameters(rp)
        }
        val sender = senders.firstOrNull { it.track()?.kind() == "video" && it.track()?.id() != REAR_TRACK_ID } ?: return
        val params = sender.parameters
        // Under congestion drop frame rate, not resolution (the camera only does 30 fps anyway).
        params.degradationPreference = RtpParameters.DegradationPreference.MAINTAIN_RESOLUTION
        params.encodings.forEach { enc ->
            enc.maxBitrateBps = MAX_BITRATE_BPS
            enc.minBitrateBps = MIN_BITRATE_BPS
            enc.maxFramerate = cameraMode.sendFps
            enc.active = watchers != 0
        }
        sender.setParameters(params)
    }

    // ---- signaling handlers (called from MainActivity) ----

    /**
     * Receiver went away. The browser builds a brand-new RTCPeerConnection when it
     * rejoins, so throw away the old connection; the next one is created in onPeerJoined().
     * The camera keeps running, so the next receiver gets video immediately.
     */
    fun onPeerLeft() {
        statsRunning = false
        resetStatCounters()
        pcGeneration++ // silence callbacks of the connection being closed
        closeControlChannel()
        closeTelemetryChannel()
        peerConnection?.close(); peerConnection?.dispose(); peerConnection = null
    }

    /** Receiver is present: create and send the offer. */
    fun onPeerJoined() {
        val pc = peerConnection ?: run { createPeerConnection(); peerConnection } ?: return
        val constraints = MediaConstraints()
        pc.createOffer(object : SimpleSdpObserver() {
            override fun onCreateSuccess(desc: SessionDescription) {
                pc.setLocalDescription(SimpleSdpObserver(), desc)
                signaling.send(JSONObject().put("type", "offer").put("sdp", desc.description))
            }
        }, constraints)
    }

    fun onAnswer(sdp: String) {
        peerConnection?.setRemoteDescription(
            SimpleSdpObserver(),
            SessionDescription(SessionDescription.Type.ANSWER, sdp)
        )
        startStats()
    }

    fun onRemoteCandidate(msg: JSONObject) {
        peerConnection?.addIceCandidate(
            IceCandidate(
                msg.optString("sdpMid"),
                msg.optInt("sdpMLineIndex"),
                msg.getString("candidate")
            )
        )
    }

    // ---- stats ----

    private var statsRunning = false

    private fun startStats() {
        if (statsRunning) return
        statsRunning = true
        val handler = android.os.Handler(android.os.Looper.getMainLooper())
        val tick = object : Runnable {
            override fun run() {
                if (!statsRunning) return
                peerConnection?.getStats { report -> handleStats(report) }
                handler.postDelayed(this, 1000)
            }
        }
        handler.post(tick)
    }

    private fun handleStats(report: RTCStatsReport) {
        val all = report.statsMap
        fun num(s: org.webrtc.RTCStats?, key: String): Double? = (s?.members?.get(key) as? Number)?.toDouble()
        fun str(s: org.webrtc.RTCStats?, key: String): String? = s?.members?.get(key) as? String
        fun byId(id: String?): org.webrtc.RTCStats? = id?.let { all[it] }

        // With the rear-view camera there are two video streams: pick the main one by its track id.
        val sources = all.values.filter { it.type == "media-source" && it.members["kind"] == "video" }
        val outbounds = all.values.filter { it.type == "outbound-rtp" && it.members["kind"] == "video" }
        val src = sources.firstOrNull { it.members["trackIdentifier"] == MAIN_TRACK_ID } ?: sources.firstOrNull()
        val out = outbounds.firstOrNull { src != null && it.members["mediaSourceId"] == src.id } ?: outbounds.firstOrNull()
        val rearSrc = sources.firstOrNull { it.members["trackIdentifier"] == REAR_TRACK_ID }
        val rearOut = rearSrc?.let { rs -> outbounds.firstOrNull { it.members["mediaSourceId"] == rs.id } }
        val remoteIn = all.values.firstOrNull { it.type == "remote-inbound-rtp" && it.members["kind"] == "video" }
        val pair = all.values.firstOrNull {
            it.type == "candidate-pair" && it.members["state"] == "succeeded" && it.members["nominated"] == true
        }
        val local = byId(str(pair, "localCandidateId"))
        val remote = byId(str(pair, "remoteCandidateId"))

        // Per-second deltas.
        val now = System.currentTimeMillis()
        val dt = if (lastStatsTs > 0 && now > lastStatsTs) (now - lastStatsTs) / 1000.0 else 0.0
        val bytes = num(out, "bytesSent") ?: 0.0
        val encoded = num(out, "framesEncoded") ?: 0.0
        val captured = num(src, "frames") ?: 0.0
        val packets = num(out, "packetsSent") ?: 0.0
        val retrans = num(out, "retransmittedPacketsSent") ?: 0.0
        fun rate(cur: Double, prev: Double) = if (dt > 0) (cur - prev) / dt else 0.0
        val kbps = if (dt > 0) (bytes - lastBytes) * 8.0 / 1000.0 / dt else 0.0
        val encFps = rate(encoded, prevFramesEncoded)
        val capFps = rate(captured, prevFramesCaptured)
        val retransPct = if (packets > prevPacketsSent)
            (retrans - prevRetransmitted) / (packets - prevPacketsSent) * 100.0 else 0.0
        lastBytes = bytes.toLong(); lastStatsTs = now
        prevFramesEncoded = encoded; prevFramesCaptured = captured
        prevPacketsSent = packets; prevRetransmitted = retrans

        val codec = str(byId(str(out, "codecId")), "mimeType")?.removePrefix("video/") ?: "?"
        val encMs = (num(out, "framesEncoded") ?: 0.0).let { f ->
            if (f > 0) (num(out, "totalEncodeTime") ?: 0.0) / f * 1000.0 else 0.0
        }
        val sendDelayMs = (num(out, "packetsSent") ?: 0.0).let { p ->
            if (p > 0) (num(out, "totalPacketSendDelay") ?: 0.0) / p * 1000.0 else 0.0
        }
        val rttMs = (num(pair, "currentRoundTripTime") ?: 0.0) * 1000.0
        val jitterMs = (num(remoteIn, "jitter") ?: 0.0) * 1000.0
        val lostPct = (num(remoteIn, "fractionLost") ?: 0.0) * 100.0

        // Hardware H.264 for the USB webcam that never starts: the camera delivers frames, nothing gets encoded.
        if (usbWebcamEnabled && usbH264 && !usbFailReported && rearState == "running" && watchers != 0 && rearOut != null) {
            val delivered = num(rearSrc, "frames") ?: 0.0
            val encodedFrames = num(rearOut, "framesEncoded") ?: 0.0
            if (delivered > 10 && encodedFrames == 0.0) {
                if (++usbEncStall >= USB_STALL_TICKS) { usbFailReported = true; listener.onUsbH264Failed() }
            } else usbEncStall = 0
        }

        // Text for the statistics tab: "## Title" starts a section, "key|value" is a row, a line "@@" starts the right-hand column.
        val rearCodec = str(byId(str(rearOut, "codecId")), "mimeType")?.removePrefix("video/") ?: "?"
        val lowLatency = capturer as? LowLatencyCamera2Capturer
        val sb = StringBuilder()
        sb.append("## Connection\n")
        sb.append("peer|$peerState, ice $iceState\n")
        sb.append("path|%s/%s %s -> %s/%s\n".format(
            str(local, "candidateType") ?: "?", str(local, "protocol") ?: "?",
            str(local, "networkType") ?: "",
            str(remote, "candidateType") ?: "?", str(remote, "protocol") ?: "?"))
        if (watchers >= 0) sb.append("viewers|" + (if (watchers == 0) "nobody watching, nothing is sent\n" else "$watchers watching, one stream from this phone via the relay\n"))
        sb.append("network|RTT %.0f ms, jitter %.1f ms, loss %.1f%%, resend %.1f%%\n".format(rttMs, jitterMs, lostPct, retransPct))
        sb.append("feedback|nack %.0f, pli %.0f, fir %.0f, key frames %.0f\n".format(
            num(out, "nackCount") ?: 0.0, num(out, "pliCount") ?: 0.0,
            num(out, "firCount") ?: 0.0, num(out, "keyFramesEncoded") ?: 0.0))
        sb.append("\n## Main camera\n")
        sb.append("lens|$lensText\n")
        if (lowLatency != null) sb.append("capture|" + lowLatency.statusLine().replace(Regex("^cam\\s+"), "").replace(Regex("\n\\s+"), "\n|") + "\n")
        else sb.append("capture|baseline (libwebrtc Camera2)\n")
        sb.append("encoder|%s, %s%s\n".format(
            codec, str(out, "encoderImplementation") ?: "?",
            if (out?.members?.get("powerEfficientEncoder") == true) " (hardware, power efficient)" else ""))
        sb.append("picture|%.0fx%.0f sent (camera %.0fx%.0f, asked %dx%d at %d fps)\n".format(
            num(out, "frameWidth") ?: 0.0, num(out, "frameHeight") ?: 0.0,
            num(src, "width") ?: 0.0, num(src, "height") ?: 0.0,
            CAPTURE_WIDTH, CAPTURE_HEIGHT, cameraMode.sendFps))
        sb.append("frames/s|camera %.0f (%.0f), encoded %.0f, sent %.0f\n".format(
            capFps, num(src, "framesPerSecond") ?: 0.0, encFps, num(out, "framesPerSecond") ?: 0.0))
        sb.append("bitrate|%.0f kbps (target %.0f, available %.0f)\n".format(
            kbps, (num(out, "targetBitrate") ?: 0.0) / 1000.0,
            (num(pair, "availableOutgoingBitrate") ?: 0.0) / 1000.0))
        sb.append("timing|encode %.1f ms per frame, send delay %.1f ms\n".format(encMs, sendDelayMs))
        sb.append("limited by|%s (resolution changes %.0f)\n".format(
            str(out, "qualityLimitationReason")?.ifEmpty { "none" } ?: "none",
            num(out, "qualityLimitationResolutionChanges") ?: 0.0))
        sb.append("@@\n")
        if (secondEnabled) {
            val rb = num(rearOut, "bytesSent") ?: 0.0
            val rKbps = if (dt > 0 && prevRearBytes > 0) (rb - prevRearBytes) * 8.0 / 1000.0 / dt else 0.0
            prevRearBytes = rb
            sb.append(if (usbWebcamEnabled) "## USB webcam (second stream)\n" else "## Rear-view camera\n")
            sb.append("state|$rearState\n")
            if (usbWebcamEnabled) sb.append((rearCapturer as? UvcVideoCapturer)?.modeRows() ?: "usb mode|-\n")
            sb.append("sent|%.0fx%.0f, %.1f fps, %.0f kbps\n".format(
                num(rearOut, "frameWidth") ?: 0.0, num(rearOut, "frameHeight") ?: 0.0, num(rearOut, "framesPerSecond") ?: 0.0, rKbps))
            sb.append("encoder|%s, %s\n\n".format(rearCodec, str(rearOut, "encoderImplementation") ?: "?"))
        }
        if (controlEnabled || telemetryEnabled) {
            sb.append("## Data channels\n")
            if (controlEnabled) sb.append("control|${controlChannel?.state() ?: "-"}\n")
            if (telemetryEnabled) sb.append("sensors|${telemetryChannel?.state() ?: "-"}\n")
            sb.append("\n")
        }
        listener.onStats(sb.toString())
    }

    fun stop() {
        statsRunning = false
        mainWatchdog?.let { mainHandler.removeCallbacks(it) }; mainWatchdog = null
        try { capturer?.stopCapture() } catch (e: InterruptedException) { Log.w(TAG, "stopCapture interrupted", e) }
        capturer?.dispose(); capturer = null
        videoTrack?.removeSink(previewView); videoTrack?.dispose(); videoTrack = null
        videoSource?.dispose(); videoSource = null
        surfaceHelper?.dispose(); surfaceHelper = null
        stopRearCamera()
        closeControlChannel()
        closeTelemetryChannel()
        peerConnection?.close(); peerConnection?.dispose(); peerConnection = null
        factory?.dispose(); factory = null
        resetStatCounters()
    }

    private fun resetStatCounters() {
        lastBytes = 0; lastStatsTs = 0
        prevFramesEncoded = 0.0; prevFramesCaptured = 0.0
        prevPacketsSent = 0.0; prevRetransmitted = 0.0; prevRearBytes = 0.0
        usbEncStall = 0
        peerState = "-"; iceState = "-"
    }

    fun release() {
        stop()
        previewView?.release(); previewView = null
        eglBase.release()
    }

    private open class SimpleSdpObserver : SdpObserver {
        override fun onCreateSuccess(desc: SessionDescription) {}
        override fun onSetSuccess() {}
        override fun onCreateFailure(error: String) { Log.e(TAG, "SDP create failure: $error") }
        override fun onSetFailure(error: String) { Log.e(TAG, "SDP set failure: $error") }
    }

    companion object {
        private const val TAG = "WebRtcStreamer"
        const val CAPTURE_WIDTH = 1280
        const val CAPTURE_HEIGHT = 720
        // This camera does 30 fps max in normal capture mode. Asking for exactly 30 selects the fixed
        // [30,30] AE range instead of the variable [14,30] one, which lengthens exposure in dim light.
        const val CAPTURE_FPS = 30
        private const val CAMERA_WAIT_MS = 5000L   // a camera other than the regular one must deliver a picture by then
        const val MAX_BITRATE_BPS = 4_000_000
        const val START_BITRATE_BPS = 2_500_000
        const val MIN_BITRATE_BPS = 1_000_000

        // Track ids double as msid track ids: the browser tells the two video streams apart by them.
        const val MAIN_TRACK_ID = "video0"
        const val REAR_TRACK_ID = "rear0"
        const val REAR_WIDTH = 320
        const val REAR_HEIGHT = 240
        const val REAR_FPS = 5
        const val REAR_MAX_BITRATE_BPS = 300_000
        // USB webcam as the second stream. Measured on the nova 5T with a Logitech C270 (raw modes): complete pictures at
        // 640x480 20 / 10 fps, 640x360 15, 432x240 30, 320x240 30; cut off at 640x360 20 / 30, 640x480 15, 864x480 15.
        // With the saki-based library MJPEG is complete up to 1280x960 on the nova 5T, so 720p is asked first; the capturer
        // falls back to 640x480 and smaller if the webcam or the link refuses it.
        const val USB_WIDTH = 1280
        const val USB_HEIGHT = 720
        const val USB_FPS = 30
        const val USB_MAX_BITRATE_BPS = 2_500_000  // H.264 on the hardware encoder or VP8, see usbH264; adds to the car's Wi-Fi uplink
        const val USB_STALL_TICKS = 8             // seconds with camera frames but no encoded frame before the VP8 fallback
    }
}
