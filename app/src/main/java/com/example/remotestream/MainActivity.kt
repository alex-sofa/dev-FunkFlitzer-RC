package com.example.remotestream

import android.Manifest
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageManager
import android.net.wifi.WifiManager
import android.os.BatteryManager
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import android.os.Process
import android.os.SystemClock
import android.util.TypedValue
import android.view.Choreographer
import android.view.View
import android.view.ViewGroup.LayoutParams.MATCH_PARENT
import android.view.ViewGroup.LayoutParams.WRAP_CONTENT
import android.view.WindowManager
import android.widget.Button
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.appcompat.widget.SwitchCompat
import androidx.core.content.ContextCompat
import org.json.JSONObject
import org.webrtc.SurfaceViewRenderer

/**
 * Single-screen UI (built in code, no XML layouts):
 *   [ server URL ........ ] [Start/Stop]
 *   [x] Show camera preview
 *   status line
 *   [ debug info (stream + device) ] [ local camera preview ]
 */
class MainActivity : AppCompatActivity() {

    private lateinit var urlInput: EditText
    private lateinit var toggle: Button
    private lateinit var previewSwitch: SwitchCompat
    private lateinit var status: TextView
    private lateinit var stats: TextView
    private lateinit var preview: SurfaceViewRenderer

    private var signaling: SignalingClient? = null
    private var streamer: WebRtcStreamer? = null
    private var wifiLock: WifiManager.WifiLock? = null
    private var running = false

    // Debug overlay: stream stats come from WebRtcStreamer, device stats are sampled here once a second.
    private var streamStats = ""
    private var room = ""
    private val ui = Handler(Looper.getMainLooper())
    private var monitoring = false
    private var lastFrameNs = 0L
    private var uiFrames = 0
    private var uiWorstMs = 0.0
    private var uiJanky = 0
    private var lastCpuMs = 0L
    private var lastWallMs = 0L

    /** Counts main-thread vsync gaps: >25 ms between frames means the UI thread stalled. */
    private val frameCallback = object : Choreographer.FrameCallback {
        override fun doFrame(frameTimeNanos: Long) {
            if (lastFrameNs != 0L) {
                val ms = (frameTimeNanos - lastFrameNs) / 1e6
                uiFrames++
                if (ms > uiWorstMs) uiWorstMs = ms
                if (ms > 25.0) uiJanky++
            }
            lastFrameNs = frameTimeNanos
            if (monitoring) Choreographer.getInstance().postFrameCallback(this)
        }
    }

    private val deviceTick = object : Runnable {
        override fun run() {
            if (!monitoring) return
            renderDebug()
            ui.postDelayed(this, 1000)
        }
    }

