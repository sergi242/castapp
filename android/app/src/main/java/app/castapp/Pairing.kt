package app.castapp

import android.net.Uri

/** Liaison choisie sur le telephone. Code = lettre utilisee dans le QR (parametre t). */
enum class Link(val code: String, val label: String) {
    WIFI("w", "Wi-Fi"), USB("u", "USB"), BLUETOOTH("b", "Bluetooth");
    companion object { fun of(code: String?) = values().firstOrNull { it.code == code } }
}

/** Adresse candidate du PC et la liaison par laquelle elle est joignable (null = inconnue, ancien QR). */
data class Host(val ip: String, val link: Link?)

/** Donnees d'appairage : adresses candidates, port, empreinte SHA-256 du certificat (hex), PIN. */
data class Pairing(val hosts: List<Host>, val port: Int, val fingerprint: String, val pin: String) {

    /** Adresses a essayer pour la liaison choisie. USB : le tunnel ADB (127.0.0.1) est toujours essaye. */
    fun hostsFor(link: Link): List<String> {
        val match = hosts.filter { it.link == link || it.link == null }.map { it.ip }
        return if (link == Link.USB) (listOf("127.0.0.1") + match).distinct() else match.filter { it != "127.0.0.1" }
    }

    fun encodeHosts() = hosts.joinToString(",") { it.ip }
    fun encodeLinks() = hosts.joinToString(",") { it.link?.code ?: "" }

    companion object {
        val FP = Regex("[0-9a-f]{64}")

        /** castapp://pair?h=ip1,ip2&t=w,b&p=8765&fp=<hex64>&pin=123456 */
        fun parse(uri: Uri): Pairing? {
            if (uri.scheme != "castapp" || uri.host != "pair") return null
            return of(uri.getQueryParameter("h"), uri.getQueryParameter("t"), uri.getQueryParameter("p"),
                uri.getQueryParameter("fp"), uri.getQueryParameter("pin"))
        }

        fun parse(text: String): Pairing? = runCatching { parse(Uri.parse(text.trim())) }.getOrNull()

        /** allowNoPin : appairage "Trouver le PC" (pas de PIN : le PC demande "Autoriser" avec un code) */
        fun of(h: String?, t: String?, p: String?, fp: String?, pin: String?, allowNoPin: Boolean = false): Pairing? {
            val ips = h?.split(",")?.map { it.trim() } ?: return null
            val links = t?.split(",")?.map { it.trim() } ?: emptyList()
            val hosts = ips.mapIndexedNotNull { i, ip -> if (ip.isEmpty()) null else Host(ip, Link.of(links.getOrNull(i))) }
            val f = fp?.lowercase()?.filter { it.isLetterOrDigit() } ?: return null
            if (hosts.isEmpty() || !FP.matches(f) || pin == null || (pin.isEmpty() && !allowNoPin)) return null
            return Pairing(hosts, p?.toIntOrNull() ?: 8765, f, pin)
        }
    }
}
