package org.webrtc;

/**
 * Lives in package org.webrtc only to reach the package-private TextureBufferImpl / CameraSession helpers.
 * Does exactly what libwebrtc's Camera2Session does to each frame before delivering it: rotate the texture
 * transform matrix by -sensorOrientation (and mirror for the front camera). The caller then sets the frame
 * rotation separately. Returns a new buffer (the source buffer is retained internally); caller releases
 * the VideoFrame it wraps it in.
 */
public final class CameraFrameCompat {
    private CameraFrameCompat() {}

    public static VideoFrame.Buffer applySensorTransform(
            VideoFrame.Buffer buffer, boolean frontFacing, int sensorOrientation) {
        if (!(buffer instanceof TextureBufferImpl)) {
            buffer.retain();
            return buffer;
        }
        return CameraSession.createTextureBufferWithModifiedTransformMatrix(
                (TextureBufferImpl) buffer, frontFacing, -sensorOrientation);
    }
}
