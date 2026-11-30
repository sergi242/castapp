package app.castapp

import android.net.Uri

/** Donnees d'appairage : adresses candidates, port, empreinte SHA-256 du certificat (hex), PIN. */
data class Pairing(val hosts: List<String>, val port: Int, val fingerprint: String, val pin: String) {
    companion object {
        /** castapp://pair?h=ip1,ip2&p=8765&fp=<hex64>&pin=123456 */
        fun parse(uri: Uri): Pairing? {
            if (uri.scheme != "castapp" || uri.host != "pair") return null
            val hosts = uri.getQueryParameter("h")?.split(",")?.map { it.trim() }?.filter { it.isNotEmpty() } ?: return null
            val port = uri.getQueryParameter("p")?.toIntOrNull() ?: 8765
            val fp = uri.getQueryParameter("fp")?.lowercase() ?: return null
            val pin = uri.getQueryParameter("pin") ?: return null
            if (hosts.isEmpty() || !Regex("[0-9a-f]{64}").matches(fp)) return null
            return Pairing(hosts, port, fp, pin)
        }
    }
}
