package app.castapp.tv

import android.app.Activity
import android.app.AlertDialog
import android.graphics.Color
import android.graphics.Typeface
import android.os.Build
import android.os.Bundle
import android.provider.Settings
import android.util.Log
import android.view.Gravity
import android.view.KeyEvent
import android.view.SurfaceHolder
import android.view.SurfaceView
import android.view.View
import android.view.WindowManager
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.TextView
import org.json.JSONObject
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

/** Ecran d'attente (nom + code), demande d'autorisation a la telecommande, puis image en plein ecran. */
class MainActivity : Activity(), Receiver.Listener {
    private lateinit var root: FrameLayout
    private lateinit var surface: SurfaceView
    private lateinit var idle: LinearLayout
    private lateinit var status: TextView
    private var identity: Identity? = null
    private var receiver: Receiver? = null
    private var dialog: AlertDialog? = null
    @Volatile private var streaming = false
    private var videoW = 0
    private var videoH = 0

    private val video = VideoPlayer { w, h -> runOnUiThread { videoW = w; videoH = h; fit() } }
    private val sound = AudioPlayer()

    private val tvName: String
        get() = Settings.Global.getString(contentResolver, "device_name")?.takeIf { it.isNotBlank() } ?: Build.MODEL

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        buildUi()
        identity = runCatching { Identity.loadOrCreate() }.onFailure { Log.e("CastAppTV", "certificat", it) }.getOrNull()
        val id = identity
        if (id == null) status.text = "Impossible de créer le certificat de sécurité sur cette télé."
        else Log.i("CastAppTV", "empreinte ${id.fingerprint}")
    }

    override fun onStart() {
        super.onStart()
        val id = identity ?: return
        status.text = idleText(id)
        receiver = Receiver(id, "TV $tvName", this).also { it.start() }
    }

    override fun onStop() {
        dialog?.dismiss()
        receiver?.stop(); receiver = null
        super.onStop()
    }

    private fun idleText(id: Identity) = "1. Téléphone et télé sur le même Wi-Fi\n" +
        "2. Dans CastApp sur le téléphone : « Trouver le PC »\n" +
        "3. Choisis « TV $tvName », puis accepte ici avec la télécommande\n\n" +
        "Code de cette télé : ${id.code}"

    private fun buildUi() {
        val dp = resources.displayMetrics.density
        root = FrameLayout(this).apply { setBackgroundColor(Color.BLACK) }
        surface = SurfaceView(this)
        surface.holder.addCallback(object : SurfaceHolder.Callback {
            override fun surfaceCreated(holder: SurfaceHolder) = video.setSurface(holder.surface)
            override fun surfaceChanged(holder: SurfaceHolder, format: Int, width: Int, height: Int) {}
            override fun surfaceDestroyed(holder: SurfaceHolder) = video.setSurface(null)
        })
        root.addView(surface, FrameLayout.LayoutParams(-1, -1, Gravity.CENTER))
        idle = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER
            setBackgroundColor(Color.parseColor("#0F1420"))
            setPadding((48 * dp).toInt(), (27 * dp).toInt(), (48 * dp).toInt(), (27 * dp).toInt())
        }
        idle.addView(TextView(this).apply {
            text = "CastApp TV"; textSize = 40f; setTypeface(typeface, Typeface.BOLD); setTextColor(Color.WHITE); gravity = Gravity.CENTER
        })
        status = TextView(this).apply {
            textSize = 22f; setTextColor(Color.parseColor("#C5CDE0")); gravity = Gravity.CENTER
            setPadding(0, (24 * dp).toInt(), 0, 0); setLineSpacing(0f, 1.3f)
        }
        idle.addView(status)
        root.addView(idle, FrameLayout.LayoutParams(-1, -1))
        root.addOnLayoutChangeListener { _, l, t, r, b, ol, ot, or, ob -> if (r - l != or - ol || b - t != ob - ot) root.post { fit() } }
        setContentView(root)
    }

    /** Image entiere, proportions gardees (bandes noires pour un telephone en portrait). */
    private fun fit() {
        if (videoW <= 0 || videoH <= 0 || root.width == 0) return
        val scale = minOf(root.width.toFloat() / videoW, root.height.toFloat() / videoH)
        surface.layoutParams = FrameLayout.LayoutParams((videoW * scale).toInt(), (videoH * scale).toInt(), Gravity.CENTER)
    }

    /** Retour pendant une diffusion : coupe le telephone au lieu de quitter. */
    override fun onKeyDown(keyCode: Int, event: KeyEvent): Boolean {
        if (keyCode == KeyEvent.KEYCODE_BACK && streaming) { receiver?.disconnect(); return true }
        return super.onKeyDown(keyCode, event)
    }

    // ---------------------------------------------------------------- Receiver.Listener (hors fil principal)
    override fun approve(device: String, address: String): Boolean? {
        val answer = CountDownLatch(1)
        var ok: Boolean? = null
        runOnUiThread {
            if (isFinishing || isDestroyed) { answer.countDown(); return@runOnUiThread }
            dialog = AlertDialog.Builder(this, android.R.style.Theme_Material_Dialog_Alert)
                .setTitle("Afficher l'écran de « $device » ?")
                .setMessage("Adresse : $address\n\nAccepte seulement si le téléphone affiche le code ${identity?.code}.")
                .setNegativeButton("Refuser") { _, _ -> ok = false }
                .setPositiveButton("Autoriser") { _, _ -> ok = true }
                .setOnDismissListener { dialog = null; answer.countDown() }
                .show()
        }
        // le telephone attend la reponse 35 s
        if (!answer.await(30, TimeUnit.SECONDS)) runOnUiThread { dialog?.dismiss() }
        return ok
    }

    override fun started(device: String) {
        streaming = true
        runOnUiThread { idle.visibility = View.GONE }
    }

    override fun video(flags: Int, data: ByteArray, width: Int, height: Int) = video.feed(flags, data, width, height)
    override fun audio(config: JSONObject) = sound.configure(config)
    override fun audioData(data: ByteArray) = sound.play(data)

    override fun stopped() {
        streaming = false
        video.reset()
        sound.reset()
        runOnUiThread { idle.visibility = View.VISIBLE }
    }

    override fun failed(message: String) = runOnUiThread { status.text = message }
}
