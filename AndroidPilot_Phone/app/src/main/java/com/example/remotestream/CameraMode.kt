package com.example.remotestream

/**
 * Camera acquisition methods selectable in the app (applies on the next Start).
 * [BASELINE] is the frozen working path (see AndroidPilot_Phone/BASELINE.md) and must stay the default.
 *
 * @param highSpeedFps target rate of the camera's constrained high-speed mode (0 = normal capture session).
 * @param sendFps      frame rate handed to the encoder. In high-speed modes the camera runs faster than we send:
 *                     frames are dropped before encoding, so each sent frame is at most one camera interval old.
 */
enum class CameraMode(val label: String, val highSpeedFps: Int, val sendFps: Int) {
    BASELINE("Baseline: libwebrtc Camera2, 30 fps", 0, 30),
    LOW_LATENCY("Experimental: low-latency Camera2, 30 fps", 0, 30),
    HIGH_SPEED_120("Experimental: high-speed 120 fps, sends 60", 120, 60),
    HIGH_SPEED_240("Experimental: high-speed 240 fps, sends 60", 240, 60);

    val experimental get() = this != BASELINE
}
