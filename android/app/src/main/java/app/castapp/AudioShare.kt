package app.castapp

import android.Manifest
import android.content.Context
import android.content.pm.PackageManager
import android.media.AudioAttributes
import android.media.AudioFormat
import android.media.AudioPlaybackCaptureConfiguration
import android.media.AudioRecord
import android.media.projection.MediaProjection
import android.os.Build
import android.util.Log
import androidx.annotation.RequiresApi
import okhttp3.WebSocket
import okio.ByteString.Companion.toByteString
import org.json.JSONObject
import kotlin.concurrent.thread

/**
 * Son du telephone (apps, jeux, videos) -> PCM 16 bits -> PC (message "audio-config" puis blocs flags=4).
 * Android 10+ et permission "micro" (exigee par Android pour la capture du son interne ; le micro n'est pas ecoute).
 * Certaines apps interdisent la capture de leur son : on recoit alors du silence.
 */
class AudioShare private constructor(private val record: AudioRecord, private val worker: Thread, private val state: State) {
    private class State { @Volatile var running = true }

    fun stop() {
        state.running = false
        runCatching { record.stop() }
        runCatching { worker.join(500) }
        runCatching { record.release() }
    }

    companion object {
        fun start(context: Context, projection: MediaProjection, ws: WebSocket, lowBandwidth: Boolean): AudioShare? {
            if (Build.VERSION.SDK_INT < 29) return null
            if (context.checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) return null
            return try { startQ(projection, ws, lowBandwidth) } catch (e: Exception) { Log.w("CastApp", "son indisponible", e); null }
        }

        @RequiresApi(29)
        @android.annotation.SuppressLint("MissingPermission")
        private fun startQ(projection: MediaProjection, ws: WebSocket, lowBandwidth: Boolean): AudioShare {
            // Bluetooth : ~1 Mbit/s utiles -> mono 22 kHz (~350 kbit/s) ; sinon stereo 48 kHz
            val rate = if (lowBandwidth) 22050 else 48000
            val channels = if (lowBandwidth) 1 else 2
            val mask = if (channels == 1) AudioFormat.CHANNEL_IN_MONO else AudioFormat.CHANNEL_IN_STEREO
            val config = AudioPlaybackCaptureConfiguration.Builder(projection)
                .addMatchingUsage(AudioAttributes.USAGE_MEDIA)
                .addMatchingUsage(AudioAttributes.USAGE_GAME)
                .addMatchingUsage(AudioAttributes.USAGE_UNKNOWN)
                .build()
            val format = AudioFormat.Builder().setEncoding(AudioFormat.ENCODING_PCM_16BIT).setSampleRate(rate).setChannelMask(mask).build()
            val block = rate / 50 * channels * 2 // 20 ms
            val minBuf = AudioRecord.getMinBufferSize(rate, mask, AudioFormat.ENCODING_PCM_16BIT)
            val record = AudioRecord.Builder().setAudioFormat(format).setBufferSizeInBytes(maxOf(minBuf, block * 8))
                .setAudioPlaybackCaptureConfig(config).build()
            record.startRecording()
            ws.send(JSONObject().put("type", "audio-config").put("codec", "pcm-s16le").put("sampleRate", rate).put("channels", channels).toString())
            val state = State()
            val worker = thread(name = "castapp-audio") {
                val out = ByteArray(block + 1)
                out[0] = 4
                while (state.running) {
                    val n = record.read(out, 1, block)
                    if (n <= 0) { if (n < 0) break; continue }
                    var silent = true
                    for (i in 1..n) if (out[i].toInt() != 0) { silent = false; break }
                    // on n'envoie pas le silence ; reseau lent : on saute le son plutot que d'accumuler du retard
                    if (!silent && ws.queueSize() < 500_000) ws.send(out.toByteString(0, n + 1))
                }
            }
            return AudioShare(record, worker, state)
        }
    }
}
