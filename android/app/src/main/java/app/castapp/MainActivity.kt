package app.castapp

import android.Manifest
import android.app.Activity
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.media.projection.MediaProjectionManager
import android.net.nsd.NsdManager
import android.net.nsd.NsdServiceInfo
import android.os.Build
import android.os.Bundle
import android.widget.Button
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.TextView

/** Ecran unique : adresse du hub (auto-detectee par mDNS), PIN, bouton Demarrer/Arreter. */
class MainActivity : Activity() {
    private lateinit var hostField: EditText
    private lateinit var pinField: EditText
    private lateinit var status: TextView
    private lateinit var nsd: NsdManager
    private var discovery: NsdManager.DiscoveryListener? = null

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val prefs = getSharedPreferences("castapp", Context.MODE_PRIVATE)
        val root = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL; setPadding(48, 96, 48, 48) }
        root.addView(TextView(this).apply { text = "CastApp"; textSize = 28f })
        status = TextView(this).apply { text = "Recherche du hub sur le reseau..."; setPadding(0, 24, 0, 24) }
        root.addView(status)
        hostField = EditText(this).apply { hint = "Adresse du hub (ex. 192.168.1.20:8765)"; setText(prefs.getString("host", "")) }
        pinField = EditText(this).apply { hint = "PIN affiche sur l'ordinateur"; setText(prefs.getString("pin", "")); inputType = 2 }
        root.addView(hostField); root.addView(pinField)
        val start = Button(this).apply { text = "Demarrer le cast" }
        val stop = Button(this).apply { text = "Arreter" }
        root.addView(start); root.addView(stop)
        setContentView(root)

        start.setOnClickListener {
            prefs.edit().putString("host", hostField.text.toString()).putString("pin", pinField.text.toString()).apply()
            if (Build.VERSION.SDK_INT >= 33 &&
                checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
                requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS), 1)
            }
            val mpm = getSystemService(Context.MEDIA_PROJECTION_SERVICE) as MediaProjectionManager
            startActivityForResult(mpm.createScreenCaptureIntent(), REQ_CAPTURE)
        }
        stop.setOnClickListener { stopService(Intent(this, CastService::class.java)); status.text = "Arrete" }
        discover()
    }

    @Deprecated("Deprecated in Java")
    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        super.onActivityResult(requestCode, resultCode, data)
        if (requestCode != REQ_CAPTURE) return
        if (resultCode != RESULT_OK || data == null) { status.text = "Capture refusee"; return }
        val i = Intent(this, CastService::class.java)
            .putExtra("resultCode", resultCode).putExtra("data", data)
            .putExtra("host", hostField.text.toString().trim()).putExtra("pin", pinField.text.toString().trim())
        // le service doit passer en foreground AVANT getMediaProjection (Android 14)
        if (Build.VERSION.SDK_INT >= 26) startForegroundService(i) else startService(i)
        status.text = "Cast en cours..."
    }

    private fun discover() {
        nsd = getSystemService(Context.NSD_SERVICE) as NsdManager
        val l = object : NsdManager.DiscoveryListener {
            override fun onDiscoveryStarted(t: String) {}
            override fun onDiscoveryStopped(t: String) {}
            override fun onStartDiscoveryFailed(t: String, e: Int) {}
            override fun onStopDiscoveryFailed(t: String, e: Int) {}
            override fun onServiceLost(s: NsdServiceInfo) {}
            @Suppress("DEPRECATION")
            override fun onServiceFound(s: NsdServiceInfo) {
                nsd.resolveService(s, object : NsdManager.ResolveListener {
                    override fun onResolveFailed(s: NsdServiceInfo, e: Int) {}
                    override fun onServiceResolved(r: NsdServiceInfo) {
                        runOnUiThread {
                            hostField.setText("${r.host.hostAddress}:${r.port}")
                            status.text = "Hub trouve : ${r.serviceName}"
                        }
                    }
                })
            }
        }
        discovery = l
        nsd.discoverServices("_castapp._tcp", NsdManager.PROTOCOL_DNS_SD, l)
    }

    override fun onDestroy() { super.onDestroy(); runCatching { discovery?.let { nsd.stopServiceDiscovery(it) } } }

    companion object { const val REQ_CAPTURE = 42 }
}
