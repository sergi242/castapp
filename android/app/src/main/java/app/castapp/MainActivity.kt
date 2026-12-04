package app.castapp

import android.Manifest
import android.app.Activity
import android.app.AlertDialog
import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Color
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.media.projection.MediaProjectionManager
import android.os.Build
import android.os.Bundle
import android.provider.Settings
import android.text.InputType
import android.view.Gravity
import android.view.View
import android.widget.Button
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import com.google.zxing.integration.android.IntentIntegrator

/**
 * Ecran principal :
 *  1. choix de la liaison (Wi-Fi / USB / Bluetooth) avec les etapes a suivre,
 *  2. appairage en scannant le QR du PC (dans l'app, ou avec l'appareil photo),
 *  3. demarrage du partage.
 * La saisie manuelle reste possible dans une section repliee.
 */
class MainActivity : Activity() {
    private val prefs by lazy { getSharedPreferences("castapp", Context.MODE_PRIVATE) }
    private var link = Link.WIFI
    private var pairing: Pairing? = null

    private lateinit var linkButtons: Map<Link, Button>
    private lateinit var steps: TextView
    private lateinit var settingsBtn: Button
    private lateinit var pairState: TextView
    private lateinit var status: TextView
    private lateinit var manualBox: LinearLayout
    private lateinit var findBtn: Button
    private lateinit var ipField: EditText
    private lateinit var codeField: EditText
    private lateinit var pinField: EditText

