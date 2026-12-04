package com.example.remotestream

import android.content.Context
import android.hardware.camera2.CameraCharacteristics
import android.hardware.camera2.CameraManager
import android.os.Build
import android.util.Log
import kotlin.math.abs
import kotlin.math.atan
import kotlin.math.hypot

/** Which of the phone's cameras films the main picture (applies on the next Start). [REGULAR] is the baseline and the default. */
enum class CameraChoice(val label: String) {
    REGULAR("Regular (back)"),
    WIDE("Wide angle (back)"),
    FRONT("Rear (front-side camera)"),
}

/**
 * What Android tells about one camera.
 *
 * @param fov          diagonal field of view in degrees (0 = unknown).
 * @param minZoom      smallest zoom ratio (Android 11+); below 1 the phone reaches a wider lens by "zooming out".
 * @param physical     lenses hidden behind a logical multi-camera (Android 9+); apps cannot list them as cameras of their own.
 */
data class Lens(
    val id: String,
    val front: Boolean,
    val fov: Double,
    val minZoom: Float = 1f,
    val physical: List<Lens> = emptyList(),
) {
    /** For the log: what this phone offers, to understand reports from other models. */
    fun summary(): String = "$id ${if (front) "front" else "back"} %.0f°".format(fov) +
        (if (minZoom < 1f) " zoom from %.1f".format(minZoom) else "") +
        (if (physical.isEmpty()) "" else " [lenses " + physical.joinToString { "%s %.0f°".format(it.id, it.fov) } + "]")
}

/** How to open the chosen camera: the id, and for a wide lens that has no id of its own, the physical lens or the zoom ratio. */
data class CameraPick(val id: String, val physicalId: String? = null, val zoomRatio: Float? = null, val fov: Double = 0.0) {
    /** libwebrtc's own capturer (the baseline) can only open a camera by its id. */
    val needsOwnSession get() = physicalId != null || zoomRatio != null

    fun describe() = "camera $id" +
        (physicalId?.let { ", lens $it" } ?: "") +
        (zoomRatio?.let { ", zoom %.1fx".format(it) } ?: "") +
        (if (fov > 0) ", %.0f°".format(fov) else "")
}

/** One way to start the main camera: which one, and with which capture path. */
data class CameraAttempt(val pick: CameraPick, val mode: CameraMode)

object CameraSelector {
    /** A lens counts as "wide angle" when it sees at least this many degrees more (diagonally) than the regular one. */
    private const val WIDE_MARGIN_DEG = 10.0
    private const val ZOOM_COUNTS_BELOW = 0.85f
    private const val USUAL_FOV_DEG = 80.0
    private const val TAG = "CameraSelector"

    fun diagonalFov(sensorWidthMm: Float, sensorHeightMm: Float, focalMm: Float): Double =
        if (focalMm <= 0f) 0.0 else Math.toDegrees(2 * atan(hypot(sensorWidthMm.toDouble(), sensorHeightMm.toDouble()) / (2 * focalMm)))

    /**
     * What a camera sees when opened normally. Some bundles report several focal lengths (wide, normal, tele) for one camera:
     * the one closest to an ordinary phone lens is what filming starts with.
     */
    fun usualFov(sensorWidthMm: Float, sensorHeightMm: Float, focalsMm: FloatArray): Double =
        focalsMm.map { diagonalFov(sensorWidthMm, sensorHeightMm, it) }.minByOrNull { abs(it - USUAL_FOV_DEG) } ?: 0.0

    /**
     * The starts to try for [choice], best first. The regular camera has exactly one: the chosen [mode] as it always was.
     * Any other choice falls back, if it does not deliver, to the plain capture path and finally to the regular camera.
     */
    fun attempts(choice: CameraChoice, cameras: List<Lens>, mode: CameraMode): List<CameraAttempt> {
        val regular = pick(CameraChoice.REGULAR, cameras)?.let { CameraAttempt(it, mode) }
        val wanted = pick(choice, cameras)
        if (choice == CameraChoice.REGULAR || wanted == null) return listOfNotNull(regular)
        return listOfNotNull(
            CameraAttempt(wanted, mode),
            if (!wanted.needsOwnSession && mode.experimental) CameraAttempt(wanted, CameraMode.BASELINE) else null,
            regular?.copy(mode = CameraMode.BASELINE),
        ).distinct()
    }

    /**
     * The camera for [choice] among [cameras] (the ones Android lists, in its order), or null if this phone has none for it.
     * Wide angle, best way first: a listed back camera that sees more than the regular one (plain open by id), then zooming
     * out below 1x, then a hidden physical lens of the regular (logical) camera.
     */
    fun pick(choice: CameraChoice, cameras: List<Lens>): CameraPick? {
        val main = cameras.firstOrNull { !it.front }
        return when (choice) {
            CameraChoice.REGULAR -> (main ?: cameras.firstOrNull())?.let { CameraPick(it.id, fov = it.fov) }
            CameraChoice.FRONT -> cameras.firstOrNull { it.front }?.let { CameraPick(it.id, fov = it.fov) }
            CameraChoice.WIDE -> main?.let { m ->
                fun wider(l: Lens) = !l.front && m.fov > 0 && l.fov >= m.fov + WIDE_MARGIN_DEG
                cameras.filter { it !== m && wider(it) }.maxByOrNull { it.fov }?.let { CameraPick(it.id, fov = it.fov) }
                    ?: if (m.minZoom < ZOOM_COUNTS_BELOW) CameraPick(m.id, zoomRatio = m.minZoom)
                    else m.physical.filter { wider(it) }.maxByOrNull { it.fov }?.let { CameraPick(m.id, physicalId = it.id, fov = it.fov) }
            }
        }
    }

    /** The cameras of this phone. Needs no permission. A camera that cannot be described is left out. */
    fun cameras(context: Context): List<Lens> {
        val manager = context.getSystemService(Context.CAMERA_SERVICE) as CameraManager
        fun describe(id: String, withPhysical: Boolean): Lens? = try {
            val ch = manager.getCameraCharacteristics(id)
            val caps = ch.get(CameraCharacteristics.REQUEST_AVAILABLE_CAPABILITIES)
            // Depth-only and similar helper cameras cannot film.
            if (caps != null && !caps.contains(CameraCharacteristics.REQUEST_AVAILABLE_CAPABILITIES_BACKWARD_COMPATIBLE)) null
            else {
                val size = ch.get(CameraCharacteristics.SENSOR_INFO_PHYSICAL_SIZE)
                val focals = ch.get(CameraCharacteristics.LENS_INFO_AVAILABLE_FOCAL_LENGTHS) ?: FloatArray(0)
                val minZoom = if (Build.VERSION.SDK_INT >= 30) ch.get(CameraCharacteristics.CONTROL_ZOOM_RATIO_RANGE)?.lower ?: 1f else 1f
                val physical = if (withPhysical && Build.VERSION.SDK_INT >= 28) ch.physicalCameraIds.mapNotNull { describe(it, false) } else emptyList()
                Lens(
                    id,
                    ch.get(CameraCharacteristics.LENS_FACING) == CameraCharacteristics.LENS_FACING_FRONT,
                    if (size == null) 0.0 else usualFov(size.width, size.height, focals),
                    minZoom, physical,
                )
            }
        } catch (e: Exception) {
            Log.w(TAG, "camera $id: ${e.message}")
            null
        }
        return try {
            manager.cameraIdList.mapNotNull { describe(it, true) }
        } catch (e: Exception) {
            Log.w(TAG, "no camera list: ${e.message}")
            emptyList()
        }
    }
}
