package com.example.remotestream

/**
 * Reads what the app needs from the raw USB descriptors of a UVC webcam. Pure, so it can be tested without a camera.
 * The webcam library (saki4510t based) has no call for the "auto exposure priority" control, but the control is one plain
 * USB control request away once the camera terminal and the video control interface are known.
 */
object UvcDescriptors {

    /** The video control interface number and the id of the camera (input) terminal, which the exposure controls address. */
    data class CameraTerminal(val terminalId: Int, val controlInterface: Int)

    private const val DT_INTERFACE = 4
    private const val DT_CS_INTERFACE = 0x24
    private const val CLASS_VIDEO = 14
    private const val SUBCLASS_VIDEO_CONTROL = 1
    private const val VC_INPUT_TERMINAL = 2
    private const val ITT_CAMERA = 0x0201

    fun findCameraTerminal(raw: ByteArray): CameraTerminal? {
        var i = 0
        var controlInterface = -1
        while (i + 2 <= raw.size) {
            val len = raw[i].toInt() and 0xFF
            if (len < 2 || i + len > raw.size) break
            val type = raw[i + 1].toInt() and 0xFF
            if (type == DT_INTERFACE && len >= 9) {
                val cls = raw[i + 5].toInt() and 0xFF
                val sub = raw[i + 6].toInt() and 0xFF
                controlInterface = if (cls == CLASS_VIDEO && sub == SUBCLASS_VIDEO_CONTROL) raw[i + 2].toInt() and 0xFF else -1
            } else if (type == DT_CS_INTERFACE && controlInterface >= 0 && len >= 8 && (raw[i + 2].toInt() and 0xFF) == VC_INPUT_TERMINAL) {
                val terminalType = (raw[i + 4].toInt() and 0xFF) or ((raw[i + 5].toInt() and 0xFF) shl 8)
                if (terminalType == ITT_CAMERA) return CameraTerminal(raw[i + 3].toInt() and 0xFF, controlInterface)
            }
            i += len
        }
        return null
    }

    // UVC class request values for SET_CUR / GET_CUR on an interface, and the control selector of the exposure priority.
    const val REQUEST_TYPE_SET = 0x21
    const val REQUEST_TYPE_GET = 0xA1
    const val SET_CUR = 0x01
    const val GET_CUR = 0x81
    const val CT_AE_PRIORITY_CONTROL = 0x03

    /** wValue and wIndex of the control request for a control of the camera terminal. */
    fun value(selector: Int) = selector shl 8
    fun index(t: CameraTerminal) = (t.terminalId shl 8) or t.controlInterface
}
