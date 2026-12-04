import SwiftUI
import ReplayKit
import Network

@main
struct CastAppApp: App {
    var body: some Scene {
        WindowGroup { ContentView() }
    }
}

struct ContentView: View {
    @State private var hosts = ""
    @State private var fingerprint = ""
    @State private var pin = ""
    @State private var port = 8765
    @State private var status = "Touche « Trouver le PC » (CastApp doit être ouvert sur le PC)."
    @State private var searching = false
    @State private var found: [Discovery.PC] = []

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text("CastApp").font(.largeTitle).bold()
            Text(status).foregroundColor(.secondary)
            Button(searching ? "Recherche…" : "Trouver le PC") { findPc() }.buttonStyle(.borderedProminent).disabled(searching)
            ForEach(found) { pc in
                Button("Connecter à \(pc.name) · code \(pc.code)") { connect(pc) }.buttonStyle(.bordered)
            }
            TextField("Adresses du PC (192.168.1.20,10.0.0.5)", text: $hosts).textFieldStyle(.roundedBorder).autocapitalization(.none)
            TextField("Empreinte du certificat (64 hex)", text: $fingerprint).textFieldStyle(.roundedBorder).autocapitalization(.none).disableAutocorrection(true)
            TextField("PIN", text: $pin).textFieldStyle(.roundedBorder).keyboardType(.numberPad)
            Button("Enregistrer l'appairage") { savePairing() }.buttonStyle(.borderedProminent)
            Divider()
            Text("Ensuite, appuie ci-dessous puis « Démarrer la diffusion ».").font(.footnote)
            BroadcastPicker().frame(width: 64, height: 64)
            Divider()
            DisclosureGroup("Liaisons possibles") {
                VStack(alignment: .leading, spacing: 6) {
                    Text("• Wi-Fi : iPhone et PC sur le même réseau.")
                    Text("• USB : câble + Réglages › Partage de connexion activé, puis « Trouver le PC ». Sur le PC, l'app « Appareils Apple » doit être installée (CastApp le vérifie : « Vérifier ce PC »).")
                    Text("• Bluetooth : Partage de connexion activé, iPhone associé au PC, puis sur le PC : Se connecter via › Point d'accès. Qualité réduite.")
                }.font(.footnote).foregroundColor(.secondary)
            }
            Spacer()
        }
        .padding()
        .onAppear(perform: loadPairing)
        .onOpenURL { url in
            if let p = Pairing(url: url) {
                p.save(); apply(p); requestLocalNetwork(p); status = "Appairage reçu ✓ Lance la diffusion."
            }
        }
    }

    private func findPc() {
        searching = true; found = []; status = "Recherche du PC…"
        DispatchQueue.global(qos: .userInitiated).async {
            let list = Discovery.find()
            DispatchQueue.main.async {
                searching = false; found = list
                status = list.isEmpty
                    ? "PC introuvable. Autorise « Réseau local » si iOS le demande, puis réessaie. CastApp doit être ouvert sur le PC."
                    : "Vérifie le code, puis touche « Connecter »."
            }
        }
    }
    private func connect(_ pc: Discovery.PC) {
        let p = Pairing(hosts: [pc.host], port: pc.port, fingerprint: pc.fingerprint, pin: "")
        p.save(); apply(p); requestLocalNetwork(p); found = []
        status = "Lance la diffusion avec le bouton ci-dessous, puis clique « Autoriser » sur le PC (code \(pc.code))."
    }

    private func apply(_ p: Pairing) { hosts = p.hosts.joined(separator: ","); fingerprint = p.fingerprint; pin = p.pin; port = p.port }
    private func loadPairing() { if let p = Pairing.load() { apply(p) } }
    private func savePairing() {
        let h = hosts.split(separator: ",").map { $0.trimmingCharacters(in: .whitespaces) }.filter { !$0.isEmpty }
        let fp = fingerprint.lowercased()
        guard !h.isEmpty, fp.range(of: "^[0-9a-f]{64}$", options: .regularExpression) != nil else { status = "Adresse ou empreinte invalide"; return }
        let p = Pairing(hosts: h, port: port, fingerprint: fp, pin: pin)
        p.save(); requestLocalNetwork(p)
        status = "Appairage enregistré ✓"
    }
}

/// iOS 14+ : l'autorisation « reseau local » est demandee par l'app, pas par l'extension.
/// Simple ouverture TCP vers le PC (sans TLS ni PIN) pour declencher la demande avant la diffusion.
func requestLocalNetwork(_ p: Pairing) {
    for h in p.hosts {
        guard let port = NWEndpoint.Port(rawValue: UInt16(clamping: p.port)) else { continue }
        let c = NWConnection(host: NWEndpoint.Host(h), port: port, using: .tcp)
        c.stateUpdateHandler = { st in
            switch st { case .ready, .failed, .cancelled: c.cancel(); default: break }
        }
        c.start(queue: .global())
        DispatchQueue.global().asyncAfter(deadline: .now() + 3) { c.cancel() }
    }
}

/// Bouton systeme qui ouvre la feuille de diffusion, preselectionnee sur notre extension.
struct BroadcastPicker: UIViewRepresentable {
    func makeUIView(context: Context) -> RPSystemBroadcastPickerView {
        let v = RPSystemBroadcastPickerView(frame: CGRect(x: 0, y: 0, width: 64, height: 64))
        v.preferredExtension = (Bundle.main.bundleIdentifier ?? "app.castapp.ios") + ".broadcast"
        v.showsMicrophoneButton = false
        return v
    }
    func updateUIView(_ uiView: RPSystemBroadcastPickerView, context: Context) {}
}
