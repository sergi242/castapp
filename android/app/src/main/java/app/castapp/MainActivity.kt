package app.castapp

import android.Manifest
import android.app.Activity
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.media.projection.MediaProjectionManager
import android.os.Build
import android.os.Bundle
import android.widget.Button
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView

/**
 * Appairage : scanner le QR du PC avec l'appareil photo (ouvre cette app via castapp://pair?...)
 * ou saisir adresse + empreinte + PIN a la main.
 */
class MainActivity : Activity() {
    private lateinit var hostField: EditText
    private lateinit var fpField: EditText
    private lateinit var pinField: EditText
    private lateinit var status: TextView
    private var port = 8765

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val prefs = getSharedPreferences("castapp", Context.MODE_PRIVATE)
        val root = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL; setPadding(48, 96, 48, 48) }
        root.addView(TextView(this).apply { text = "CastApp"; textSize = 28f })
        status = TextView(this).apply { text = "Scanne le QR code affiche sur le PC avec l'appareil photo."; setPadding(0, 24, 0, 24) }
        root.addView(status)
        hostField = EditText(this).apply { hint = "Adresses du PC (192.168.1.20,10.0.0.5)"; setText(prefs.getString("hosts", "")) }
        fpField = EditText(this).apply { hint = "Empreinte du certificat (64 hex)"; setText(prefs.getString("fp", "")) }
        pinField = EditText(this).apply { hint = "PIN"; setText(prefs.getString("pin", "")); inputType = 2 }
        root.addView(hostField); root.addView(fpField); root.addView(pinField)
        val start = Button(this).apply { text = "Demarrer le partage" }
        val stop = Button(this).apply { text = "Arreter" }
        root.addView(start); root.addView(stop)
        setContentView(ScrollView(this).apply { addView(root) })
        handleLink(intent)

        start.setOnClickListener {
            val hosts = hostField.text.toString().split(",").map { it.trim() }.filter { it.isNotEmpty() }
            val fp = fpField.text.toString().trim().lowercase()
            if (hosts.isEmpty() || !Regex("[0-9a-f]{64}").matches(fp)) { status.text = "Adresse ou empreinte invalide"; return@setOnClickListener }
            prefs.edit().putString("hosts", hosts.joinToString(",")).putString("fp", fp).putString("pin", pinField.text.toString()).apply()
            if (Build.VERSION.SDK_INT >= 33 &&
                checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
                requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS), 1)
            }
            val mpm = getSystemService(Context.MEDIA_PROJECTION_SERVICE) as MediaProjectionManager
            startActivityForResult(mpm.createScreenCaptureIntent(), REQ_CAPTURE)
        }
        stop.setOnClickListener { stopService(Intent(this, CastService::class.java)); status.text = "Arrete" }
    }

    override fun onNewIntent(intent: Intent) { super.onNewIntent(intent); setIntent(intent); handleLink(intent) }

    private fun handleLink(i: Intent?) {
        val p = i?.data?.let { Pairing.parse(it) } ?: return
        port = p.port; hostField.setText(p.hosts.joinToString(",")); fpField.setText(p.fingerprint); pinField.setText(p.pin)
        status.text = "Appairage recu. Appuie sur « Demarrer le partage »."
    }

    @Deprecated("Deprecated in Java")
    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        super.onActivityResult(requestCode, resultCode, data)
        if (requestCode != REQ_CAPTURE) return
        if (resultCode != RESULT_OK || data == null) { status.text = "Capture refusee"; return }
        val i = Intent(this, CastService::class.java)
            .putExtra("resultCode", resultCode).putExtra("data", data)
            .putExtra("hosts", hostField.text.toString().trim()).putExtra("port", port)
            .putExtra("fp", fpField.text.toString().trim().lowercase()).putExtra("pin", pinField.text.toString().trim())
        // le service doit passer en foreground AVANT getMediaProjection (Android 14)
        if (Build.VERSION.SDK_INT >= 26) startForegroundService(i) else startService(i)
        status.text = "Partage en cours (en attente d'acceptation sur le PC)..."
    }

    companion object { const val REQ_CAPTURE = 42 }
}
