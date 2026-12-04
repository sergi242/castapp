package app.castapp

import org.json.JSONObject
import java.net.DatagramPacket
import java.net.DatagramSocket
import java.net.Inet4Address
import java.net.InetAddress
import java.net.NetworkInterface
import java.net.SocketTimeoutException

/**
 * "Trouver le PC" sans rien scanner (Wi-Fi, partage de connexion USB ou Bluetooth) : on interroge en UDP
 * chaque adresse des reseaux locaux du telephone. Meme protocole que hub/src/discovery.js.
 * La confiance vient de la comparaison du code a l'ecran + du bouton "Autoriser" sur le PC.
 */
object Discovery {
    private const val PORT = 8767
    private const val ASK = "CASTAPP_DISCOVER 1"

    data class Pc(val name: String, val host: String, val port: Int, val fingerprint: String) {
        val code get() = verifyCode(fingerprint)
    }

    /** identique a verifyCode() de hub/src/discovery.js (reference : "0a1b2c3d4e5f..." -> "0A1B 2C3D") */
    fun verifyCode(fp: String) = fp.take(8).uppercase().chunked(4).joinToString(" ")

    private fun targets(): List<InetAddress> {
        val out = LinkedHashSet<InetAddress>()
        out.add(InetAddress.getByName("255.255.255.255"))
        for (nif in NetworkInterface.getNetworkInterfaces()?.toList().orEmpty()) {
            if (!nif.isUp || nif.isLoopback) continue
            // pas les donnees mobiles
            if (nif.name.startsWith("rmnet") || nif.name.startsWith("ccmni")) continue
            for (a in nif.interfaceAddresses) {
                val ip = a.address as? Inet4Address ?: continue
                if (!ip.isSiteLocalAddress) continue
                val prefix = a.networkPrefixLength.toInt().coerceIn(24, 30) // au plus 254 adresses
                val v = ip.address.fold(0L) { acc, b -> (acc shl 8) or (b.toLong() and 0xff) }
                val mask = (0xffffffffL shl (32 - prefix)) and 0xffffffffL
                val base = v and mask
                for (h in 1 until (1L shl (32 - prefix))) {
                    val x = base + h
                    if (x != v) out.add(InetAddress.getByAddress(byteArrayOf((x shr 24).toByte(), (x shr 16).toByte(), (x shr 8).toByte(), x.toByte())))
                }
            }
        }
        return out.toList()
    }

    /** Bloquant (~2,5 s) : a appeler hors du fil principal. */
    fun find(): List<Pc> {
        val found = LinkedHashMap<String, Pc>()
        DatagramSocket().use { s ->
            s.broadcast = true
            s.soTimeout = 200
            val msg = ASK.toByteArray()
            val all = targets()
            repeat(2) { for (t in all) runCatching { s.send(DatagramPacket(msg, msg.size, t, PORT)) } }
            val end = System.currentTimeMillis() + 2500
            val buf = ByteArray(1024)
            while (System.currentTimeMillis() < end) {
                val p = DatagramPacket(buf, buf.size)
                try { s.receive(p) } catch (e: SocketTimeoutException) { continue }
                runCatching {
                    val j = JSONObject(String(p.data, 0, p.length))
                    val fp = j.getString("fp")
                    if (j.getInt("castapp") == 1 && Pairing.FP.matches(fp)) {
                        found[fp] = Pc(j.optString("name", "PC").take(60), p.address.hostAddress ?: return@runCatching, j.getInt("port"), fp)
                    }
                }
            }
        }
        return found.values.toList()
    }
}
