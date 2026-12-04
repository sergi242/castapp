import ReplayKit
import CoreMedia

/// Extension "Broadcast Upload" : recoit les images de l'ecran, les encode en H.264 et les envoie
/// au PC en WSS avec certificat epingle. Meme protocole que Android (voir hub/src/protocol.js).
class SampleHandler: RPBroadcastSampleHandler {
    private var pairing: Pairing?
    private var ws: PinnedWebSocket?
    private let encoder = H264Encoder()
    private var hostIndex = 0
    private var accepted = false
    private var lastRotation = -1
    private var lowBandwidth = false
    private var audioFormat = ""
    private let queue = DispatchQueue(label: "castapp.send")

    override func broadcastStarted(withSetupInfo setupInfo: [String: NSObject]?) {
        guard let p = Pairing.load() else {
            finishBroadcastWithError(NSError(domain: "CastApp", code: 1, userInfo: [NSLocalizedDescriptionKey: "Aucun appairage : ouvre CastApp et scanne le QR du PC."]))
            return
        }
        pairing = p
        encoder.onConfig = { [weak self] d in self?.ws?.sendBinary(Data([1]) + d, droppable: false) }
        encoder.onFrame = { [weak self] d, key in self?.ws?.sendBinary(Data([key ? 2 : 0]) + d, droppable: !key) }
        connect()
    }

    /// Essaie chaque adresse candidate jusqu'a trouver le PC.
    private func connect() {
        guard let p = pairing else { return }
        guard hostIndex < p.hosts.count else {
            finishBroadcastWithError(NSError(domain: "CastApp", code: 2, userInfo: [NSLocalizedDescriptionKey: "PC introuvable ou certificat different."]))
            return
        }
        let sock = PinnedWebSocket(fingerprint: p.fingerprint)
        ws = sock
        sock.onText = { [weak self] text in self?.handle(text) }
        sock.onClose = { [weak self] in
            guard let self = self else { return }
            if self.accepted { self.finishBroadcastWithError(NSError(domain: "CastApp", code: 3, userInfo: [NSLocalizedDescriptionKey: "Connexion perdue"])) }
            else { self.hostIndex += 1; self.connect() }
        }
        sock.connect(host: p.hosts[hostIndex], port: p.port)
        let hello: [String: Any] = ["type": "hello", "name": UIDevice.current.name, "platform": "ios",
                                    "width": Int(UIScreen.main.nativeBounds.width), "height": Int(UIScreen.main.nativeBounds.height), "pin": p.pin]
        if let d = try? JSONSerialization.data(withJSONObject: hello), let s = String(data: d, encoding: .utf8) { sock.sendText(s) }
    }

    private func handle(_ text: String) {
        guard let o = try? JSONSerialization.jsonObject(with: Data(text.utf8)) as? [String: Any], let t = o["type"] as? String else { return }
        switch t {
        case "accepted":
            if let pr = o["profile"] as? [String: Any] {
                encoder.configure(maxSize: (pr["maxSize"] as? Int) ?? 1280, bitrate: (pr["bitrate"] as? Int) ?? 4_000_000, fps: (pr["fps"] as? Int) ?? 30)
            }
            lowBandwidth = (o["transport"] as? String) == "bluetooth"
            audioFormat = ""
            accepted = true; encoder.requestKeyFrame()
        case "keyframe": encoder.requestKeyFrame()
        case "rejected":
            finishBroadcastWithError(NSError(domain: "CastApp", code: 4, userInfo: [NSLocalizedDescriptionKey: (o["reason"] as? String) ?? "Refuse"]))
        default: break
        }
    }

    override func processSampleBuffer(_ sampleBuffer: CMSampleBuffer, with sampleBufferType: RPSampleBufferType) {
        if sampleBufferType == .audioApp { if accepted { sendAudio(sampleBuffer) }; return }
        guard sampleBufferType == .video, accepted, let pb = CMSampleBufferGetImageBuffer(sampleBuffer) else { return }
        // orientation de l'appareil : envoyee a part, le dashboard fait la rotation
        if let n = CMGetAttachment(sampleBuffer, key: RPVideoSampleOrientationKey as CFString, attachmentModeOut: nil) as? NSNumber {
            let deg: Int
            switch n.uint32Value { case 3: deg = 180; case 6: deg = 90; case 8: deg = 270; default: deg = 0 }
            if deg != lastRotation {
                lastRotation = deg
                ws?.sendText("{\"type\":\"rotation\",\"degrees\":\(deg)}")
            }
        }
        encoder.encode(pb, pts: CMSampleBufferGetPresentationTimeStamp(sampleBuffer))
    }

    /// Son des apps vers le PC (le micro, .audioMic, n'est jamais envoye).
    private func sendAudio(_ sampleBuffer: CMSampleBuffer) {
        guard let p = AudioPacker.pack(sampleBuffer, lowBandwidth: lowBandwidth) else { return }
        let format = "\(p.sampleRate)x\(p.channels)"
        if format != audioFormat {
            audioFormat = format
            ws?.sendText("{\"type\":\"audio-config\",\"codec\":\"pcm-s16le\",\"sampleRate\":\(p.sampleRate),\"channels\":\(p.channels)}")
        }
        ws?.sendBinary(Data([4]) + p.data, droppable: true)
    }

    override func broadcastFinished() { encoder.stop(); ws?.close() }
}
