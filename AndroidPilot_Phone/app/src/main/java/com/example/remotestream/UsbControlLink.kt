package com.example.remotestream

import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.hardware.usb.UsbDevice
import android.hardware.usb.UsbManager
import android.os.Build
import android.os.Handler
import android.os.HandlerThread
import android.os.SystemClock
import android.util.Log
import androidx.core.content.ContextCompat
import com.hoho.android.usbserial.driver.UsbSerialPort
import com.hoho.android.usbserial.driver.UsbSerialProber
import com.hoho.android.usbserial.util.SerialInputOutputManager

/**
 * USB-OTG serial link to the RC controller board (ESP8266 / Arduino / Pico, see AndroidPilot_Bridge/).
 *
 * Commands arrive from the data channel via [setCommand]; a 50 Hz tick writes the latest one to the board.
 * In debug mode the buttons of the app can send commands too ([setLocalCommand]); they win while they keep arriving.
 * If no command was received for [STALE_MS] the tick writes a neutral, disarmed frame instead, and the
 * firmware has its own independent failsafe on top of that.
 */
class UsbControlLink(context: Context) {

    private val ctx = context.applicationContext
    private val usb = ctx.getSystemService(Context.USB_SERVICE) as UsbManager
    private val thread = HandlerThread("UsbControl").also { it.start() }
    private val handler = Handler(thread.looper)

    @Volatile private var running = false
    @Volatile private var port: UsbSerialPort? = null
    private var io: SerialInputOutputManager? = null
    private var deviceName = ""
    private var permissionAsked = false
    private var lastConnectTryMs = 0L

    @Volatile private var linkState = "off"
    @Volatile private var firmwareLine = ""
    private val rxBuf = StringBuilder()

    /** Debug mode: the panel also shows the raw lines from the firmware, byte counters and every USB device seen. */
    @Volatile var debug = false
    @Volatile private var permissionDenied = false
    @Volatile private var rxBytes = 0L
    @Volatile private var rxLines = 0L
    @Volatile private var sLines = 0L
    private val recentLines = ArrayDeque<String>()   // handler thread only; copied for the panel
    @Volatile private var recentText = ""
    @Volatile private var devicesSeen = ""

    // Latest command from the data channel.
    @Volatile private var cmd = ControlFrame.Command(0, 0, 0)
    @Volatile private var cmdAtMs = 0L
    // Latest command from the debug buttons on this phone (wins while fresh, see DebugDrive.pick).
    @Volatile private var localCmd = ControlFrame.Command(0, 0, 0)
    @Volatile private var localAtMs = 0L

    // Round trip of Arm / Disarm: from the button (a local command with a changed ARM flag) to the first "S ..." line that shows the new state.
    private var lastLocalArm = false
    @Volatile private var armChangeAt = 0L
    @Volatile private var armChangeTo = false
    @Volatile private var ackLastMs = -1L
    @Volatile private var ackMaxMs = 0L
    @Volatile private var ackCount = 0
    @Volatile private var cmdsReceived = 0L
    private var lastCmdsReceived = 0L
    @Volatile private var cmdsPerSec = 0L
    private var lastRateMs = 0L
    @Volatile private var framesWritten = 0L
    private var seq = 0

    private val permissionReceiver = object : BroadcastReceiver() {
        override fun onReceive(c: Context, i: Intent) {
            when (i.action) {
                ACTION_PERMISSION -> {
                    val granted = i.getBooleanExtra(UsbManager.EXTRA_PERMISSION_GRANTED, false)
                    handler.post {
                        if (granted) { permissionDenied = false; connect() }
                        else { permissionDenied = true; linkState = "USB permission denied (tap \"Ask USB permission\" or replug)" }
                    }
                }
                UsbManager.ACTION_USB_DEVICE_DETACHED -> handler.post { disconnect("device detached") }
            }
        }
    }

    fun start() {
        if (running) return
        running = true
        linkState = "searching"
        val f = IntentFilter(ACTION_PERMISSION).apply { addAction(UsbManager.ACTION_USB_DEVICE_DETACHED) }
        ContextCompat.registerReceiver(ctx, permissionReceiver, f, ContextCompat.RECEIVER_NOT_EXPORTED)
        handler.post(tick)
    }

