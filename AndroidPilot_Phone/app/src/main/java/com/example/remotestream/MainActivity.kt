package com.example.remotestream

import android.Manifest
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageManager
import android.graphics.Color
import android.net.wifi.WifiManager
import android.os.BatteryManager
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import android.os.Process
import android.os.SystemClock
import android.text.SpannableStringBuilder
import android.text.TextUtils
import android.text.style.ForegroundColorSpan
import android.text.style.RelativeSizeSpan
import android.text.style.StyleSpan
import android.util.TypedValue
import android.view.Choreographer
import android.view.Gravity
import android.view.MotionEvent
import android.view.View
import android.view.ViewGroup.LayoutParams.MATCH_PARENT
import android.view.ViewGroup.LayoutParams.WRAP_CONTENT
import android.view.WindowManager
import android.widget.AdapterView
import android.widget.ArrayAdapter
import android.widget.Button
import android.widget.Spinner
import android.widget.EditText
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.appcompat.widget.SwitchCompat
import androidx.core.content.ContextCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import org.json.JSONObject
import org.webrtc.RendererCommon
import org.webrtc.SurfaceViewRenderer

/**
 * UI built in code (no XML layouts), landscape:
 *   [Stream] [USB debug]  status ..........................  [Settings] [Start/Stop]
 *   stopped:    server URL, camera choice and the switches
 *   streaming:  [ debug info ] [ camera preview, as large as the screen allows ]   (tap the preview: with / without the info)
 */
class MainActivity : AppCompatActivity() {

    private lateinit var urlInput: EditText
    private lateinit var toggle: Button
    private lateinit var previewSwitch: SwitchCompat
    private lateinit var cameraSpinner: Spinner
    private lateinit var choiceSpinner: Spinner
    private lateinit var controlSwitch: SwitchCompat
    private lateinit var telemetrySwitch: SwitchCompat
    private lateinit var rearSwitch: SwitchCompat
    private lateinit var usbCamSwitch: SwitchCompat
    private lateinit var usbH264Switch: SwitchCompat
    private lateinit var trackSwitch: SwitchCompat
    private lateinit var debugSwitch: SwitchCompat
    private lateinit var streamPage: FrameLayout
    private lateinit var usbPage: LinearLayout
    private lateinit var tabStream: Button
    private lateinit var tabUsb: Button
    private lateinit var driveGroup: LinearLayout
    private lateinit var usbText: TextView
    private lateinit var usbTestButton: Button
    private lateinit var armButton: Button
    private lateinit var lightsButton: Button
    private lateinit var throttleSpinner: Spinner
    private var control: UsbControlLink? = null

    // Debug-mode drive buttons (hold to drive). They send through the USB link, see DebugDrive / UsbControlLink.setLocalCommand.
    private var testMode = false          // USB link running without a stream
    private var heldSteer = 0
    private var heldThrottle = 0
    private var armedLocal = false
    private var lightsLocal = false
    private var localUntilMs = 0L         // keep sending a moment after Disarm, so the board really sees ARM=0
    private var telemetry: TelemetrySource? = null
    private lateinit var status: TextView
    private lateinit var statsLeft: TextView
    private lateinit var statsRight: TextView
    private lateinit var statsPage: ScrollView
    private lateinit var previewHint: TextView
    private lateinit var tabStats: Button
    private var currentTab = 0           // 0 stream, 1 statistics, 2 USB debug
    private lateinit var preview: SurfaceViewRenderer
    private lateinit var settingsPage: ScrollView
    private lateinit var livePage: LinearLayout
    private lateinit var previewBox: FrameLayout
    private lateinit var settingsButton: Button
    private var showSettings = false      // while streaming: the settings page instead of the live view

