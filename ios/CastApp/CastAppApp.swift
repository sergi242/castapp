import SwiftUI
import ReplayKit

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
    @State private var status = "Scanne le QR code du PC avec l'appareil photo."

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text("CastApp").font(.largeTitle).bold()
            Text(status).foregroundColor(.secondary)
            TextField("Adresses du PC (192.168.1.20,10.0.0.5)", text: $hosts).textFieldStyle(.roundedBorder).autocapitalization(.none)
            TextField("Empreinte du certificat (64 hex)", text: $fingerprint).textFieldStyle(.roundedBorder).autocapitalization(.none).disableAutocorrection(true)
            TextField("PIN", text: $pin).textFieldStyle(.roundedBorder).keyboardType(.numberPad)
            Button("Enregistrer l'appairage") { savePairing() }.buttonStyle(.borderedProminent)
            Divider()
            Text("Ensuite, appuie ci-dessous puis « Démarrer la diffusion ».").font(.footnote)
            BroadcastPicker().frame(width: 64, height: 64)
            Spacer()
        }
        .padding()
        .onAppear(perform: loadPairing)
        .onOpenURL { url in
            if let p = Pairing(url: url) {
                p.save(); apply(p); status = "Appairage reçu ✓ Lance la diffusion."
            }
        }
    }

    private func apply(_ p: Pairing) { hosts = p.hosts.joined(separator: ","); fingerprint = p.fingerprint; pin = p.pin; port = p.port }
    private func loadPairing() { if let p = Pairing.load() { apply(p) } }
    private func savePairing() {
        let h = hosts.split(separator: ",").map { $0.trimmingCharacters(in: .whitespaces) }.filter { !$0.isEmpty }
        let fp = fingerprint.lowercased()
        guard !h.isEmpty, fp.range(of: "^[0-9a-f]{64}$", options: .regularExpression) != nil else { status = "Adresse ou empreinte invalide"; return }
        Pairing(hosts: h, port: port, fingerprint: fp, pin: pin).save()
        status = "Appairage enregistré ✓"
    }
}

/// Bouton systeme qui ouvre la feuille de diffusion, preselectionnee sur notre extension.
struct BroadcastPicker: UIViewRepresentable {
    func makeUIView(context: Context) -> RPSystemBroadcastPickerView {
        let v = RPSystemBroadcastPickerView(frame: CGRect(x: 0, y: 0, width: 64, height: 64))
        v.preferredExtension = "app.castapp.ios.broadcast"
        v.showsMicrophoneButton = false
        return v
    }
    func updateUIView(_ uiView: RPSystemBroadcastPickerView, context: Context) {}
}
