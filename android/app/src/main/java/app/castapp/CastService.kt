package app.castapp

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.hardware.display.DisplayManager
import android.hardware.display.VirtualDisplay
import android.media.MediaCodec
import android.media.MediaCodecInfo
import android.media.MediaFormat
import android.media.projection.MediaProjection
import android.media.projection.MediaProjectionManager
import android.os.Build
import android.os.Bundle
import android.os.IBinder
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.ByteString
import okio.ByteString.Companion.toByteString
import org.json.JSONObject
import java.util.concurrent.TimeUnit
import kotlin.concurrent.thread

/**
 * MediaProjection -> VirtualDisplay -> MediaCodec (H.264, surface) -> WebSocket vers le hub.
 * Protocole : voir hub/src/protocol.js
 */
class CastService : Service() {
    private var projection: MediaProjection? = null
    private var display: VirtualDisplay? = null
    private var encoder: MediaCodec? = null
    private var socket: WebSocket? = null
    @Volatile private var running = false
    private val client = OkHttpClient.Builder().pingInterval(10, TimeUnit.SECONDS).readTimeout(0, TimeUnit.SECONDS).build()

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent == null) { stopSelf(); return START_NOT_STICKY }
        startInForeground()
        val resultCode = intent.getIntExtra("resultCode", 0)
        @Suppress("DEPRECATION") val data = intent.getParcelableExtra<Intent>("data")
        val host = intent.getStringExtra("host") ?: ""
        val pin = intent.getStringExtra("pin") ?: ""
        if (data == null || host.isEmpty()) { stopSelf(); return START_NOT_STICKY }

        val mpm = getSystemService(Context.MEDIA_PROJECTION_SERVICE) as MediaProjectionManager
        projection = mpm.getMediaProjection(resultCode, data).also {
            // obligatoire depuis Android 14 avant createVirtualDisplay
            it.registerCallback(object : MediaProjection.Callback() { override fun onStop() { stopSelf() } }, null)
        }
        connect(host, pin)
        return START_NOT_STICKY
    }

    private fun startInForeground() {
        val nm = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        if (Build.VERSION.SDK_INT >= 26) nm.createNotificationChannel(NotificationChannel("cast", "Cast", NotificationManager.IMPORTANCE_LOW))
        val n = (if (Build.VERSION.SDK_INT >= 26) Notification.Builder(this, "cast") else Notification.Builder(this))
            .setContentTitle("CastApp").setContentText("Ecran partage vers l'ordinateur")
            .setSmallIcon(android.R.drawable.ic_menu_share).build()
        if (Build.VERSION.SDK_INT >= 29) startForeground(1, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION)
        else startForeground(1, n)
    }

    private fun connect(host: String, pin: String) {
        val dm = resources.displayMetrics
        // max 1280 sur le grand cote, multiples de 16 (contrainte encodeur)
        val scale = minOf(1f, 1280f / maxOf(dm.widthPixels, dm.heightPixels))
        val w = ((dm.widthPixels * scale).toInt() / 16) * 16
        val h = ((dm.heightPixels * scale).toInt() / 16) * 16
        val req = Request.Builder().url("ws://$host/ingest").build()
        socket = client.newWebSocket(req, object : WebSocketListener() {
            override fun onOpen(ws: WebSocket, response: Response) {
                ws.send(JSONObject().put("type", "hello").put("name", Build.MODEL).put("platform", "android")
                    .put("width", w).put("height", h).put("pin", pin).toString())
            }
            override fun onMessage(ws: WebSocket, text: String) {
                val t = JSONObject(text).optString("type")
                when (t) {
                    "accepted" -> startEncoder(ws, w, h, dm.densityDpi)
                    "keyframe" -> requestKeyframe()
                    "rejected" -> stopSelf()
                }
            }
            override fun onClosed(ws: WebSocket, code: Int, reason: String) { stopSelf() }
            override fun onFailure(ws: WebSocket, t: Throwable, response: Response?) { stopSelf() }
        })
    }

    private fun startEncoder(ws: WebSocket, w: Int, h: Int, dpi: Int) {
        val fmt = MediaFormat.createVideoFormat(MediaFormat.MIMETYPE_VIDEO_AVC, w, h).apply {
            setInteger(MediaFormat.KEY_COLOR_FORMAT, MediaCodecInfo.CodecCapabilities.COLOR_FormatSurface)
            setInteger(MediaFormat.KEY_BIT_RATE, 4_000_000)
            setInteger(MediaFormat.KEY_FRAME_RATE, 30)
            setInteger(MediaFormat.KEY_I_FRAME_INTERVAL, 2)
            // ecran statique : re-emettre la derniere image toutes les 500 ms (sinon la tuile gele)
            setLong(MediaFormat.KEY_REPEAT_PREVIOUS_FRAME_AFTER, 500_000L)
            // pas de B-frames : le decodeur WebCodecs du hub attend un ordre d'affichage = ordre de decodage
            setInteger(MediaFormat.KEY_PROFILE, MediaCodecInfo.CodecProfileLevel.AVCProfileBaseline)
        }
        val enc = MediaCodec.createEncoderByType(MediaFormat.MIMETYPE_VIDEO_AVC)
        enc.configure(fmt, null, null, MediaCodec.CONFIGURE_FLAG_ENCODE)
        val surface = enc.createInputSurface()
        enc.start()
        encoder = enc
        display = projection!!.createVirtualDisplay("castapp", w, h, dpi,
            DisplayManager.VIRTUAL_DISPLAY_FLAG_AUTO_MIRROR, surface, null, null)
        running = true
        thread(name = "castapp-encoder") {
            val info = MediaCodec.BufferInfo()
            while (running) {
                val i = try { enc.dequeueOutputBuffer(info, 100_000) } catch (e: Exception) { break }
                if (i < 0) continue
                val buf = enc.getOutputBuffer(i)
                if (buf != null && info.size > 0) {
                    val out = ByteArray(info.size + 1)
                    out[0] = when {
                        info.flags and MediaCodec.BUFFER_FLAG_CODEC_CONFIG != 0 -> 1
                        info.flags and MediaCodec.BUFFER_FLAG_KEY_FRAME != 0 -> 2
                        else -> 0
                    }.toByte()
                    buf.position(info.offset); buf.limit(info.offset + info.size)
                    buf.get(out, 1, info.size)
                    // file d'attente saturee (reseau lent) : on saute les images non-cle
                    if (ws.queueSize() < 2_000_000 || out[0].toInt() != 0) ws.send(out.toByteString())
                }
                enc.releaseOutputBuffer(i, false)
            }
        }
    }

    private fun requestKeyframe() {
        runCatching { encoder?.setParameters(Bundle().apply { putInt(MediaCodec.PARAMETER_KEY_REQUEST_SYNC_FRAME, 0) }) }
    }

    override fun onDestroy() {
        running = false
        runCatching { socket?.close(1000, "bye") }
        runCatching { display?.release() }
        runCatching { encoder?.stop(); encoder?.release() }
        runCatching { projection?.stop() }
        super.onDestroy()
    }
}
