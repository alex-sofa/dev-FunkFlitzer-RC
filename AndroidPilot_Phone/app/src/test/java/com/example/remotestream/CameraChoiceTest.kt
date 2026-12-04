package com.example.remotestream

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class CameraChoiceTest {
    private fun fov(w: Double, h: Double, f: Double) = CameraSelector.diagonalFov(w.toFloat(), h.toFloat(), f.toFloat())

    /** A phone that lists only two cameras, with four lenses bundled behind the back one (values of a Huawei nova 5T). */
    private val nova = listOf(
        Lens("0", false, fov(7.28, 5.46, 4.75), physical = listOf(
            Lens("2", false, fov(7.28, 5.46, 4.75)), Lens("3", false, fov(4.61, 3.46, 2.23)),
            Lens("4", false, fov(2.8, 2.1, 2.2)), Lens("5", false, fov(2.8, 2.1, 2.2)),
        )),
        Lens("1", true, fov(6.528, 4.896, 3.85)),
    )

    @Test fun regularIsTheFirstBackCamera() = assertEquals("0", CameraSelector.pick(CameraChoice.REGULAR, nova)!!.id)

    @Test fun frontIsTheFrontCamera() = assertEquals("1", CameraSelector.pick(CameraChoice.FRONT, nova)!!.id)

    @Test fun hiddenWideLensIsReachedThroughTheLogicalCamera() {
        val p = CameraSelector.pick(CameraChoice.WIDE, nova)!!
        assertEquals("0", p.id); assertEquals("3", p.physicalId); assertNull(p.zoomRatio)   // not the narrower macro / depth lenses
    }

    @Test fun listedWideCameraIsPreferred() {
        val p = CameraSelector.pick(CameraChoice.WIDE, listOf(Lens("0", false, 80.0, minZoom = 0.5f), Lens("1", true, 80.0), Lens("2", false, 120.0)))!!
        assertEquals("2", p.id); assertEquals(false, p.needsOwnSession)
    }

    @Test fun zoomingOutWhenThereIsNoWideId() {
        val p = CameraSelector.pick(CameraChoice.WIDE, listOf(Lens("0", false, 80.0, minZoom = 0.5f), Lens("1", true, 80.0)))!!
        assertEquals("0", p.id); assertEquals(0.5f, p.zoomRatio!!, 0.001f)
    }

    @Test fun phoneWithoutAWideLens() {
        assertNull(CameraSelector.pick(CameraChoice.WIDE, listOf(Lens("0", false, 80.0), Lens("1", true, 100.0), Lens("2", false, 75.0))))
    }

    /** One back and one front camera, like a Pixel 4a. */
    private val plain = listOf(Lens("0", false, 77.0), Lens("1", true, 84.0))

    @Test fun singleLensPhoneFallsBackToRegular() {
        assertNull(CameraSelector.pick(CameraChoice.WIDE, plain))
        assertEquals(listOf("0"), CameraSelector.attempts(CameraChoice.WIDE, plain, CameraMode.BASELINE).map { it.pick.id })
    }

    @Test fun regularCameraHasNoFallbacks() =
        assertEquals(listOf(CameraMode.HIGH_SPEED_120), CameraSelector.attempts(CameraChoice.REGULAR, nova, CameraMode.HIGH_SPEED_120).map { it.mode })

    @Test fun otherChoicesFallBackToThePlainPathAndThenToRegular() {
        val a = CameraSelector.attempts(CameraChoice.FRONT, plain, CameraMode.HIGH_SPEED_120)
        assertEquals(listOf("1" to CameraMode.HIGH_SPEED_120, "1" to CameraMode.BASELINE, "0" to CameraMode.BASELINE), a.map { it.pick.id to it.mode })
    }

    @Test fun severalFocalLengthsCountAsTheOrdinaryLens() =
        assertEquals(87.5, CameraSelector.usualFov(7.28f, 5.46f, floatArrayOf(2.23f, 4.75f, 12f)), 0.5)
}