    private var signaling: SignalingClient? = null
    private var streamer: WebRtcStreamer? = null
    private var track: TrackStreamer? = null   // track camera mode: one stream to the relay, many viewers (see TrackStreamer)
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
            control?.let { streamer?.sendControlText(it.browserStatus()) }
            ui.postDelayed(this, 1000)
        }
    }

    /** 20 Hz while debug mode is on: the drive buttons' command goes to the USB link while a button, Arm or Lights is active. */
    private val driveTick = object : Runnable {
        override fun run() {
            if (!debugSwitch.isChecked) return
            val link = control
            if (link != null) {
                if (!link.isConnected() && armedLocal) { armedLocal = false; refreshDriveButtons() }  // a replug needs a deliberate re-arm
                val now = SystemClock.elapsedRealtime()
                val active = armedLocal || lightsLocal || heldSteer != 0 || heldThrottle != 0 || now < localUntilMs
                if (active) {
                    val pct = DebugDrive.THROTTLE_CHOICES[throttleSpinner.selectedItemPosition.coerceIn(0, DebugDrive.THROTTLE_CHOICES.size - 1)]
                    link.setLocalCommand(DebugDrive.command(heldSteer, heldThrottle, armedLocal, lightsLocal, pct))
                }
            }
            ui.postDelayed(this, 50)
        }
    }

    // Camera is required; location is optional (without it the cockpit gets accelerometer data only).
    private val permissions =
        registerForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) { result ->
            if (result[Manifest.permission.CAMERA] == true ||
                ContextCompat.checkSelfPermission(this, Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED
            ) startStreaming() else setStatus("Camera permission denied")
        }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        buildUi()
    }

    private fun buildUi() {
        val root = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(dp(8), 0, dp(8), dp(8))
        }

        urlInput = EditText(this).apply {
            hint = "wss://game.malpy.de/?lobby=Default&room=car1"
            setSingleLine()
            setText(getPreferences(Context.MODE_PRIVATE).getString(PREF_URL, DEFAULT_URL))
        }
        toggle = Button(this).apply {
            text = "Start"
            setOnClickListener { if (running) stopStreaming() else requestAndStart() }
        }
        root.addView(urlInput, LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT))

        val prefs = getPreferences(Context.MODE_PRIVATE)
        previewSwitch = SwitchCompat(this).apply {
            text = "Preview (off saves GPU/heat)"
            isChecked = prefs.getBoolean(PREF_PREVIEW, true)
            setOnCheckedChangeListener { _, on ->
                prefs.edit().putBoolean(PREF_PREVIEW, on).apply()
                updateStreamViews()
                streamer?.setPreviewEnabled(on)
                renderDebug()
            }
        }

        // Camera acquisition method. First entry (baseline = libwebrtc Camera2) is the default; applies on next Start.
        val modes = CameraMode.values()
        val savedMode = if (prefs.contains(PREF_CAMERA_MODE)) prefs.getInt(PREF_CAMERA_MODE, 0)
        else if (prefs.getBoolean(PREF_EXPERIMENTAL_OLD, false)) CameraMode.LOW_LATENCY.ordinal else 0
        cameraSpinner = Spinner(this).apply {
            adapter = ArrayAdapter(this@MainActivity, android.R.layout.simple_spinner_dropdown_item, modes.map { it.label })
            setSelection(savedMode.coerceIn(0, modes.size - 1))
            onItemSelectedListener = object : AdapterView.OnItemSelectedListener {
                override fun onItemSelected(p: AdapterView<*>?, v: View?, pos: Int, id: Long) {
                    prefs.edit().putInt(PREF_CAMERA_MODE, pos).apply()
                }
                override fun onNothingSelected(p: AdapterView<*>?) {}
            }
        }
        // Which camera films the main picture. A choice this phone cannot offer is marked; picking it films with the regular one.
        val lenses = CameraSelector.cameras(this)
        val choices = CameraChoice.values()
        choiceSpinner = Spinner(this).apply {
            adapter = ArrayAdapter(this@MainActivity, android.R.layout.simple_spinner_dropdown_item,
                choices.map { if (CameraSelector.pick(it, lenses) == null) "${it.label}: not on this phone" else it.label })
            setSelection(prefs.getInt(PREF_CAMERA_CHOICE, 0).coerceIn(0, choices.size - 1))
            onItemSelectedListener = object : AdapterView.OnItemSelectedListener {
                override fun onItemSelected(p: AdapterView<*>?, v: View?, pos: Int, id: Long) {
                    prefs.edit().putInt(PREF_CAMERA_CHOICE, pos).apply()
                }
                override fun onNothingSelected(p: AdapterView<*>?) {}
            }
        }
        val modeRow = LinearLayout(this).apply { orientation = LinearLayout.HORIZONTAL }
        modeRow.addView(TextView(this).apply { text = "Camera: " })
        modeRow.addView(choiceSpinner, LinearLayout.LayoutParams(0, WRAP_CONTENT, 2f))
        modeRow.addView(TextView(this).apply { text = "Mode: " })
        modeRow.addView(cameraSpinner, LinearLayout.LayoutParams(0, WRAP_CONTENT, 3f))
        root.addView(modeRow, LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT))

        // Remote control of an RC car through a USB serial board (default off; changes the SDP, so not in baseline).
        fun optionSwitch(label: String, key: String): SwitchCompat = SwitchCompat(this).apply {
            text = label
            isChecked = prefs.getBoolean(key, false)
            setOnCheckedChangeListener { _, on -> prefs.edit().putBoolean(key, on).apply() }
        }
        controlSwitch = optionSwitch("Remote control (USB)", PREF_CONTROL)
        // Cockpit extras. All default off and apply on the next Start; each adds something to the connection
        // (data channel / second video track), so the baseline negotiation is unchanged while they are off.
        telemetrySwitch = optionSwitch("Sensors (accel + GPS)", PREF_TELEMETRY)
        rearSwitch = optionSwitch("Rear-view camera", PREF_REAR)
        // A USB webcam on the OTG port (through a hub next to the controller board) as the second stream. It uses the same second
        // video track as the rear-view camera, so only one of the two can be on.
        usbCamSwitch = optionSwitch("USB webcam (2nd stream)", PREF_USBCAM)
        if (rearSwitch.isChecked && usbCamSwitch.isChecked) rearSwitch.isChecked = false
        rearSwitch.setOnCheckedChangeListener { _, on ->
            prefs.edit().putBoolean(PREF_REAR, on).apply()
            if (on) usbCamSwitch.isChecked = false
        }
        usbCamSwitch.setOnCheckedChangeListener { _, on ->
            prefs.edit().putBoolean(PREF_USBCAM, on).apply()
            if (on) rearSwitch.isChecked = false
        }
        // H.264 on the hardware encoder (default) or VP8 in software. If the phone cannot start a second hardware encoder the app
        // switches this off by itself (see WebRtcStreamer.Listener.onUsbH264Failed).
        usbH264Switch = SwitchCompat(this).apply {
            text = "USB webcam: H.264 (off = VP8)"
            isChecked = prefs.getBoolean(PREF_USB_H264, true)
            setOnCheckedChangeListener { _, on -> prefs.edit().putBoolean(PREF_USB_H264, on).apply() }
        }
        // Track camera: instead of a car camera this phone films the track; ONE stream goes to the relay, which shows it to every viewer of the lobby.
        // The room name in the URL is the camera's name; no password is needed.
        trackSwitch = optionSwitch("Track camera (one stream, many viewers)", PREF_TRACK)

        fun pair(a: View, b: View) = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            addView(a, LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f).apply { marginEnd = dp(16) })
            addView(b, LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f))
        }
        fun line(v: View) = root.addView(v, LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT).apply { topMargin = dp(6) })
        line(pair(previewSwitch, telemetrySwitch))
        line(pair(controlSwitch, rearSwitch))
        line(pair(usbCamSwitch, usbH264Switch))
        line(pair(trackSwitch, View(this)))
        settingsPage = ScrollView(this).apply { addView(root) }

        // The live view: the camera preview with all the room there is. The numbers are on the statistics tab.
        preview = SurfaceViewRenderer(this).apply { setScalingType(RendererCommon.ScalingType.SCALE_ASPECT_FIT) }
        previewHint = TextView(this).apply {
            setTextColor(Color.LTGRAY)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 16f)
            gravity = Gravity.CENTER
        }
        previewBox = FrameLayout(this).apply {
            setBackgroundColor(Color.BLACK)
            addView(preview, FrameLayout.LayoutParams(WRAP_CONTENT, WRAP_CONTENT, Gravity.CENTER))
            addView(previewHint, FrameLayout.LayoutParams(MATCH_PARENT, MATCH_PARENT))
        }
        livePage = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            addView(previewBox, LinearLayout.LayoutParams(0, MATCH_PARENT, 1f))
        }

        // The statistics tab: two columns of readable text (sections, grey labels), refreshed once a second.
        fun statsColumn() = TextView(this).apply {
            typeface = android.graphics.Typeface.MONOSPACE
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 11f)
            setTextIsSelectable(true)
        }
        statsLeft = statsColumn()
        statsRight = statsColumn()
        statsPage = ScrollView(this).apply {
            addView(LinearLayout(this@MainActivity).apply {
                orientation = LinearLayout.HORIZONTAL
                setPadding(dp(12), dp(4), dp(12), dp(12))
                addView(statsLeft, LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f).apply { marginEnd = dp(16) })
                addView(statsRight, LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f))
            })
        }
        // Two tabs: the stream, and a separate page for everything about the USB link to the board. One slim bar on top holds the
        // tabs, the status text and Start / Stop, so the page below gets the rest of the screen.
        usbPage = buildUsbPage(prefs)
        fun barButton(b: Button) = b.apply { isAllCaps = false; minWidth = 0; minimumWidth = 0; setPadding(dp(12), 0, dp(12), 0) }
        fun tabButton(label: String, tab: Int) = barButton(Button(this).apply {
            text = label
            setOnClickListener { showTab(tab) }
        })
        tabStream = tabButton("Stream", 0)
        tabStats = tabButton("Stats", 1)
        tabUsb = tabButton("USB debug", 2)
        status = TextView(this).apply {
            text = "Idle"
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f)
            maxLines = 3
            ellipsize = TextUtils.TruncateAt.END
            setPadding(dp(10), 0, dp(10), 0)
        }
        settingsButton = barButton(Button(this).apply { setOnClickListener { showSettings = !showSettings; updateStreamViews() } })
        barButton(toggle)
        val bar = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            addView(tabStream, LinearLayout.LayoutParams(WRAP_CONTENT, dp(48)))
            addView(tabStats, LinearLayout.LayoutParams(WRAP_CONTENT, dp(48)))
            addView(tabUsb, LinearLayout.LayoutParams(WRAP_CONTENT, dp(48)))
            addView(status, LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f))
            addView(settingsButton, LinearLayout.LayoutParams(WRAP_CONTENT, dp(48)))
            addView(toggle, LinearLayout.LayoutParams(dp(96), dp(48)))
        }
        streamPage = FrameLayout(this).apply {
            addView(settingsPage, FrameLayout.LayoutParams(MATCH_PARENT, MATCH_PARENT))
            addView(livePage, FrameLayout.LayoutParams(MATCH_PARENT, MATCH_PARENT))
        }
        val frame = FrameLayout(this).apply {
            addView(streamPage, FrameLayout.LayoutParams(MATCH_PARENT, MATCH_PARENT))
            addView(statsPage, FrameLayout.LayoutParams(MATCH_PARENT, MATCH_PARENT))
            addView(usbPage, FrameLayout.LayoutParams(MATCH_PARENT, MATCH_PARENT))
        }
        val outer = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            addView(bar, LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT))
            addView(frame, LinearLayout.LayoutParams(MATCH_PARENT, 0, 1f))
        }
        setContentView(outer)
        showTab(0)
        onDebugChanged(debugSwitch.isChecked)
        renderDebug()
    }

    /** Settings or live view, what the live view contains, and the system bars (hidden while the live view is shown). */
    private fun updateStreamViews() {
        val onStream = currentTab == 0
        val live = running && !showSettings
        settingsPage.visibility = if (live) View.GONE else View.VISIBLE
        livePage.visibility = if (live) View.VISIBLE else View.GONE
        val withPreview = previewSwitch.isChecked && track == null   // the track camera has no preview
        preview.visibility = if (withPreview) View.VISIBLE else View.INVISIBLE
        previewHint.text = if (withPreview) "" else if (track != null) "Track camera: no preview.\nThe numbers are on the Stats tab." else "Preview is off.\nThe numbers are on the Stats tab."
        settingsButton.visibility = if (running && onStream) View.VISIBLE else View.GONE
        settingsButton.text = if (showSettings) "Live view" else "Settings"
        applySystemBars(live && onStream)
    }
    private fun applySystemBars(hide: Boolean) {
        val c = WindowCompat.getInsetsController(window, window.decorView)
        c.systemBarsBehavior = WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
        if (hide) c.hide(WindowInsetsCompat.Type.systemBars()) else c.show(WindowInsetsCompat.Type.systemBars())
    }

    override fun onWindowFocusChanged(hasFocus: Boolean) {
        super.onWindowFocusChanged(hasFocus)
        if (hasFocus) updateStreamViews()   // dialogs and the app switcher bring the system bars back
    }

    private fun dp(v: Int) = (v * resources.displayMetrics.density).toInt()

    private fun showTab(tab: Int) {
        currentTab = tab
        streamPage.visibility = if (tab == 0) View.VISIBLE else View.GONE
        statsPage.visibility = if (tab == 1) View.VISIBLE else View.GONE
        usbPage.visibility = if (tab == 2) View.VISIBLE else View.GONE
        tabStream.alpha = if (tab == 0) 1f else 0.5f
        tabStats.alpha = if (tab == 1) 1f else 0.5f
        tabUsb.alpha = if (tab == 2) 1f else 0.5f
        updateStreamViews()
        if (tab == 1) renderDebug()
        // A button that is held while the page disappears would never see its "up" event.
        heldSteer = 0; heldThrottle = 0
        ui.removeCallbacks(usbTick)
        if (tab == 2) ui.post(usbTick)
    }
    // ---- debug mode: USB test and drive buttons ----

    /** A button that acts while it is held (touch down / up), like a stick: let go and the command is gone. */
    private fun holdButton(label: String, onDown: () -> Unit, onUp: () -> Unit) = Button(this).apply {
        text = label
        setOnTouchListener { v, e ->
            when (e.actionMasked) {
                MotionEvent.ACTION_DOWN -> { v.isPressed = true; onDown() }
                MotionEvent.ACTION_UP -> { v.isPressed = false; onUp(); v.performClick() }
                MotionEvent.ACTION_CANCEL -> { v.isPressed = false; onUp() }
            }
            true
        }
    }

    /**
     * The "USB debug" tab, landscape: controls on the left, the live USB panel on the right.
     *   Left:  Debug mode switch, USB test / Ask permission, throttle choice, hold-to-drive buttons, Arm / Lights / Disarm.
     *   Right: link state, command rates, firmware line, arm / disarm round trip, and in debug mode the raw firmware lines.
     * The drive buttons only work with Debug mode on (and a running USB link: the test below, or the stream with "Remote control (USB)").
     */
    private fun buildUsbPage(prefs: android.content.SharedPreferences): LinearLayout {
        fun weighted(vararg views: View) = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            views.forEach { addView(it, LinearLayout.LayoutParams(0, dp(64), 1f).apply { setMargins(dp(3), dp(3), dp(3), dp(3)) }) }
        }
        fun big(b: Button): Button = b.apply { isAllCaps = false; setTextSize(TypedValue.COMPLEX_UNIT_SP, 15f) }

        debugSwitch = SwitchCompat(this).apply {
            text = "Debug mode (raw log, test buttons)"
            isChecked = prefs.getBoolean(PREF_DEBUG, false)
            setOnCheckedChangeListener { _, on ->
                prefs.edit().putBoolean(PREF_DEBUG, on).apply()
                onDebugChanged(on)
            }
        }
        usbTestButton = big(Button(this).apply {
            text = "Start USB test"
            setOnClickListener { if (testMode) stopUsbTest() else startUsbTest() }
        })
        val askPermission = big(Button(this).apply {
            text = "Ask USB permission"
            setOnClickListener { control?.retryPermission() ?: setStatus("Start the USB test or the stream first") }
        })
        throttleSpinner = Spinner(this).apply {
            adapter = ArrayAdapter(this@MainActivity, android.R.layout.simple_spinner_dropdown_item,
                DebugDrive.THROTTLE_CHOICES.map { "throttle $it %" })
            setSelection(1)
        }
        armButton = big(Button(this).apply {
            setOnClickListener {
                armedLocal = !armedLocal
                if (!armedLocal) localUntilMs = SystemClock.elapsedRealtime() + 400
                refreshDriveButtons()
            }
        })
        lightsButton = big(Button(this).apply {
            setOnClickListener { lightsLocal = !lightsLocal; if (!lightsLocal) localUntilMs = SystemClock.elapsedRealtime() + 400; refreshDriveButtons() }
        })
        val disarm = big(Button(this).apply {
            text = "Disarm"
            setOnClickListener { resetLocalDrive(); localUntilMs = SystemClock.elapsedRealtime() + 400 }
        })
        val left = big(holdButton("◀ Left", { heldSteer = -1 }, { heldSteer = 0 }))
        val right = big(holdButton("Right ▶", { heldSteer = 1 }, { heldSteer = 0 }))
        val fwd = big(holdButton("▲ Fwd", { heldThrottle = 1 }, { heldThrottle = 0 }))
        val rev = big(holdButton("▼ Rev", { heldThrottle = -1 }, { heldThrottle = 0 }))
        refreshDriveButtons()

        // Everything below the debug switch that needs debug mode (greyed out while it is off).
        driveGroup = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            addView(throttleSpinner, LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT))
            addView(weighted(left, right), LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT))
            addView(weighted(fwd, rev), LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT))
            addView(weighted(armButton, lightsButton, disarm), LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT))
        }
        val controls = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            addView(debugSwitch, LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT))
            addView(weighted(usbTestButton, askPermission), LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT))
            addView(driveGroup, LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT))
        }

        usbText = TextView(this).apply {
            typeface = android.graphics.Typeface.MONOSPACE
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f)
        }
        return LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            setPadding(dp(8), dp(4), dp(8), dp(4))
            addView(ScrollView(this@MainActivity).apply { addView(controls) }, LinearLayout.LayoutParams(0, MATCH_PARENT, 1f))
            addView(ScrollView(this@MainActivity).apply { addView(usbText); setPadding(dp(8), 0, 0, 0) }, LinearLayout.LayoutParams(0, MATCH_PARENT, 1f))
        }
    }

    private fun setEnabledAll(v: View, on: Boolean) {
        v.isEnabled = on
        v.alpha = if (on) 1f else 0.4f
        if (v is android.view.ViewGroup) for (i in 0 until v.childCount) setEnabledAll(v.getChildAt(i), on)
    }

    private fun refreshDriveButtons() {
        armButton.text = if (armedLocal) "Armed" else "Arm"
        lightsButton.text = if (lightsLocal) "Lights on" else "Lights"
    }

    /** All local button state back to neutral / disarmed / lights off. */
    private fun resetLocalDrive() {
        heldSteer = 0; heldThrottle = 0; armedLocal = false; lightsLocal = false
        refreshDriveButtons()
    }

    private fun onDebugChanged(on: Boolean) {
        setEnabledAll(driveGroup, on)
        control?.debug = on
        ui.removeCallbacks(driveTick)
        if (on) ui.post(driveTick) else {
            val wasArmed = armedLocal || lightsLocal
            resetLocalDrive()
            if (wasArmed) localUntilMs = SystemClock.elapsedRealtime() + 400
        }
        renderUsb()
        renderDebug()
    }

    /** Text of the USB debug tab, refreshed 4 times a second while that tab is visible. */
    private fun renderUsb() {
        usbText.text = control?.statusText()
            ?: ("USB link is not running.\n\n" +
                "\"Start USB test\" runs only the link to the board (no camera, relay or WebRTC): " +
                "cable, permission, board and the buttons on the bench.\n\n" +
                "With a stream, switch \"Remote control (USB)\" on in the Stream tab before Start.")
    }

    private val usbTick = object : Runnable {
        override fun run() {
            if (usbPage.visibility != View.VISIBLE) return
            renderUsb()
            ui.postDelayed(this, 250)
        }
    }

    override fun onPause() {
        // Leaving the app must never leave a drive command behind: buttons off, a last disarmed frame goes out.
        if (armedLocal || lightsLocal || heldSteer != 0 || heldThrottle != 0) localUntilMs = SystemClock.elapsedRealtime() + 400
        resetLocalDrive()
        super.onPause()
    }

    /** USB link and debug panel without relay, camera or WebRTC: to check the cable, the permission and the board on the bench. */
    private fun startUsbTest() {
        if (running || testMode) return
        val link = UsbControlLink(this).also { it.debug = debugSwitch.isChecked }
        control = link
        link.start()
        testMode = true
        usbTestButton.text = "Stop USB test"
        startMonitoring()
        setStatus("USB test running (no stream)")
        renderDebug()
        renderUsb()
    }

    private fun stopUsbTest() {
        if (!testMode) return
        testMode = false
        resetLocalDrive()
        control?.stop(); control = null  // last frame to the board: neutral + disarmed
        stopMonitoring()
        usbTestButton.text = "Start USB test"
        setStatus("USB test stopped")
        renderDebug()
        renderUsb()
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
        val uiLine = "ui|thread %d fps, worst %.0f ms, janky %d\n".format(uiFrames, uiWorstMs, uiJanky)
        if (monitoring) { uiFrames = 0; uiWorstMs = 0.0; uiJanky = 0 }

        return "## Phone\n" +
            "thermal|%s, battery %.1f C %d%%%s\n".format(thermal, tempC, level, if (charging) " (charging)" else "") +
            "app|CPU %.0f%% (100%% = 1 of %d cores), heap %d MB\n".format(cpuPct, rt.availableProcessors(), heapMb) +
            uiLine +
            "preview|%s".format(if (previewSwitch.isChecked) "on" else "off")
    }

    private fun renderDebug() {
        val parts = streamStats.split("@@\n", limit = 2)
        val left = if (!running) "## Stream\nstate|not streaming, press Start\n" else "## Connection\nroom|${room.ifEmpty { "-" }}\n" + parts[0].removePrefix("## Connection\n")
        val extras = (control?.let { "## USB link to the board\n" + it.statusText() + "\n\n" } ?: "") +
            (track?.let { "## Track camera\n" + it.statusText() + "\n\n" } ?: "") +
            (telemetry?.let { "## Sensors (accel + GPS)\n" + it.statusText() + "\n\n" } ?: "")
        statsLeft.text = styled(left)
        statsRight.text = styled((parts.getOrElse(1) { "" }) + extras + deviceStats())
    }

    /** Sections ("## Title") in bold teal, row labels ("label|value") in grey and aligned, the rest as it is. */
    private fun styled(text: String): CharSequence {
        val out = SpannableStringBuilder()
        for (line in text.trimEnd('\n').split('\n')) {
            val start = out.length
            val bar = line.indexOf('|')
            when {
                line.startsWith("## ") -> {
                    out.append(line.substring(3))
                    out.setSpan(StyleSpan(android.graphics.Typeface.BOLD), start, out.length, 0)
                    out.setSpan(ForegroundColorSpan(0xFF00796B.toInt()), start, out.length, 0)
                    out.setSpan(RelativeSizeSpan(1.15f), start, out.length, 0)
                }
                bar in 0..14 -> {
                    out.append(line.substring(0, bar).padEnd(LABEL_WIDTH))
                    out.setSpan(ForegroundColorSpan(0xFF757575.toInt()), start, out.length, 0)
                    out.append(line.substring(bar + 1))
                }
                else -> out.append(line)
            }
            out.append('\n')
        }
        return out
    }
    private fun requestAndStart() {
        fun missing(p: String) = ContextCompat.checkSelfPermission(this, p) != PackageManager.PERMISSION_GRANTED
        val needed = ArrayList<String>()
        if (missing(Manifest.permission.CAMERA)) needed.add(Manifest.permission.CAMERA)
        if (telemetrySwitch.isChecked && missing(Manifest.permission.ACCESS_FINE_LOCATION)) {
            // Android 12+ wants coarse together with fine.
            needed.add(Manifest.permission.ACCESS_FINE_LOCATION)
            needed.add(Manifest.permission.ACCESS_COARSE_LOCATION)
        }
        if (needed.isEmpty()) startStreaming() else permissions.launch(needed.toTypedArray())
    }

    private fun startStreaming() {
        val url = urlInput.text.toString().trim()
        if (!url.startsWith("ws://") && !url.startsWith("wss://")) {
            setStatus("URL must start with ws:// or wss://")
            return
        }
        getPreferences(Context.MODE_PRIVATE).edit().putString(PREF_URL, url).apply()

        if (trackSwitch.isChecked) { startTrackCamera(url); return }

        if (testMode) stopUsbTest()  // the stream brings its own USB link
        usbTestButton.isEnabled = false
        acquireWifiLock()

        val sig = SignalingClient(object : SignalingClient.Listener {
            override fun onOpen() {
                runOnUiThread { setStatus("Connected to signaling, waiting for receiver…") }
                // sfu: send ONE stream to the relay, which copies it to the driver and to every spectator (VIEW, split screens); the
                // phone's Wi-Fi uplink does not grow with the number of watchers. A relay without the forwarder ignores the flag
                // and the old peer-to-peer connection to the driver is used.
                signaling?.send(JSONObject().put("type", "join").put("role", "sender").put("sfu", true))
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
            override fun onUsbH264Failed() {
                runOnUiThread {
                    if (!running) return@runOnUiThread
                    usbH264Switch.isChecked = false   // remembered: the next starts use VP8 too
                    setStatus("USB webcam: no hardware H.264 encoder left, restarting with VP8")
                    stopStreaming()
                    ui.postDelayed({ if (!running) requestAndStart() }, 1000)
                }
            }
        })
        streamer = s
        s.usbH264 = usbH264Switch.isChecked
        s.setPreviewEnabled(previewSwitch.isChecked)
        s.cameraMode = CameraMode.values()[cameraSpinner.selectedItemPosition]
        s.cameraChoice = CameraChoice.values()[choiceSpinner.selectedItemPosition]
        cameraSpinner.isEnabled = false; choiceSpinner.isEnabled = false // changing the pipeline needs a restart of the stream
        s.controlEnabled = controlSwitch.isChecked
        s.telemetryEnabled = telemetrySwitch.isChecked
        s.rearCameraEnabled = rearSwitch.isChecked
        s.usbWebcamEnabled = usbCamSwitch.isChecked
        controlSwitch.isEnabled = false; telemetrySwitch.isEnabled = false; rearSwitch.isEnabled = false; usbCamSwitch.isEnabled = false
        if (s.telemetryEnabled) {
            // The GPS fix also goes to the relay (signaling connection), so every player's minimap shows all cars.
            telemetry = TelemetrySource(this, { s.sendTelemetry(it) }, { fix ->
                signaling?.send(fix.put("type", "position"))
            }).also { it.start() }
        }
        if (s.controlEnabled) {
            val link = UsbControlLink(this)
            link.debug = debugSwitch.isChecked
            control = link
            s.onControlCommand = { link.setCommand(it) }
            link.start()
        }
        s.initPreview(preview)
        s.start()

        room = android.net.Uri.parse(url.replaceFirst("ws", "http")).getQueryParameter("room") ?: "default"
        running = true
        toggle.text = "Stop"
        showSettings = false
        updateStreamViews()
        sig.connect(url)
        startMonitoring()
    }

    /**
     * Track camera mode: the car URL becomes a track URL (room -> track, password dropped), the back camera feeds a hardware H.264 encoder
     * and the relay forwards the one stream to every viewer. No WebRTC, no USB link, no telemetry.
     */
    private fun startTrackCamera(url: String) {
        val trackUrl = TrackUrl.fromRoomUrl(url)
        val name = TrackUrl.nameOf(trackUrl)
        if (testMode) stopUsbTest()
        usbTestButton.isEnabled = false
        acquireWifiLock()
        val t = TrackStreamer(this, object : TrackStreamer.Listener {
            override fun onState(text: String) { runOnUiThread { setStatus(text) } }
            override fun onViewers(count: Int) { runOnUiThread { setStatus("Track camera '$name': $count watching") } }
            override fun onStopped(reason: String) { runOnUiThread { if (running) { setStatus("Track camera stopped: $reason"); stopStreaming() } } }
        })
        track = t
        t.choice = CameraChoice.values()[choiceSpinner.selectedItemPosition]
        cameraSpinner.isEnabled = false; choiceSpinner.isEnabled = false
        controlSwitch.isEnabled = false; telemetrySwitch.isEnabled = false; rearSwitch.isEnabled = false; usbCamSwitch.isEnabled = false; usbH264Switch.isEnabled = false; trackSwitch.isEnabled = false
        room = "track $name"
        running = true
        toggle.text = "Stop"
        showSettings = false
        updateStreamViews()
        setStatus("Track camera '$name': connecting ...")
        t.start(trackUrl)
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
            // Forwarder only: how many browsers watch. At 0 the picture is not encoded or sent at all.
            "watchers" -> streamer?.setWatchers(msg.optInt("count", -1))
        }
    }

    private fun stopStreaming() {
        running = false
        toggle.text = "Start"
        signaling?.close(); signaling = null
        track?.stop(); track = null
        // release() also frees the preview renderer + EGL context, so the next
        // Start can re-init them cleanly.
        streamer?.release(); streamer = null
        resetLocalDrive()
        control?.stop(); control = null // writes a final neutral/disarmed frame to the board
        telemetry?.stop(); telemetry = null
        stopMonitoring()
        usbTestButton.isEnabled = true
        cameraSpinner.isEnabled = true; choiceSpinner.isEnabled = true
        controlSwitch.isEnabled = true; telemetrySwitch.isEnabled = true; rearSwitch.isEnabled = true; usbCamSwitch.isEnabled = true; usbH264Switch.isEnabled = true; trackSwitch.isEnabled = true
        streamStats = ""; room = ""
        renderDebug()
        releaseWifiLock()
        showSettings = false
        updateStreamViews()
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
        ui.removeCallbacks(driveTick)
        if (testMode) stopUsbTest()
        if (running) stopStreaming()
        super.onDestroy()
    }

    companion object {
        // Key bumped from "server_url" so a URL saved by an older build does not hide the new default.
        private const val PREF_URL = "server_url_v2"
        // LAN test defaults (streamhost, the open "Default" lobby). For a lobby with a password add &password=... ; for the internet use the wss://game.malpy.de URL.
        private const val DEFAULT_URL = "ws://192.168.178.170:8080/?lobby=Default&room=car1"
        private const val PREF_PREVIEW = "preview_enabled"
        private const val PREF_EXPERIMENTAL_OLD = "experimental_camera" // boolean switch of the previous build
        private const val PREF_CAMERA_MODE = "camera_mode"
        private const val PREF_CAMERA_CHOICE = "camera_choice"
        private const val PREF_CONTROL = "control_enabled"
        private const val PREF_TELEMETRY = "telemetry_enabled"
        private const val PREF_REAR = "rear_camera_enabled"
        private const val PREF_USBCAM = "usb_webcam_enabled"
        private const val PREF_USB_H264 = "usb_webcam_h264"
        private const val PREF_TRACK = "track_camera"
        private const val PREF_DEBUG = "debug_mode"
        private const val LABEL_WIDTH = 12     // column of the labels on the statistics tab
        private val THERMAL_NAMES = listOf("NONE", "LIGHT", "MODERATE", "SEVERE", "CRITICAL", "EMERGENCY", "SHUTDOWN")
    }
}