    private val cameraPermission =
        registerForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
            if (granted) startStreaming() else setStatus("Camera permission denied")
        }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        buildUi()
    }

    private fun buildUi() {
        val root = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(24, 24, 24, 24)
        }

        val row = LinearLayout(this).apply { orientation = LinearLayout.HORIZONTAL }
        urlInput = EditText(this).apply {
            hint = "wss://game.malpy.de/?room=car1&token=..."
            setSingleLine()
            setText(getPreferences(Context.MODE_PRIVATE).getString(PREF_URL, DEFAULT_URL))
        }
        toggle = Button(this).apply {
            text = "Start"
            setOnClickListener { if (running) stopStreaming() else requestAndStart() }
        }
        row.addView(urlInput, LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f))
        row.addView(toggle, LinearLayout.LayoutParams(WRAP_CONTENT, WRAP_CONTENT))
        root.addView(row, LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT))

        val prefs = getPreferences(Context.MODE_PRIVATE)
        previewSwitch = SwitchCompat(this).apply {
            text = "Show camera preview (turn off to save GPU/heat)"
            isChecked = prefs.getBoolean(PREF_PREVIEW, true)
            setOnCheckedChangeListener { _, on ->
                prefs.edit().putBoolean(PREF_PREVIEW, on).apply()
                applyPreviewVisibility(on)
                streamer?.setPreviewEnabled(on)
                renderDebug()
            }
        }
        root.addView(previewSwitch, LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT))

        status = TextView(this).apply { text = "Idle" }
        root.addView(status)

        stats = TextView(this).apply {
            typeface = android.graphics.Typeface.MONOSPACE
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 10f)
            setTextIsSelectable(false)
        }
        val statsScroll = ScrollView(this).apply { addView(stats) }
        preview = SurfaceViewRenderer(this)

        // Debug info on the left, camera preview on the right (preview is removed when switched off).
        val content = LinearLayout(this).apply { orientation = LinearLayout.HORIZONTAL }
        content.addView(statsScroll, LinearLayout.LayoutParams(0, MATCH_PARENT, 1f))
        content.addView(preview, LinearLayout.LayoutParams(0, MATCH_PARENT, 1f))
        root.addView(content, LinearLayout.LayoutParams(MATCH_PARENT, 0, 1f))
        applyPreviewVisibility(previewSwitch.isChecked)

        setContentView(root)
        renderDebug()
    }

    private fun applyPreviewVisibility(on: Boolean) {
        preview.visibility = if (on) View.VISIBLE else View.GONE
    }

    // ---- debug overlay ----

    private fun startMonitoring() {
        if (monitoring) return
        monitoring = true
        lastFrameNs = 0L; uiFrames = 0; uiWorstMs = 0.0; uiJanky = 0
        lastCpuMs = Process.getElapsedCpuTime(); lastWallMs = SystemClock.elapsedRealtime()
        Choreographer.getInstance().postFrameCallback(frameCallback)
        ui.postDelayed(deviceTick, 1000)
    }

    private fun stopMonitoring() {
        monitoring = false
        ui.removeCallbacks(deviceTick)
    }

    private fun deviceStats(): String {
        val pm = getSystemService(Context.POWER_SERVICE) as PowerManager
        val thermal = if (Build.VERSION.SDK_INT >= 29)
            THERMAL_NAMES.getOrElse(pm.currentThermalStatus) { "?" } else "n/a"
        val batt = registerReceiver(null, IntentFilter(Intent.ACTION_BATTERY_CHANGED))
        val tempC = (batt?.getIntExtra(BatteryManager.EXTRA_TEMPERATURE, 0) ?: 0) / 10.0
        val level = batt?.getIntExtra(BatteryManager.EXTRA_LEVEL, -1) ?: -1
        val charging = (batt?.getIntExtra(BatteryManager.EXTRA_PLUGGED, 0) ?: 0) != 0

        val cpuNow = Process.getElapsedCpuTime()
        val wallNow = SystemClock.elapsedRealtime()
        val cpuPct = if (monitoring && wallNow > lastWallMs)
            (cpuNow - lastCpuMs) * 100.0 / (wallNow - lastWallMs) else 0.0
        if (monitoring) { lastCpuMs = cpuNow; lastWallMs = wallNow }

        val rt = Runtime.getRuntime()
        val heapMb = (rt.totalMemory() - rt.freeMemory()) / 1048576
        val uiLine = "UI    thread %d fps   worst %.0f ms   janky %d".format(uiFrames, uiWorstMs, uiJanky)
        if (monitoring) { uiFrames = 0; uiWorstMs = 0.0; uiJanky = 0 }

        return "device thermal %s   batt %.1fC %d%%%s\n".format(
            thermal, tempC, level, if (charging) " (charging)" else "") +
            "app   CPU %.0f%% (100%% = 1 of %d cores)   heap %d MB\n".format(
                cpuPct, rt.availableProcessors(), heapMb) +
            uiLine + "\n" +
            "preview %s".format(if (previewSwitch.isChecked) "ON" else "OFF")
    }

    private fun renderDebug() {
        val header = if (running) "room ${room.ifEmpty { "-" }}\n" else ""
        stats.text = header +
            (if (streamStats.isNotEmpty()) streamStats + "\n\n" else "") +
            deviceStats()
    }

    private fun requestAndStart() {
        val granted = ContextCompat.checkSelfPermission(this, Manifest.permission.CAMERA) ==
            PackageManager.PERMISSION_GRANTED
        if (granted) startStreaming() else cameraPermission.launch(Manifest.permission.CAMERA)
    }

    private fun startStreaming() {
        val url = urlInput.text.toString().trim()
        if (!url.startsWith("ws://") && !url.startsWith("wss://")) {
            setStatus("URL must start with ws:// or wss://")
            return
        }
        getPreferences(Context.MODE_PRIVATE).edit().putString(PREF_URL, url).apply()

        acquireWifiLock()

        val sig = SignalingClient(object : SignalingClient.Listener {
            override fun onOpen() {
                runOnUiThread { setStatus("Connected to signaling, waiting for receiver…") }
                signaling?.send(JSONObject().put("type", "join").put("role", "sender"))
            }

            override fun onMessage(msg: JSONObject) {
                runOnUiThread { handleSignal(msg) }
            }

            override fun onClosed(reason: String) {
                runOnUiThread { if (running) { setStatus("Signaling $reason"); stopStreaming() } }
            }
        })
        signaling = sig

        val s = WebRtcStreamer(this, sig, object : WebRtcStreamer.Listener {
            override fun onState(text: String) { runOnUiThread { setStatus(text) } }
            override fun onStats(text: String) { streamStats = text } // rendered by deviceTick
        })
        streamer = s
        s.setPreviewEnabled(previewSwitch.isChecked)
        s.initPreview(preview)
        s.start()

        room = android.net.Uri.parse(url.replaceFirst("ws", "http")).getQueryParameter("room") ?: "default"
        running = true
        toggle.text = "Stop"
        sig.connect(url)
        startMonitoring()
    }

    private fun handleSignal(msg: JSONObject) {
        when (msg.optString("type")) {
            "joined" -> {
                msg.optJSONArray("iceServers")?.let { streamer?.setIceServers(it) }
                room = msg.optString("room", room)
                setStatus("Joined room ${msg.optString("room")}, waiting for receiver…")
            }
            "error" -> { setStatus("Server: ${msg.optString("reason")}"); stopStreaming() }
            "peer-joined" -> { setStatus("Receiver joined, negotiating…"); streamer?.onPeerJoined() }
            "peer-left" -> { setStatus("Receiver left, waiting…"); streamer?.onPeerLeft() }
            "answer" -> streamer?.onAnswer(msg.getString("sdp"))
            "candidate" -> streamer?.onRemoteCandidate(msg)
        }
    }

    private fun stopStreaming() {
        running = false
        toggle.text = "Start"
        signaling?.close(); signaling = null
        // release() also frees the preview renderer + EGL context, so the next
        // Start can re-init them cleanly.
        streamer?.release(); streamer = null
        stopMonitoring()
        streamStats = ""; room = ""
        renderDebug()
        releaseWifiLock()
        setStatus("Stopped")
    }

    /** Keeps the Wi-Fi radio out of power-save so packets aren't batched (API 29+). */
    private fun acquireWifiLock() {
        val wm = applicationContext.getSystemService(Context.WIFI_SERVICE) as WifiManager
        val mode = if (Build.VERSION.SDK_INT >= 29)
            WifiManager.WIFI_MODE_FULL_LOW_LATENCY else WifiManager.WIFI_MODE_FULL_HIGH_PERF
        wifiLock = wm.createWifiLock(mode, "RemoteStream").apply {
            setReferenceCounted(false)
            acquire()
        }
    }

    private fun releaseWifiLock() {
        wifiLock?.let { if (it.isHeld) it.release() }
        wifiLock = null
    }

    private fun setStatus(text: String) { status.text = text }

    override fun onDestroy() {
        if (running) stopStreaming()
        super.onDestroy()
    }

    companion object {
        // Key bumped from "server_url" so a URL saved by an older build does not hide the new default.
        private const val PREF_URL = "server_url_v2"
        // LAN test defaults (streamhost). Replace with the wss://game.malpy.de URL and a real token for the internet.
        private const val DEFAULT_URL = "ws://192.168.178.170:8080/?room=car1&token=6613c0b0"
        private const val PREF_PREVIEW = "preview_enabled"
        private val THERMAL_NAMES = listOf("NONE", "LIGHT", "MODERATE", "SEVERE", "CRITICAL", "EMERGENCY", "SHUTDOWN")
    }
}
