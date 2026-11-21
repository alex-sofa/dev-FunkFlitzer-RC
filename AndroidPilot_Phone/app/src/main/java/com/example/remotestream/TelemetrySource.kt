package com.example.remotestream

import android.Manifest
import android.content.Context
import android.content.pm.PackageManager
import android.hardware.Sensor
import android.hardware.SensorEvent
import android.hardware.SensorEventListener
import android.hardware.SensorManager
import android.location.Location
import android.location.LocationListener
import android.location.LocationManager
import android.os.Bundle
import android.os.Handler
import android.os.HandlerThread
import android.os.SystemClock
import android.util.Log
import android.view.WindowManager
import androidx.core.content.ContextCompat
import org.json.JSONObject
import java.util.Locale

/**
 * Phone sensors for the browser cockpit: accelerometer (about 20 messages/s, mean of the samples in each
 * interval) and GPS/network location (one message per fix). Messages are JSON text for the "telemetry"
 * data channel:
 *   {"a":[lateral,vertical,longitudinal]}                       m/s^2, gravity included
 *   {"g":{"lat":..,"lon":..,"alt":..,"acc":..,"spd":..,"brg":..,"prov":"gps"}}
 *
 * Axes assume the phone is mounted landscape with the back camera looking forward (screen facing the rear):
 * lateral + = car right, vertical + = up (about +9.8 at rest), longitudinal + = forward.
 * The display rotation is taken into account, so it works for either landscape orientation.
 */
