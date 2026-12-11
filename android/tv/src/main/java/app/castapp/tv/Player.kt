package app.castapp.tv

import android.media.AudioAttributes
import android.media.AudioFormat
import android.media.AudioTrack
import android.media.MediaCodec
import android.media.MediaFormat
import android.util.Log
import android.view.Surface
import org.json.JSONObject
import kotlin.concurrent.thread

/** H.264 Annex-B -> MediaCodec -> Surface. Un nouveau decodeur a chaque SPS/PPS (rotation du telephone). */
class VideoPlayer(private val onSize: (Int, Int) -> Unit) {
    private var surface: Surface? = null
    private var codec: MediaCodec? = null
    private var config: ByteArray? = null
    private var width = 1280
    private var height = 720
    private var waitKey = true

    @Synchronized
    fun setSurface(s: Surface?) {
        release()
        surface = s
        if (s != null) start()
    }

    @Synchronized
    fun feed(flags: Int, data: ByteArray, w: Int, h: Int) {
        if (flags and 1 != 0) {
            config = data
            if (w > 0 && h > 0) { width = w; height = h }
            release()
            start()
            return
        }
        val c = codec ?: return
        val key = flags and 2 != 0
        if (waitKey && !key) return
        try {
            val i = c.dequeueInputBuffer(100_000)
            if (i < 0) { waitKey = true; return } // decodeur en retard : on reprend a la prochaine image cle
            val buf = c.getInputBuffer(i) ?: return
            buf.clear()
            buf.put(data)
            c.queueInputBuffer(i, 0, data.size, System.nanoTime() / 1000, 0)
            waitKey = false
        } catch (e: Exception) {
            Log.w("CastAppTV", "decodeur video", e)
            release()
            start()
        }
    }

    /** Fin de session. */
    @Synchronized
    fun reset() { release(); config = null }

    private fun start() {
        val s = surface ?: return
        val csd = config ?: return
        try {
            val format = MediaFormat.createVideoFormat(MediaFormat.MIMETYPE_VIDEO_AVC, width, height)
            format.setByteBuffer("csd-0", java.nio.ByteBuffer.wrap(csd))
            val c = MediaCodec.createDecoderByType(MediaFormat.MIMETYPE_VIDEO_AVC)
            c.configure(format, s, null, 0)
            c.start()
            codec = c
            waitKey = true
            render(c)
        } catch (e: Exception) {
            Log.e("CastAppTV", "decodeur video indisponible", e)
        }
    }

    private fun render(c: MediaCodec) = thread(name = "castapp-tv-render") {
        val info = MediaCodec.BufferInfo()
        try {
            while (codec === c) {
                val i = c.dequeueOutputBuffer(info, 20_000)
                if (i >= 0) c.releaseOutputBuffer(i, true)
                else if (i == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED) {
                    val f = c.outputFormat
                    val w = if (f.containsKey("crop-right")) f.getInteger("crop-right") - f.getInteger("crop-left") + 1 else f.getInteger(MediaFormat.KEY_WIDTH)
                    val h = if (f.containsKey("crop-bottom")) f.getInteger("crop-bottom") - f.getInteger("crop-top") + 1 else f.getInteger(MediaFormat.KEY_HEIGHT)
                    onSize(w, h)
                }
            }
        } catch (e: IllegalStateException) {
            // decodeur arrete pendant la lecture
        }
    }

    private fun release() {
        val c = codec ?: return
        codec = null
        runCatching { c.stop() }
        runCatching { c.release() }
    }
}

/** Son PCM 16 bits envoye par le telephone (les autres formats sont ignores). */
class AudioPlayer {
    private var track: AudioTrack? = null
    private var bigEndian = false

    @Synchronized
    fun configure(j: JSONObject) {
        reset()
        val codec = j.optString("codec")
        if (codec != "pcm-s16le" && codec != "pcm-s16be") return
        val rate = j.optInt("sampleRate")
        val channels = j.optInt("channels")
        if (rate !in 8000..96000 || channels !in 1..2) return
        bigEndian = codec == "pcm-s16be"
        val mask = if (channels == 1) AudioFormat.CHANNEL_OUT_MONO else AudioFormat.CHANNEL_OUT_STEREO
        val min = AudioTrack.getMinBufferSize(rate, mask, AudioFormat.ENCODING_PCM_16BIT)
        track = runCatching {
            AudioTrack.Builder()
                .setAudioAttributes(AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_MEDIA).setContentType(AudioAttributes.CONTENT_TYPE_MOVIE).build())
                .setAudioFormat(AudioFormat.Builder().setEncoding(AudioFormat.ENCODING_PCM_16BIT).setSampleRate(rate).setChannelMask(mask).build())
                .setBufferSizeInBytes(maxOf(min * 2, rate * channels * 2 / 5)) // ~200 ms
                .setTransferMode(AudioTrack.MODE_STREAM)
                .build().also { it.play() }
        }.getOrNull()
    }

    @Synchronized
    fun play(data: ByteArray) {
        val t = track ?: return
        val even = data.size and 1.inv()
        if (bigEndian) for (i in 0 until even step 2) { val x = data[i]; data[i] = data[i + 1]; data[i + 1] = x }
        // non bloquant : en cas de retard on perd un peu de son plutot que de freiner l'image
        t.write(data, 0, even, AudioTrack.WRITE_NON_BLOCKING)
    }

    @Synchronized
    fun reset() {
        track?.let { runCatching { it.stop() }; it.release() }
        track = null
    }
}
