package app.castapp

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.content.res.Configuration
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
import android.util.DisplayMetrics
import android.view.Display
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.ByteString.Companion.toByteString
import org.json.JSONObject
import java.util.concurrent.TimeUnit
import kotlin.concurrent.thread

/**
 * MediaProjection -> VirtualDisplay -> MediaCodec (H.264 surface) -> WSS epingle vers le PC.
 * Protocole : voir hub/src/protocol.js
 */
class CastService : Service() {
    private var projection: MediaProjection? = null
    private var display: VirtualDisplay? = null
    private var encoder: MediaCodec? = null
    private var socket: WebSocket? = null
    private var worker: Thread? = null
    @Volatile private var running = false
    @Volatile private var accepted = false
    private var curW = 0
    private var curH = 0
    private var dpi = 0
    // profil video fixe par le PC selon la liaison (USB / Wi-Fi / Bluetooth)
    private var maxSize = 1280
    private var bitrate = 4_000_000
    private var fps = 30
    private var audio: AudioShare? = null

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent == null) { stopSelf(); return START_NOT_STICKY }
        startInForeground(intent.getStringExtra("link")) // AVANT getMediaProjection (Android 14)
        val resultCode = intent.getIntExtra("resultCode", 0)
        @Suppress("DEPRECATION") val data = intent.getParcelableExtra<Intent>("data")
        val hosts = (intent.getStringExtra("hosts") ?: "").split(",").map { it.trim() }.filter { it.isNotEmpty() }
        val port = intent.getIntExtra("port", 8765)
        val fp = intent.getStringExtra("fp") ?: ""
        val pin = intent.getStringExtra("pin") ?: ""
        if (data == null || hosts.isEmpty() || fp.length != 64) { stopSelf(); return START_NOT_STICKY }

        val mpm = getSystemService(Context.MEDIA_PROJECTION_SERVICE) as MediaProjectionManager
        projection = mpm.getMediaProjection(resultCode, data).also {
            it.registerCallback(object : MediaProjection.Callback() { override fun onStop() { stopSelf() } }, null)
        }
        thread(name = "castapp-connect") { connectAny(hosts, port, fp, pin) }
        return START_NOT_STICKY
    }

    private fun startInForeground(link: String?) {
        val nm = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        if (Build.VERSION.SDK_INT >= 26) nm.createNotificationChannel(NotificationChannel("cast", "Cast", NotificationManager.IMPORTANCE_LOW))
        val n = (if (Build.VERSION.SDK_INT >= 26) Notification.Builder(this, "cast") else Notification.Builder(this))
            .setContentTitle("CastApp").setContentText(if (link != null) "Écran partagé vers l'ordinateur ($link)" else "Écran partagé vers l'ordinateur")
            .setSmallIcon(android.R.drawable.ic_menu_share).build()
        if (Build.VERSION.SDK_INT >= 29) startForeground(1, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION)
        else startForeground(1, n)
    }

    private fun realMetrics(): DisplayMetrics {
        val dm = DisplayMetrics()
        val d = (getSystemService(Context.DISPLAY_SERVICE) as DisplayManager).getDisplay(Display.DEFAULT_DISPLAY)
        @Suppress("DEPRECATION") d.getRealMetrics(dm)
        return dm
    }

    /** maxSize sur le grand cote, multiples de 16 (contrainte encodeur) */
    private fun encodeSize(dm: DisplayMetrics): Pair<Int, Int> {
        val scale = minOf(1f, maxSize.toFloat() / maxOf(dm.widthPixels, dm.heightPixels))
        return Pair(((dm.widthPixels * scale).toInt() / 16) * 16, ((dm.heightPixels * scale).toInt() / 16) * 16)
    }

    /** Essaie chaque adresse candidate du QR (Wi-Fi, Ethernet, ...) jusqu'a trouver le PC. */
    private fun connectAny(hosts: List<String>, port: Int, fp: String, pin: String) {
        val tm = PinnedTrustManager(fp)
        val client = OkHttpClient.Builder()
            .sslSocketFactory(PinnedTrustManager.sslContext(tm).socketFactory, tm)
            .hostnameVerifier { _, _ -> true } // connexion par IP ; l'identite est garantie par l'empreinte epinglee
            .connectTimeout(4, TimeUnit.SECONDS).pingInterval(10, TimeUnit.SECONDS).readTimeout(0, TimeUnit.SECONDS).build()
        for (h in hosts) {
            if (accepted) return
            val latch = java.util.concurrent.CountDownLatch(1)
            var ok = false
            val dm = realMetrics()
            val (w, hh) = encodeSize(dm)
            val ws = client.newWebSocket(Request.Builder().url("wss://$h:$port/ingest").build(), object : WebSocketListener() {
                override fun onOpen(ws: WebSocket, response: Response) {
                    ws.send(JSONObject().put("type", "hello").put("name", Build.MODEL).put("platform", "android")
                        .put("width", w).put("height", hh).put("pin", pin).toString())
                }
                override fun onMessage(ws: WebSocket, text: String) {
                    val msg = JSONObject(text)
                    when (msg.optString("type")) {
                        "accepted" -> {
                            msg.optJSONObject("profile")?.let { p ->
                                maxSize = p.optInt("maxSize", maxSize).coerceIn(320, 2560)
                                bitrate = p.optInt("bitrate", bitrate).coerceIn(200_000, 20_000_000)
                                fps = p.optInt("fps", fps).coerceIn(5, 60)
                            }
                            ok = true; accepted = true; socket = ws; latch.countDown(); startCapture(ws, realMetrics())
                            projection?.let { audio = AudioShare.start(this@CastService, it, ws, msg.optString("transport") == "bluetooth") }
                        }
                        "keyframe" -> requestKeyframe()
                        "rejected" -> { latch.countDown(); stopSelf() }
                    }
                }
                override fun onClosed(ws: WebSocket, code: Int, reason: String) { if (accepted) stopSelf() else latch.countDown() }
                override fun onFailure(ws: WebSocket, t: Throwable, response: Response?) { if (accepted) stopSelf() else latch.countDown() }
            })
            // l'utilisateur dispose de 30 s pour accepter sur le PC
            latch.await(35, TimeUnit.SECONDS)
            if (ok) return
            ws.cancel()
        }
        stopSelf()
    }

    private fun makeEncoder(w: Int, h: Int): MediaCodec {
        val fmt = MediaFormat.createVideoFormat(MediaFormat.MIMETYPE_VIDEO_AVC, w, h).apply {
            setInteger(MediaFormat.KEY_COLOR_FORMAT, MediaCodecInfo.CodecCapabilities.COLOR_FormatSurface)
            setInteger(MediaFormat.KEY_BIT_RATE, bitrate)
            setInteger(MediaFormat.KEY_FRAME_RATE, fps)
            if (Build.VERSION.SDK_INT >= 23) setInteger(MediaFormat.KEY_OPERATING_RATE, fps)
            if (Build.VERSION.SDK_INT >= 29) setFloat(MediaFormat.KEY_MAX_FPS_TO_ENCODER, fps.toFloat()) // plafonne les i/s (Bluetooth)
            setInteger(MediaFormat.KEY_I_FRAME_INTERVAL, 2)
            setLong(MediaFormat.KEY_REPEAT_PREVIOUS_FRAME_AFTER, 500_000L) // ecran statique : evite le gel
            setInteger(MediaFormat.KEY_PROFILE, MediaCodecInfo.CodecProfileLevel.AVCProfileBaseline) // pas de B-frames
        }
        return MediaCodec.createEncoderByType(MediaFormat.MIMETYPE_VIDEO_AVC).also {
            it.configure(fmt, null, null, MediaCodec.CONFIGURE_FLAG_ENCODE)
        }
    }

    private fun startCapture(ws: WebSocket, dm: DisplayMetrics) {
        val (w, h) = encodeSize(dm)
        dpi = dm.densityDpi; curW = w; curH = h
        val enc = makeEncoder(w, h)
        val surface = enc.createInputSurface()
        enc.start()
        encoder = enc
        display = projection!!.createVirtualDisplay("castapp", w, h, dpi, DisplayManager.VIRTUAL_DISPLAY_FLAG_AUTO_MIRROR, surface, null, null)
        running = true
        ws.send(JSONObject().put("type", "resize").put("width", w).put("height", h).toString())
        worker = pump(enc, ws)
    }

    private fun pump(enc: MediaCodec, ws: WebSocket): Thread = thread(name = "castapp-encoder") {
        val info = MediaCodec.BufferInfo()
        while (running && encoder === enc) {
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
                if (ws.queueSize() < 2_000_000 || out[0].toInt() != 0) ws.send(out.toByteString())
            }
            try { enc.releaseOutputBuffer(i, false) } catch (e: Exception) { break }
        }
    }

    /** Rotation : nouvel encodeur a la nouvelle taille, meme VirtualDisplay (un seul par MediaProjection sur Android 14). */
    override fun onConfigurationChanged(newConfig: Configuration) {
        super.onConfigurationChanged(newConfig)
        val ws = socket ?: return
        if (!running) return
        val (w, h) = encodeSize(realMetrics())
        if (w == curW && h == curH) return
        val old = encoder
        val enc = makeEncoder(w, h)
        val surface = enc.createInputSurface()
        enc.start()
        encoder = enc
        display?.resize(w, h, dpi)
        display?.surface = surface
        curW = w; curH = h
        ws.send(JSONObject().put("type", "resize").put("width", w).put("height", h).toString())
        worker = pump(enc, ws)
        runCatching { old?.stop(); old?.release() }
    }

    private fun requestKeyframe() {
        runCatching { encoder?.setParameters(Bundle().apply { putInt(MediaCodec.PARAMETER_KEY_REQUEST_SYNC_FRAME, 0) }) }
    }

    override fun onDestroy() {
        running = false
        audio?.stop(); audio = null
        runCatching { socket?.close(1000, "bye") }
        runCatching { display?.release() }
        runCatching { encoder?.stop(); encoder?.release() }
        runCatching { projection?.stop() }
        super.onDestroy()
    }
}
