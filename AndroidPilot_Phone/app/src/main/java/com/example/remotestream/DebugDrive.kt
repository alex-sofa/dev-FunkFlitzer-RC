package com.example.remotestream

/**
 * Debug-mode drive buttons on the phone and how their commands share the USB link with the browser's commands.
 * Pure functions, no Android classes, so they are unit-tested (DebugDriveTest.kt).
 */
object DebugDrive {
    /** Throttle limit of the buttons, percent. Same value as DEBUG_MAX_THROTTLE in the bridge firmware (carpage.h). */
    const val MAX_THROTTLE = 25

    /** The throttle choices offered next to the buttons. */
    val THROTTLE_CHOICES = listOf(10, 15, 20, 25)

    /**
     * Command for the current button state.
     * [steerDir] / [throttleDir]: -1, 0 or +1 (held left / right, reverse / forward). The throttle is clamped to [MAX_THROTTLE].
     */
    fun command(steerDir: Int, throttleDir: Int, armed: Boolean, lights: Boolean, throttlePct: Int, steerPct: Int = 100): ControlFrame.Command {
        val t = throttlePct.coerceIn(0, MAX_THROTTLE) * throttleDir.coerceIn(-1, 1)
        val s = steerPct.coerceIn(0, 100) * steerDir.coerceIn(-1, 1)
        var flags = 0
        if (armed) flags = flags or ControlFrame.FLAG_ARM
        if (lights) flags = flags or ControlFrame.FLAG_LIGHTS
        return ControlFrame.Command(s, t, flags)
    }

    /**
     * Which command goes out on the next 50 Hz tick: the debug buttons while they are fresh, else the browser's command while
     * that is fresh, else neutral and disarmed. A timestamp of 0 or less means "never".
     */
    fun pick(
        now: Long,
        local: ControlFrame.Command, localAt: Long,
        remote: ControlFrame.Command, remoteAt: Long,
        staleMs: Long,
    ): ControlFrame.Command = when {
        localAt > 0 && now - localAt <= staleMs -> local
        remoteAt > 0 && now - remoteAt <= staleMs -> remote
        else -> ControlFrame.Command(0, 0, 0)
    }
}