    fun stop() {
        if (!running) return
        running = false
        handler.removeCallbacks(tick)
        // Last words to the board: neutral + disarmed.
        handler.post {
            writeFrame(ControlFrame.Command(0, 0, 0))
            disconnect("stopped")
        }
        try { ctx.unregisterReceiver(permissionReceiver) } catch (_: IllegalArgumentException) {}
        thread.quitSafely()
    }

    /** From the data channel. Called on a libwebrtc thread. */
    fun setCommand(c: ControlFrame.Command) {
        cmd = c
        cmdAtMs = SystemClock.elapsedRealtime()
        cmdsReceived++
    }

    /** From the debug buttons (UI thread). Wins over the browser's command while it keeps arriving (stale after [STALE_MS]). */
    fun setLocalCommand(c: ControlFrame.Command) {
        val now = SystemClock.elapsedRealtime()
        if (c.armed != lastLocalArm) {
            lastLocalArm = c.armed
            armChangeTo = c.armed
            armChangeAt = now
        }
        localCmd = c
        localAtMs = now
    }

    /** True while the serial port is open. */
    fun isConnected() = port != null

    /** After a denied permission: ask again. */
    fun retryPermission() {
        handler.post { permissionDenied = false; permissionAsked = false; connect() }
    }

    private val tick = object : Runnable {
        override fun run() {
            if (!running) return
            val now = SystemClock.elapsedRealtime()
            if (now - lastRateMs >= 1000) {
                cmdsPerSec = cmdsReceived - lastCmdsReceived
                lastCmdsReceived = cmdsReceived
                lastRateMs = now
            }
            if (port == null) {
                if (now - lastConnectTryMs >= 2000) { lastConnectTryMs = now; connect() }
            } else {
                writeFrame(DebugDrive.pick(now, localCmd, localAtMs, cmd, cmdAtMs, STALE_MS))
            }
            handler.postDelayed(this, 1000L / TICK_HZ)
        }
    }

    private fun connect() {
        if (!running || port != null) return
        val prober = UsbSerialProber.getDefaultProber()
        val drivers = prober.findAllDrivers(usb)
        val driver = drivers.firstOrNull()
        // Everything the phone sees on its USB port, with or without a driver: the first thing to look at when nothing connects.
        devicesSeen = usb.deviceList.values.joinToString("  ") { d ->
            "%04x:%04x(%s)".format(d.vendorId, d.productId, prober.probeDevice(d)?.javaClass?.simpleName?.removeSuffix("SerialDriver") ?: "no driver")
        }
        if (driver == null) {
            linkState = if (usb.deviceList.isEmpty()) "no USB device (cable / OTG adapter?)" else "no USB serial device (no driver for what is plugged in)"
            return
        }
        val dev: UsbDevice = driver.device
        if (!usb.hasPermission(dev)) {
            if (permissionDenied) return  // keeps the "denied" text until retryPermission() or a replug
            linkState = "waiting for USB permission"
            if (!permissionAsked) {
                permissionAsked = true
                val flags = if (Build.VERSION.SDK_INT >= 31) PendingIntent.FLAG_MUTABLE else 0
                val pi = PendingIntent.getBroadcast(ctx, 0, Intent(ACTION_PERMISSION).setPackage(ctx.packageName), flags)
                usb.requestPermission(dev, pi)
            }
            return
        }
        val conn = usb.openDevice(dev)
        if (conn == null) { linkState = "cannot open device"; return }
        val p = driver.ports.firstOrNull()
        if (p == null) { linkState = "device has no serial port"; conn.close(); return }
        try {
            p.open(conn)
            p.setParameters(BAUD, 8, UsbSerialPort.STOPBITS_1, UsbSerialPort.PARITY_NONE)
            // NodeMCU/Wemos auto-reset circuit: DTR/RTS asserted would reset the ESP8266 or put it in flash mode.
            try { p.dtr = false; p.rts = false } catch (_: Exception) {}
        } catch (e: Exception) {
            linkState = "open failed: ${e.message}"
            Log.e(TAG, "open failed", e)
            try { p.close() } catch (_: Exception) {}
            return
        }
        port = p
        deviceName = "%04x:%04x %s".format(dev.vendorId, dev.productId, driver.javaClass.simpleName.removeSuffix("SerialDriver"))
        io = SerialInputOutputManager(p, object : SerialInputOutputManager.Listener {
            override fun onNewData(data: ByteArray) {
                handler.post { onSerialData(data) }
            }
            override fun onRunError(e: Exception) {
                handler.post { disconnect("read error: ${e.message}") }
            }
        }).also { it.start() }
        linkState = "connected"
        Log.i(TAG, "connected: $deviceName")
    }

