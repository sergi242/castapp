package app.castapp

import java.security.MessageDigest
import java.security.cert.CertificateException
import java.security.cert.X509Certificate
import javax.net.ssl.SSLContext
import javax.net.ssl.X509TrustManager

/**
 * Le hub utilise un certificat auto-signe : la verification systeme echouerait. On n'accepte donc
 * QUE le certificat dont l'empreinte SHA-256 (recue par le QR code) est identique. Pas d'autre autorite.
 */
class PinnedTrustManager(private val expectedHex: String) : X509TrustManager {
    override fun checkClientTrusted(chain: Array<X509Certificate>, authType: String) { throw CertificateException("client non supporte") }
    override fun checkServerTrusted(chain: Array<X509Certificate>, authType: String) {
        val leaf = chain.firstOrNull() ?: throw CertificateException("chaine vide")
        val hex = MessageDigest.getInstance("SHA-256").digest(leaf.encoded).joinToString("") { "%02x".format(it) }
        if (!MessageDigest.isEqual(hex.toByteArray(), expectedHex.toByteArray())) throw CertificateException("empreinte du certificat differente")
        leaf.checkValidity()
    }
    override fun getAcceptedIssuers(): Array<X509Certificate> = emptyArray()

    companion object {
        fun sslContext(tm: X509TrustManager): SSLContext = SSLContext.getInstance("TLS").apply { init(null, arrayOf(tm), null) }
    }
}
