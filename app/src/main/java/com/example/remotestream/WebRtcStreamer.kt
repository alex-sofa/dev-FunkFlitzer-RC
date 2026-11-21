package com.example.remotestream

import android.content.Context
import android.util.Log
import org.json.JSONArray
import org.json.JSONObject
import org.webrtc.Camera2Enumerator
import org.webrtc.CameraVideoCapturer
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
    }

    private val eglBase: EglBase = EglBase.create()

    private var factory: PeerConnectionFactory? = null
    private var peerConnection: PeerConnection? = null
    private var capturer: CameraVideoCapturer? = null
    private var surfaceHelper: SurfaceTextureHelper? = null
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
        val deviceName = enumerator.deviceNames.firstOrNull { enumerator.isBackFacing(it) }
            ?: enumerator.deviceNames.firstOrNull()
            ?: run { listener.onState("No camera found"); return }

        capturer = enumerator.createCapturer(deviceName, null)
        surfaceHelper = SurfaceTextureHelper.create("CaptureThread", eglBase.eglBaseContext)
        videoSource = f.createVideoSource(/* isScreencast = */ false)
        capturer!!.initialize(surfaceHelper, context, videoSource!!.capturerObserver)
        capturer!!.startCapture(CAPTURE_WIDTH, CAPTURE_HEIGHT, CAPTURE_FPS)

        videoTrack = f.createVideoTrack("video0", videoSource).also {
            it.setEnabled(true)
            if (previewEnabled) previewView?.let { v -> it.addSink(v) }
        }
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
        val transceiver = pc.addTransceiver(
            videoTrack,
            RtpTransceiver.RtpTransceiverInit(RtpTransceiver.RtpTransceiverDirection.SEND_ONLY)
        )
        preferH264(f, transceiver)
        // Start the bandwidth estimator high instead of at ~300 kbps (which means 640x360 for the first
        // seconds) and keep a floor under it.
        pc.setBitrate(MIN_BITRATE_BPS, START_BITRATE_BPS, MAX_BITRATE_BPS)
    }

    /** Put H.264 first in the codec preference list (best HW encoder coverage). */
    private fun preferH264(f: PeerConnectionFactory, transceiver: RtpTransceiver) {
        try {
            val caps: RtpCapabilities = f.getRtpSenderCapabilities(
                org.webrtc.MediaStreamTrack.MediaType.MEDIA_TYPE_VIDEO
            )
            val sorted = caps.codecs.sortedBy { if (it.name.equals("H264", true)) 0 else 1 }
            transceiver.setCodecPreferences(sorted)
        } catch (e: Throwable) {
            Log.w(TAG, "Could not set codec preferences; using default order", e)
        }
    }

    /** Called once connected: cap bitrate and prefer dropping resolution over frame rate. */
    private fun applySenderTuning() {
        val sender = peerConnection?.senders?.firstOrNull { it.track()?.kind() == "video" } ?: return
        val params = sender.parameters
        // Under congestion drop frame rate, not resolution (the camera only does 30 fps anyway).
        params.degradationPreference = RtpParameters.DegradationPreference.MAINTAIN_RESOLUTION
        params.encodings.forEach { enc ->
            enc.maxBitrateBps = MAX_BITRATE_BPS
            enc.minBitrateBps = MIN_BITRATE_BPS
            enc.maxFramerate = CAPTURE_FPS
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

        val out = all.values.firstOrNull { it.type == "outbound-rtp" && it.members["kind"] == "video" }
        val src = all.values.firstOrNull { it.type == "media-source" && it.members["kind"] == "video" }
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

        val sb = StringBuilder()
        sb.append("peer $peerState   ice $iceState\n")
        sb.append("codec %s   enc %s%s\n".format(
            codec, str(out, "encoderImplementation") ?: "?",
            if (out?.members?.get("powerEfficientEncoder") == true) " (HW, power-eff.)" else ""))
        sb.append("res   %.0fx%.0f   (camera %.0fx%.0f, asked %dx%d@%d)\n".format(
            num(out, "frameWidth") ?: 0.0, num(out, "frameHeight") ?: 0.0,
            num(src, "width") ?: 0.0, num(src, "height") ?: 0.0,
            CAPTURE_WIDTH, CAPTURE_HEIGHT, CAPTURE_FPS))
        sb.append("fps   camera %.0f (%.0f) | encoded %.0f | sent %.0f\n".format(
            capFps, num(src, "framesPerSecond") ?: 0.0, encFps, num(out, "framesPerSecond") ?: 0.0))
        sb.append("rate  %.0f kbps   target %.0f   avail %.0f\n".format(
            kbps, (num(out, "targetBitrate") ?: 0.0) / 1000.0,
            (num(pair, "availableOutgoingBitrate") ?: 0.0) / 1000.0))
        sb.append("enc   %.1f ms/frame   send delay %.1f ms\n".format(encMs, sendDelayMs))
        sb.append("limit %s   (res changes %.0f)\n".format(
            str(out, "qualityLimitationReason")?.ifEmpty { "none" } ?: "none",
            num(out, "qualityLimitationResolutionChanges") ?: 0.0))
        sb.append("net   RTT %.0f ms   jitter %.1f ms   loss %.1f%%   resend %.1f%%\n".format(
            rttMs, jitterMs, lostPct, retransPct))
        sb.append("path  %s/%s %s -> %s/%s\n".format(
            str(local, "candidateType") ?: "?", str(local, "protocol") ?: "?",
            str(local, "networkType") ?: "",
            str(remote, "candidateType") ?: "?", str(remote, "protocol") ?: "?"))
        sb.append("fb    nack %.0f   pli %.0f   fir %.0f   keyframes %.0f".format(
            num(out, "nackCount") ?: 0.0, num(out, "pliCount") ?: 0.0,
            num(out, "firCount") ?: 0.0, num(out, "keyFramesEncoded") ?: 0.0))
        listener.onStats(sb.toString())
    }

    fun stop() {
        statsRunning = false
        try { capturer?.stopCapture() } catch (e: InterruptedException) { Log.w(TAG, "stopCapture interrupted", e) }
        capturer?.dispose(); capturer = null
        videoTrack?.removeSink(previewView); videoTrack?.dispose(); videoTrack = null
        videoSource?.dispose(); videoSource = null
        surfaceHelper?.dispose(); surfaceHelper = null
        peerConnection?.close(); peerConnection?.dispose(); peerConnection = null
        factory?.dispose(); factory = null
        resetStatCounters()
    }

    private fun resetStatCounters() {
        lastBytes = 0; lastStatsTs = 0
        prevFramesEncoded = 0.0; prevFramesCaptured = 0.0
        prevPacketsSent = 0.0; prevRetransmitted = 0.0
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
        const val MAX_BITRATE_BPS = 4_000_000
        const val START_BITRATE_BPS = 2_500_000
        const val MIN_BITRATE_BPS = 1_000_000
    }
}
