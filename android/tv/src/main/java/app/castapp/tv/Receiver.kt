package app.castapp.tv

import android.util.Log
import org.json.JSONObject
import java.io.IOException
import java.net.DatagramPacket
import java.net.DatagramSocket
import java.net.InetSocketAddress
import java.net.ServerSocket
import java.net.Socket
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import javax.net.ssl.SSLSocket
import kotlin.concurrent.thread

/**
 * La tele joue le role du PC : elle repond a la recherche reseau (UDP 8767) et recoit un ecran
 * sur wss://tele:8765/ingest (ou un port suivant si celui-ci est deja pris par la tele ; la reponse
 * a la recherche reseau indique le port reel). Protocole : voir hub/src/protocol.js
 *
 * Securite : pas de PIN. Chaque connexion doit etre acceptee a la telecommande ; une seule demande
 * a la fois, et 1 min de blocage d'une adresse apres un refus explicite (pas apres un delai depasse).
 */
class Receiver(private val identity: Identity, private val name: String, private val listener: Listener) {
    interface Listener {
        /** Bloquant (hors fil principal) : true = accepte, false = refuse, null = pas de reponse. */
        fun approve(device: String, address: String): Boolean?
        fun started(device: String)
        fun video(flags: Int, data: ByteArray, width: Int, height: Int)
        fun audio(config: JSONObject)
        fun audioData(data: ByteArray)
        fun stopped()
        fun failed(message: String)
    }

    @Volatile private var running = true
    @Volatile private var server: ServerSocket? = null
    @Volatile private var udp: DatagramSocket? = null
    @Volatile private var port = 0
    @Volatile private var current: WebSocketConnection? = null
    private val busy = AtomicBoolean(false)
    private val connections = AtomicInteger(0)
    private val denied = HashMap<String, Long>()

    fun start() {
        thread(name = "castapp-tv-server") { serve() }
    }

    /** Coupe l'ecran en cours sans arreter l'ecoute. */
    fun disconnect() { val c = current ?: return; thread { c.close() } }

    fun stop() {
        running = false
        thread {
            current?.close()
            runCatching { server?.close() }
            runCatching { udp?.close() }
        }
    }

    private fun serve() {
        try {
            val s = listen()
            server = s
            if (!running) { s.close(); return }
            port = s.localPort
            Log.i(TAG, "ecoute sur le port $port")
            thread(name = "castapp-tv-discovery") { answerDiscovery() }
            while (running) {
                val client = s.accept()
                if (connections.get() >= MAX_CONNECTIONS) { client.close(); continue }
                connections.incrementAndGet()
                thread(name = "castapp-tv-client") {
                    try { handle(client) } finally { connections.decrementAndGet() }
                }
            }
        } catch (e: Exception) {
            if (running) { Log.e(TAG, "serveur", e); listener.failed("Impossible de démarrer la réception : ${e.message}") }
        }
    }

    private fun listen(): ServerSocket {
        var error: IOException? = null
        for (p in PORTS) {
            val s = identity.context.serverSocketFactory.createServerSocket()
            try {
                s.reuseAddress = true
                s.bind(InetSocketAddress(p))
                return s
            } catch (e: IOException) {
                s.close()
                error = e
            }
        }
        throw error ?: IOException("aucun port libre")
    }

    private fun handle(client: Socket) {
        var owner = false
        var ws: WebSocketConnection? = null
        try {
            client.soTimeout = 15_000
            (client as SSLSocket).startHandshake()
            val c = WebSocketConnection(client).also { ws = it }
            c.handshake()
            val first = c.read() ?: return
            if (first.binary) return
            val hello = JSONObject(String(first.data))
            if (hello.optString("type") != "hello") return
            val device = hello.optString("name", "Appareil").take(40)
            val address = client.inetAddress.hostAddress ?: "?"
            if (System.currentTimeMillis() < (synchronized(denied) { denied[address] } ?: 0L)) return reject(c, "Refusé récemment, patiente 1 min")
            if (!busy.compareAndSet(false, true)) return reject(c, "La télé affiche déjà un écran")
            owner = true
            Log.i(TAG, "demande de $device ($address)")
            val answer = listener.approve(device, address)
            if (answer == false) {
                synchronized(denied) { denied[address] = System.currentTimeMillis() + 60_000 }
                return reject(c, "Refusé sur la télé")
            }
            if (answer == null) return reject(c, "Pas de réponse sur la télé")
            // l'emetteur envoie un ping toutes les 10 s : au-dela de 30 s de silence, il a disparu
            client.soTimeout = 30_000
            current = c
            listener.started(device)
            Log.i(TAG, "diffusion acceptee")
            val profile = JSONObject().put("maxSize", 1920).put("bitrate", 8_000_000).put("fps", 30)
            c.sendText(JSONObject().put("type", "accepted").put("id", 1).put("transport", "wifi").put("profile", profile).toString())
            var width = hello.optInt("width")
            var height = hello.optInt("height")
            while (running) {
                val m = c.read() ?: break
                if (!m.binary) {
                    val j = JSONObject(String(m.data))
                    when (j.optString("type")) {
                        "resize" -> { width = j.optInt("width", width); height = j.optInt("height", height) }
                        "audio-config" -> listener.audio(j)
                    }
                    continue
                }
                if (m.data.size < 2) continue
                val flags = m.data[0].toInt()
                val payload = m.data.copyOfRange(1, m.data.size)
                if (flags and 4 != 0) listener.audioData(payload) else listener.video(flags, payload, width, height)
            }
        } catch (e: Exception) {
            Log.w(TAG, "connexion terminee : $e")
        } finally {
            ws?.close()
            runCatching { client.close() }
            if (owner) {
                if (current != null) { current = null; listener.stopped() }
                busy.set(false)
            }
        }
    }

    private fun reject(c: WebSocketConnection, reason: String) {
        Log.i(TAG, "demande rejetee : $reason")
        c.sendText(JSONObject().put("type", "rejected").put("reason", reason).toString())
    }

    private fun answerDiscovery() {
        try {
            DatagramSocket(null).use { s ->
                s.reuseAddress = true
                s.bind(InetSocketAddress(DISCOVERY_PORT))
                udp = s
                val buf = ByteArray(128)
                while (running) {
                    val p = DatagramPacket(buf, buf.size)
                    s.receive(p)
                    if (String(p.data, 0, p.length) != "CASTAPP_DISCOVER 1") continue
                    val reply = JSONObject().put("castapp", 1).put("kind", "tv").put("name", name).put("port", port).put("fp", identity.fingerprint).toString().toByteArray()
                    runCatching { s.send(DatagramPacket(reply, reply.size, p.socketAddress)) }
                }
            }
        } catch (e: Exception) {
            if (running) { Log.e(TAG, "recherche reseau", e); listener.failed("Recherche réseau indisponible : ${e.message}") }
        }
    }

    private companion object {
        const val TAG = "CastAppTV"
        // 8767 est reserve a la recherche reseau (UDP)
        val PORTS = listOf(8765, 8768, 8769, 8770, 8771, 8772)
        const val DISCOVERY_PORT = 8767
        const val MAX_CONNECTIONS = 8
    }
}