class TelemetrySource(
    context: Context,
    private val send: (String) -> Unit,
    /** Every location fix as {lat, lon, acc?, spd?, brg?}: the app forwards it to the relay for the minimaps of all players. */
    private val onFix: ((JSONObject) -> Unit)? = null,
) : SensorEventListener {

    private val ctx = context.applicationContext
    private val sm = ctx.getSystemService(Context.SENSOR_SERVICE) as SensorManager
    private val lm = ctx.getSystemService(Context.LOCATION_SERVICE) as LocationManager
    private val wm = ctx.getSystemService(Context.WINDOW_SERVICE) as WindowManager
    private val thread = HandlerThread("Telemetry").also { it.start() }
    private val handler = Handler(thread.looper)

    @Volatile private var running = false
    private val sum = DoubleArray(3)
    private var n = 0
    @Volatile private var last = DoubleArray(3)
    @Volatile private var accelMessages = 0L
    @Volatile private var accelState = "off"
    @Volatile private var gpsState = "off"
    @Volatile private var lastFixAtMs = 0L
    @Volatile private var lastFixText = ""

    private val locationListener = object : LocationListener {
        override fun onLocationChanged(loc: Location) {
            lastFixAtMs = SystemClock.elapsedRealtime()
            lastFixText = "%s ±%.0f m".format(loc.provider ?: "?", if (loc.hasAccuracy()) loc.accuracy else 0f)
            gpsState = "fix"
            send(locationJson(loc))
            onFix?.let { cb ->
                val fix = JSONObject().put("lat", loc.latitude).put("lon", loc.longitude)
                if (loc.hasAccuracy()) fix.put("acc", Math.round(loc.accuracy))
                if (loc.hasSpeed()) fix.put("spd", Math.round(loc.speed * 10) / 10.0)
                if (loc.hasBearing()) fix.put("brg", Math.round(loc.bearing))
                cb(fix)
            }
        }
        override fun onProviderEnabled(provider: String) {}
        override fun onProviderDisabled(provider: String) {}
        @Deprecated("Deprecated in Java")
        override fun onStatusChanged(provider: String?, status: Int, extras: Bundle?) {}
    }

    fun start() {
        if (running) return
        running = true

        val acc = sm.getDefaultSensor(Sensor.TYPE_ACCELEROMETER)
        if (acc == null) accelState = "no accelerometer"
        else {
            sm.registerListener(this, acc, SensorManager.SENSOR_DELAY_GAME, handler)
            accelState = "on"
        }

        val granted = ContextCompat.checkSelfPermission(ctx, Manifest.permission.ACCESS_FINE_LOCATION) ==
            PackageManager.PERMISSION_GRANTED
        if (!granted) gpsState = "no location permission"
        else {
            gpsState = "waiting for fix"
            // Listen to both: indoors only the network provider answers, outdoors GPS is the accurate one.
            for (p in listOf(LocationManager.GPS_PROVIDER, LocationManager.NETWORK_PROVIDER)) {
                try {
                    if (lm.isProviderEnabled(p)) lm.requestLocationUpdates(p, 1000L, 0f, locationListener, thread.looper)
                } catch (e: SecurityException) {
                    gpsState = "no location permission"
                } catch (e: Exception) {
                    Log.w(TAG, "location provider $p failed: ${e.message}")
                }
            }
        }
        handler.postDelayed(tick, TICK_MS)
    }

    fun stop() {
        if (!running) return
        running = false
        sm.unregisterListener(this)
        try { lm.removeUpdates(locationListener) } catch (_: Exception) {}
        handler.removeCallbacks(tick)
        thread.quitSafely()
        accelState = "off"; gpsState = "off"
    }

    // ---- accelerometer ----

    @Suppress("DEPRECATION")
    override fun onSensorChanged(e: SensorEvent) {
        val x = e.values[0].toDouble(); val y = e.values[1].toDouble(); val z = e.values[2].toDouble()
        // Device frame -> screen frame for the current display rotation (Surface.ROTATION_x = 0..3).
        val xs: Double; val ys: Double
        when (wm.defaultDisplay.rotation) {
            1 -> { xs = -y; ys = x }
            2 -> { xs = -x; ys = -y }
            3 -> { xs = y; ys = -x }
            else -> { xs = x; ys = y }
        }
        // Screen frame (x right, y up, z out of the screen toward the rear) -> car frame.
        sum[0] += xs; sum[1] += ys; sum[2] += -z
        n++
    }

    override fun onAccuracyChanged(sensor: Sensor?, accuracy: Int) {}

    private val tick = object : Runnable {
        override fun run() {
            if (!running) return
            if (n > 0) {
                val m = doubleArrayOf(sum[0] / n, sum[1] / n, sum[2] / n)
                last = m
                sum.fill(0.0); n = 0
                send(String.format(Locale.US, "{\"a\":[%.2f,%.2f,%.2f]}", m[0], m[1], m[2]))
                accelMessages++
            }
            handler.postDelayed(this, TICK_MS)
        }
    }

    private fun locationJson(loc: Location): String {
        val g = JSONObject()
            .put("lat", loc.latitude)
            .put("lon", loc.longitude)
            .put("prov", loc.provider ?: "?")
        if (loc.hasAltitude()) g.put("alt", Math.round(loc.altitude))
        if (loc.hasAccuracy()) g.put("acc", Math.round(loc.accuracy))
        if (loc.hasSpeed()) g.put("spd", Math.round(loc.speed * 10) / 10.0)   // m/s
        if (loc.hasBearing()) g.put("brg", Math.round(loc.bearing))
        return JSONObject().put("g", g).toString()
    }

    /** Debug-panel text (two lines). */
    fun statusText(): String {
        val age = if (lastFixAtMs == 0L) "-" else "%.0f s".format((SystemClock.elapsedRealtime() - lastFixAtMs) / 1000.0)
        val l = last
        return "sens  accel %s  lat %.1f  vert %.1f  long %.1f m/s2  (%d msgs)\n".format(
            accelState, l[0], l[1], l[2], accelMessages) +
            "      gps %s%s".format(gpsState, if (lastFixAtMs != 0L) "  $lastFixText  age $age" else "")
    }

    companion object {
        private const val TAG = "TelemetrySource"
        private const val TICK_MS = 50L // 20 Hz
    }
}
