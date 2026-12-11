package app.castapp.tv

import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import java.security.KeyPairGenerator
import java.security.KeyStore
import java.security.MessageDigest
import java.security.spec.ECGenParameterSpec
import java.util.Date
import javax.net.ssl.KeyManagerFactory
import javax.net.ssl.SSLContext
import javax.security.auth.x500.X500Principal

/**
 * Certificat auto-signe de la tele, cree une fois dans le coffre Android (la cle privee n'en sort pas).
 * Les telephones epinglent son empreinte SHA-256, comme pour le PC.
 */
class Identity private constructor(val context: SSLContext, val fingerprint: String) {
    /** identique a verifyCode() de hub/src/discovery.js */
    val code get() = fingerprint.take(8).uppercase().chunked(4).joinToString(" ")

    companion object {
        private const val ALIAS = "castapp-tv"

        fun loadOrCreate(): Identity {
            val ks = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
            if (!ks.containsAlias(ALIAS)) {
                val year = 365L * 24 * 3600 * 1000
                val now = System.currentTimeMillis()
                val spec = KeyGenParameterSpec.Builder(ALIAS, KeyProperties.PURPOSE_SIGN)
                    .setAlgorithmParameterSpec(ECGenParameterSpec("secp256r1"))
                    .setDigests(KeyProperties.DIGEST_NONE, KeyProperties.DIGEST_SHA256, KeyProperties.DIGEST_SHA384, KeyProperties.DIGEST_SHA512)
                    .setCertificateSubject(X500Principal("CN=CastApp TV"))
                    // marge large : l'horloge d'une tele ou d'un telephone peut etre fausse
                    .setCertificateNotBefore(Date(now - 5 * year))
                    .setCertificateNotAfter(Date(now + 30 * year))
                    .build()
                KeyPairGenerator.getInstance(KeyProperties.KEY_ALGORITHM_EC, "AndroidKeyStore").apply { initialize(spec) }.generateKeyPair()
            }
            val kmf = KeyManagerFactory.getInstance(KeyManagerFactory.getDefaultAlgorithm()).apply { init(ks, null) }
            val ctx = SSLContext.getInstance("TLS").apply { init(kmf.keyManagers, null, null) }
            val fp = MessageDigest.getInstance("SHA-256").digest(ks.getCertificate(ALIAS).encoded).joinToString("") { "%02x".format(it) }
            return Identity(ctx, fp)
        }
    }
}