    private val accent = Color.parseColor("#2F6FEB")
    private val dp get() = resources.displayMetrics.density

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        link = Link.of(prefs.getString("link", null)) ?: Link.WIFI
        pairing = Pairing.of(prefs.getString("hosts", null), prefs.getString("links", null), prefs.getString("port", null),
            prefs.getString("fp", null), prefs.getString("pin", null), allowNoPin = true)
        buildUi()
        handleLink(intent)
        refresh()
    }

    override fun onNewIntent(intent: Intent) { super.onNewIntent(intent); setIntent(intent); handleLink(intent) }

    // ---------------------------------------------------------------- UI
    private fun px(v: Int) = (v * dp).toInt()

    private fun card(): LinearLayout = LinearLayout(this).apply {
        orientation = LinearLayout.VERTICAL
        setPadding(px(16), px(14), px(16), px(16))
        background = GradientDrawable().apply { cornerRadius = 16 * dp; setColor(Color.WHITE) }
        layoutParams = LinearLayout.LayoutParams(-1, -2).apply { bottomMargin = px(12) }
    }

    private fun title(t: String) = TextView(this).apply { text = t; textSize = 17f; setTypeface(typeface, Typeface.BOLD); setTextColor(Color.parseColor("#14171F")) }
    private fun body(t: String = "") = TextView(this).apply { text = t; textSize = 14.5f; setTextColor(Color.parseColor("#3C4354")); setPadding(0, px(6), 0, px(6)); setLineSpacing(0f, 1.15f) }
    private fun button(t: String, primary: Boolean = true) = Button(this).apply {
        text = t; isAllCaps = false; textSize = 15f
        setTextColor(if (primary) Color.WHITE else accent)
        background = GradientDrawable().apply { cornerRadius = 12 * dp; if (primary) setColor(accent) else { setColor(Color.TRANSPARENT); setStroke(px(1), accent) } }
        layoutParams = LinearLayout.LayoutParams(-1, px(50)).apply { topMargin = px(8) }
    }

    private fun field(label: String, hint: String, type: Int) : EditText {
        manualBox.addView(body(label).apply { setPadding(0, px(10), 0, 0) })
        return EditText(this).apply { this.hint = hint; inputType = type; textSize = 15f }.also { manualBox.addView(it) }
    }

    private fun buildUi() {
        val root = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL; setPadding(px(16), px(28), px(16), px(24)) }
        root.addView(TextView(this).apply { text = "CastApp"; textSize = 28f; setTypeface(typeface, Typeface.BOLD); setTextColor(Color.parseColor("#14171F")) })
        root.addView(body("Partage l'écran de ce téléphone vers ton PC (chiffré)."))

        // 1. liaison
        val c1 = card(); root.addView(c1)
        c1.addView(title("1. Comment se connecter au PC ?"))
        val row = LinearLayout(this).apply { orientation = LinearLayout.HORIZONTAL; setPadding(0, px(8), 0, px(4)) }
        linkButtons = Link.values().associateWith { l ->
            Button(this).apply {
                text = when (l) { Link.WIFI -> "Wi-Fi"; Link.USB -> "USB (câble)"; Link.BLUETOOTH -> "Bluetooth" }
                isAllCaps = false; textSize = 14f
                layoutParams = LinearLayout.LayoutParams(0, px(52), 1f).apply { marginEnd = if (l != Link.BLUETOOTH) px(6) else 0 }
                setOnClickListener { link = l; prefs.edit().putString("link", l.code).apply(); refresh() }
            }.also { row.addView(it) }
        }
        c1.addView(row)
        steps = body(); c1.addView(steps)
        settingsBtn = button("", primary = false); c1.addView(settingsBtn)

        // 2. appairage
        val c2 = card(); root.addView(c2)
        c2.addView(title("2. Appairer avec le PC"))
        c2.addView(body("Le plus simple : « Trouver le PC » (rien à scanner). CastApp doit être ouvert sur le PC."))
        pairState = body(); c2.addView(pairState)
        findBtn = button("Trouver le PC").apply { setOnClickListener { findPc() } }; c2.addView(findBtn)
        c2.addView(button("Scanner le QR code du PC", primary = false).apply { setOnClickListener { scanQr() } })
        val manualToggle = TextView(this).apply {
            text = "Le scan ne marche pas ? Saisie manuelle ▾"; textSize = 14f; setTextColor(accent); setPadding(0, px(14), 0, px(4))
        }
        c2.addView(manualToggle)
        manualBox = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL; visibility = View.GONE }
        c2.addView(manualBox)
        manualToggle.setOnClickListener {
            val show = manualBox.visibility != View.VISIBLE
            manualBox.visibility = if (show) View.VISIBLE else View.GONE
            manualToggle.text = if (show) "Saisie manuelle ▴" else "Le scan ne marche pas ? Saisie manuelle ▾"
        }
        manualBox.addView(body("Recopie les 3 valeurs affichées sur le PC sous le QR code (« Saisie manuelle »)."))
        ipField = field("Adresse du PC", "ex. 192.168.1.20", InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_URI)
        codeField = field("Code de sécurité du PC (64 lettres/chiffres, espaces acceptés)", "ex. cd48 6316 ae17 …", InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS or InputType.TYPE_TEXT_FLAG_MULTI_LINE)
        pinField = field("PIN (6 chiffres)", "ex. 123456", InputType.TYPE_CLASS_NUMBER)
        manualBox.addView(button("Enregistrer", primary = false).apply { setOnClickListener { saveManual() } })

        // 3. partage
        val c3 = card(); root.addView(c3)
        c3.addView(title("3. Partager l'écran"))
        status = body(); c3.addView(status)
        c3.addView(button("Démarrer le partage").apply { setOnClickListener { startShare() } })
        c3.addView(button("Arrêter", primary = false).apply {
            setOnClickListener { stopService(Intent(this@MainActivity, CastService::class.java)); status.text = "Partage arrêté." }
        })

        setContentView(ScrollView(this).apply { setBackgroundColor(Color.parseColor("#F2F4F8")); addView(root) })
    }

    private fun refresh() {
        for ((l, b) in linkButtons) {
            val sel = l == link
            b.setTextColor(if (sel) Color.WHITE else Color.parseColor("#3C4354"))
            b.background = GradientDrawable().apply { cornerRadius = 12 * dp; setColor(if (sel) accent else Color.parseColor("#E6E9F0")) }
        }
        when (link) {
            Link.WIFI -> {
                steps.text = "• Connecte le téléphone au même Wi-Fi que le PC.\n• Puis scanne le QR code (étape 2)."
                settingsBtn.text = "Ouvrir les réglages Wi-Fi"
                settingsBtn.setOnClickListener { open(Intent(Settings.ACTION_WIFI_SETTINGS)) }
            }
            Link.USB -> {
                steps.text = "Automatique (meilleure qualité) :\n" +
                    "• Active « Débogage USB » (Options pour les développeurs) et branche le câble.\n" +
                    "• Sur le PC : Connecter un appareil → onglet USB → « Lancer CastApp ». Rien à scanner.\n\n" +
                    "Sans mode développeur :\n" +
                    "• Branche le câble, active « Partage via USB » / « Partage de connexion USB » (bouton ci-dessous).\n" +
                    "• Puis touche « Trouver le PC » (étape 2). Rien à scanner."
                settingsBtn.text = "Ouvrir le partage de connexion"
                settingsBtn.setOnClickListener { openTethering() }
            }
            Link.BLUETOOTH -> {
                steps.text = "• Associe le téléphone au PC en Bluetooth (une fois).\n" +
                    "• Active « Partage via Bluetooth » / « Partage de connexion Bluetooth » (bouton ci-dessous).\n" +
                    "• Sur le PC : onglet Bluetooth → suis les étapes « Point d'accès ».\n" +
                    "• Puis scanne le QR code (étape 2).\n" +
                    "Qualité réduite : le Bluetooth est lent."
                settingsBtn.text = "Ouvrir le partage de connexion"
                settingsBtn.setOnClickListener { openTethering() }
            }
        }
        val p = pairing
        pairState.text = when {
            p == null -> "Pas encore appairé."
            p.hostsFor(link).isEmpty() -> "⚠ Appairé, mais le PC n'avait pas de liaison ${link.label} au moment du scan. Prépare la liaison (étape 1) puis rescanne le QR."
            else -> "✓ Appairé (${if (p.pin.isEmpty()) "sans scan, à autoriser sur le PC" else "PIN ${p.pin}"}). Adresse ${link.label} : ${p.hostsFor(link).joinToString(", ")}"
        }
        if (status.text.isNullOrEmpty()) status.text = "Prêt quand l'étape 2 est faite."
    }

    private fun open(i: Intent): Boolean = try { startActivity(i); true } catch (e: ActivityNotFoundException) { false } catch (e: SecurityException) { false }

    private fun openTethering() {
        val tether = Intent().setClassName("com.android.settings", "com.android.settings.TetherSettings")
        if (!open(tether) && !open(Intent(Settings.ACTION_WIRELESS_SETTINGS))) open(Intent(Settings.ACTION_SETTINGS))
    }

    // ---------------------------------------------------------------- appairage
    private fun setPairing(p: Pairing) {
        pairing = p
        prefs.edit().putString("hosts", p.encodeHosts()).putString("links", p.encodeLinks()).putString("port", p.port.toString())
            .putString("fp", p.fingerprint).putString("pin", p.pin).apply()
        ipField.setText(p.hosts.firstOrNull { it.ip != "127.0.0.1" }?.ip ?: "")
        codeField.setText(p.fingerprint.chunked(4).joinToString(" "))
        pinField.setText(p.pin)
    }

    private fun handleLink(i: Intent?) {
        val p = i?.data?.let { Pairing.parse(it) } ?: return
        setPairing(p)
        // lance depuis le PC par le cable (adb) : liaison USB
        if (p.hosts.size == 1 && p.hosts[0].ip == "127.0.0.1") { link = Link.USB; prefs.edit().putString("link", "u").apply() }
        status.text = "Appairage reçu. Appuie sur « Démarrer le partage »."
        refresh()
    }

    private fun scanQr() {
        IntentIntegrator(this).setDesiredBarcodeFormats(IntentIntegrator.QR_CODE)
            .setPrompt("Vise le QR code affiché sur le PC").setBeepEnabled(false).setOrientationLocked(false).initiateScan()
    }

    // ---------------------------------------------------------------- recherche du PC, sans scan
    private fun findPc() {
        findBtn.isEnabled = false; status.text = "Recherche du PC…"
        kotlin.concurrent.thread(name = "castapp-find") {
            val list = runCatching { Discovery.find() }.getOrDefault(emptyList())
            runOnUiThread {
                if (isFinishing || isDestroyed) return@runOnUiThread
                findBtn.isEnabled = true
                when {
                    list.isEmpty() -> status.text = "PC introuvable. Vérifie : CastApp ouvert sur le PC, même Wi-Fi ou partage de connexion actif, " +
                        "puis sur le PC « Connecter un appareil » → « Vérifier ce PC » (pare-feu)."
                    list.size == 1 -> confirmPc(list[0])
                    else -> AlertDialog.Builder(this).setTitle("Quel PC ?")
                        .setItems(list.map { "${it.name} · code ${it.code}" }.toTypedArray()) { _, i -> confirmPc(list[i]) }.show()
                }
            }
        }
    }

    private fun confirmPc(pc: Discovery.Pc) {
        AlertDialog.Builder(this).setTitle("Connecter à ${pc.name} ?")
            .setMessage("Code : ${pc.code}\n\nLe PC va afficher ce même code : clique « Autoriser » sur le PC seulement s'il est identique.")
            .setNegativeButton("Annuler") { _, _ -> status.text = "Annulé." }
            .setPositiveButton("Connecter") { _, _ ->
                setPairing(Pairing(listOf(Host(pc.host, null)), pc.port, pc.fingerprint, ""))
                refresh()
                startShare() // lance directement le partage
            }.show()
    }

    private fun saveManual() {
        val ip = ipField.text.toString().trim()
        val p = Pairing.of(ip, link.code, null, codeField.text.toString(), pinField.text.toString().trim())
        if (p == null) { status.text = "Saisie invalide : vérifie l'adresse, le code de sécurité (64 caractères) et le PIN."; return }
        setPairing(p); status.text = "Enregistré."; refresh()
    }

    // ---------------------------------------------------------------- partage
    private fun startShare(askPermissions: Boolean = true) {
        val p = pairing ?: run { status.text = "Appaire d'abord le téléphone (étape 2)."; return }
        val hosts = p.hostsFor(link)
        if (hosts.isEmpty()) { status.text = "Aucune adresse ${link.label} connue : prépare la liaison puis rescanne le QR."; return }
        if (askPermissions) {
            val missing = mutableListOf<String>()
            if (Build.VERSION.SDK_INT >= 33) missing.add(Manifest.permission.POST_NOTIFICATIONS)
            if (Build.VERSION.SDK_INT >= 29) missing.add(Manifest.permission.RECORD_AUDIO) // son du telephone
            missing.removeAll { checkSelfPermission(it) == PackageManager.PERMISSION_GRANTED }
            if (missing.isNotEmpty()) { requestPermissions(missing.toTypedArray(), REQ_PERMS); return }
        }
        val mpm = getSystemService(Context.MEDIA_PROJECTION_SERVICE) as MediaProjectionManager
        startActivityForResult(mpm.createScreenCaptureIntent(), REQ_CAPTURE)
    }

    override fun onRequestPermissionsResult(requestCode: Int, permissions: Array<out String>, grantResults: IntArray) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        // refus = on partage quand meme (sans le son si le micro est refuse)
        if (requestCode == REQ_PERMS) startShare(askPermissions = false)
    }

    @Deprecated("Deprecated in Java")
    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        super.onActivityResult(requestCode, resultCode, data)
        IntentIntegrator.parseActivityResult(requestCode, resultCode, data)?.let { r ->
            if (r.contents == null) return
            val p = Pairing.parse(r.contents)
            if (p == null) { pairState.text = "Ce QR code n'est pas un QR CastApp."; return }
            setPairing(p); status.text = "Appairé. Appuie sur « Démarrer le partage »."; refresh()
            return
        }
        if (requestCode != REQ_CAPTURE) return
        if (resultCode != RESULT_OK || data == null) { status.text = "Capture refusée sur le téléphone."; return }
        val p = pairing ?: return
        val i = Intent(this, CastService::class.java)
            .putExtra("resultCode", resultCode).putExtra("data", data)
            .putExtra("hosts", p.hostsFor(link).joinToString(",")).putExtra("port", p.port)
            .putExtra("fp", p.fingerprint).putExtra("pin", p.pin).putExtra("link", link.label)
        // le service doit passer en foreground AVANT getMediaProjection (Android 14)
        if (Build.VERSION.SDK_INT >= 26) startForegroundService(i) else startService(i)
        status.text = "Connexion par ${link.label}… Accepte l'appareil sur le PC (30 s)."
    }

    companion object { const val REQ_CAPTURE = 42; const val REQ_PERMS = 43 }
}