    private fun disconnect(reason: String) {
        io?.stop(); io = null
        try { port?.close() } catch (_: Exception) {}
        port = null
        permissionAsked = false
        permissionDenied = false
        firmwareLine = ""
        linkState = if (running) "lost ($reason)" else "off"
    }

    private fun writeFrame(c: ControlFrame.Command) {
        val p = port ?: return
        try {
            p.write(ControlFrame.encode(seq++ and 0xFF, c.steer, c.throttle, c.flags), WRITE_TIMEOUT_MS)
            framesWritten++
        } catch (e: Exception) {
            Log.w(TAG, "write failed: ${e.message}")
            disconnect("write error")
        }
    }

    /** Keeps the last complete "S ..." status line printed by the firmware. */
    private fun onSerialData(data: ByteArray) {
        rxBytes += data.size
        for (b in data) {
            val ch = (b.toInt() and 0xFF).toChar()
            if (ch == '\n') {
                val line = rxBuf.toString().trim()
                if (line.startsWith("S ")) {
                    firmwareLine = line
                    sLines++
                    val pendingSince = armChangeAt
                    if (pendingSince != 0L && line.contains("armed=1") == armChangeTo) {
                        val d = SystemClock.elapsedRealtime() - pendingSince
                        ackLastMs = d
                        if (d > ackMaxMs) ackMaxMs = d
                        ackCount++
                        armChangeAt = 0L
                    }
                }
                if (line.isNotEmpty()) {
                    rxLines++
                    if (debug && !line.startsWith("S ")) {
                        // The firmware's own "# ..." log (boot, Wi-Fi, OTA, arm / failsafe events). The status line is shown
                        // separately above; it would push everything else out within seconds. Newest first.
                        recentLines.addFirst(line)
                        while (recentLines.size > RECENT_LINES) recentLines.removeLast()
                        recentText = recentLines.joinToString("\n") { "      fw> $it" }
                    }
                }
                rxBuf.setLength(0)
            } else if (ch >= ' ' && ch.code < 127 && rxBuf.length < 120) {
                rxBuf.append(ch)
            }
        }
    }

    /** Debug-panel text (two lines). */
    fun statusText(): String {
        val age = if (cmdAtMs == 0L) -1 else SystemClock.elapsedRealtime() - cmdAtMs
        val base = "ctl   usb %s%s\n".format(linkState, if (port != null) " [$deviceName]" else "") +
            "      cmds in %d/s (age %s ms)   frames out %d\n".format(
                cmdsPerSec, if (age < 0) "-" else age.toString(), framesWritten) +
            "      fw: " + firmwareLine.ifEmpty { "-" }
        if (!debug) return base
        val localAge = if (localAtMs == 0L) -1 else SystemClock.elapsedRealtime() - localAtMs
        val pending = armChangeAt
        val ack = when {
            pending != 0L -> "waiting for the board %d ms (refused? throttle must be at neutral)".format(SystemClock.elapsedRealtime() - pending)
            ackLastMs >= 0 -> "last %d ms, worst %d ms, %d changes".format(ackLastMs, ackMaxMs, ackCount)
            else -> "-"
        }
        return base + "\n" +
            "      arm/disarm to board: " + ack + "\n" +
            "      source %s   rx %d B, %d lines (%d status)\n".format(if (localAge in 0..STALE_MS) "buttons" else "browser", rxBytes, rxLines, sLines) +
            "      usb devices: " + devicesSeen.ifEmpty { "-" } +
            (if (recentText.isNotEmpty()) "\n" + recentText else "")
    }

    /** One short line for the browser HUD. */
    fun browserStatus(): String =
        "usb $linkState" + (if (firmwareLine.isNotEmpty()) " | " + firmwareLine.removePrefix("S ") else "")

    companion object {
        private const val TAG = "UsbControlLink"
        private const val ACTION_PERMISSION = "com.example.remotestream.USB_PERMISSION"
        private const val BAUD = 115200
        private const val TICK_HZ = 50
        private const val STALE_MS = 200L
        private const val WRITE_TIMEOUT_MS = 50
        private const val RECENT_LINES = 40
    }
}
