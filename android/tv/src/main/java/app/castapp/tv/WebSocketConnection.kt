package app.castapp.tv

import android.util.Base64
import java.io.ByteArrayOutputStream
import java.io.DataInputStream
import java.io.IOException
import java.net.Socket
import java.security.MessageDigest

/** WebSocket cote serveur (RFC 6455), le strict necessaire pour /ingest. */
class WebSocketConnection(private val socket: Socket) {
    class Message(val binary: Boolean, val data: ByteArray)

    private val input = DataInputStream(socket.getInputStream().buffered(64 * 1024))
    private val output = socket.getOutputStream()

    private fun readLine(): String {
        val sb = StringBuilder()
        while (true) {
            val c = input.read()
            if (c < 0) throw IOException("fin de flux")
            if (c == '\n'.code) return sb.toString().trimEnd('\r')
            sb.append(c.toChar())
            if (sb.length > 4096) throw IOException("en-tete trop long")
        }
    }

    fun handshake() {
        val request = readLine().split(" ")
        var key: String? = null
        for (n in 0..64) {
            val line = readLine()
            if (line.isEmpty()) break
            if (line.substringBefore(':').equals("Sec-WebSocket-Key", ignoreCase = true)) key = line.substringAfter(':').trim()
        }
        if (request.size < 2 || request[1] != "/ingest" || key == null) throw IOException("requete refusee")
        val accept = Base64.encodeToString(
            MessageDigest.getInstance("SHA-1").digest((key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").toByteArray()), Base64.NO_WRAP)
        output.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: $accept\r\n\r\n".toByteArray())
        output.flush()
    }

    /** Message suivant, ou null si l'emetteur ferme. Repond aux pings. */
    fun read(): Message? {
        var parts: ByteArrayOutputStream? = null
        var binary = false
        while (true) {
            val b0 = input.readUnsignedByte()
            val b1 = input.readUnsignedByte()
            val fin = b0 and 0x80 != 0
            val op = b0 and 0x0f
            var len = (b1 and 0x7f).toLong()
            if (len == 126L) len = input.readUnsignedShort().toLong() else if (len == 127L) len = input.readLong()
            if (b1 and 0x80 == 0) throw IOException("trame non masquee")
            if (len < 0 || len + (parts?.size() ?: 0) > MAX_MESSAGE) throw IOException("message trop grand")
            val mask = ByteArray(4).also { input.readFully(it) }
            val data = ByteArray(len.toInt()).also { input.readFully(it) }
            for (i in data.indices) data[i] = (data[i].toInt() xor mask[i and 3].toInt()).toByte()
            when (op) {
                8 -> return null
                9 -> send(10, data)
                10 -> {}
                0, 1, 2 -> {
                    if (op != 0) binary = op == 2
                    if (fin && parts == null) return Message(binary, data)
                    val p = parts ?: ByteArrayOutputStream().also { parts = it }
                    p.write(data)
                    if (fin) return Message(binary, p.toByteArray())
                }
                else -> throw IOException("opcode inconnu")
            }
        }
    }

    fun sendText(text: String) = send(1, text.toByteArray())

    @Synchronized
    private fun send(op: Int, data: ByteArray) {
        require(data.size < 65536)
        val head = if (data.size < 126) byteArrayOf((0x80 or op).toByte(), data.size.toByte())
        else byteArrayOf((0x80 or op).toByte(), 126, (data.size shr 8).toByte(), data.size.toByte())
        output.write(head + data)
        output.flush()
    }

    fun close() {
        runCatching { send(8, byteArrayOf(0x03, 0xe8.toByte())) }
        runCatching { socket.close() }
    }

    private companion object { const val MAX_MESSAGE = 8 * 1024 * 1024 }
}
