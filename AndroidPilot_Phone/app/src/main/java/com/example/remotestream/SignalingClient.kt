package com.example.remotestream

import android.util.Log
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import org.json.JSONObject
import java.util.concurrent.TimeUnit

/**
 * Minimal WebSocket signaling client. Protocol (JSON text frames):
 *
 *   -> {"type":"join","role":"sender"}
 *   <- {"type":"joined"}                      accepted
 *   <- {"type":"error","reason":"..."}        e.g. role already taken, bad password, unknown lobby
 *   <- {"type":"peer-joined"}                 receiver is present -> create offer
 *   <- {"type":"peer-left"}
 *   -> {"type":"offer","sdp":"..."}           relayed to the receiver
 *   <- {"type":"answer","sdp":"..."}
 *   <-> {"type":"candidate","sdpMid":..,"sdpMLineIndex":..,"candidate":".."}
 */
class SignalingClient(private val listener: Listener) {

    interface Listener {
        fun onOpen()
        fun onMessage(msg: JSONObject)
        fun onClosed(reason: String)
    }

    private val client = OkHttpClient.Builder()
        .pingInterval(10, TimeUnit.SECONDS)
        .readTimeout(0, TimeUnit.MILLISECONDS)
        .build()

    private var socket: WebSocket? = null

    fun connect(url: String) {
        val request = Request.Builder().url(url).build()
        socket = client.newWebSocket(request, object : WebSocketListener() {
            override fun onOpen(webSocket: WebSocket, response: Response) {
                listener.onOpen()
            }

            override fun onMessage(webSocket: WebSocket, text: String) {
                try {
                    listener.onMessage(JSONObject(text))
                } catch (e: Exception) {
                    Log.w(TAG, "Bad signaling message: $text", e)
                }
            }

            override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
                listener.onClosed("closed ($code) $reason")
            }

            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                listener.onClosed("failure: ${t.message}")
            }
        })
    }

    fun send(obj: JSONObject) {
        socket?.send(obj.toString())
    }

    fun close() {
        socket?.close(1000, "bye")
        socket = null
    }

    companion object {
        private const val TAG = "Signaling"
    }
}
