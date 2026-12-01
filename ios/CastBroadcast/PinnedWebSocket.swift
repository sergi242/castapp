import Foundation
import CryptoKit
import Security

/// WebSocket TLS qui n'accepte QUE le certificat dont l'empreinte SHA-256 est epinglee (certificat auto-signe du PC).
final class PinnedWebSocket: NSObject, URLSessionDelegate, URLSessionWebSocketDelegate {
    private let fingerprint: String
    private var session: URLSession!
    private var task: URLSessionWebSocketTask?
    var onText: ((String) -> Void)?
    var onClose: (() -> Void)?
    private(set) var pendingBytes = 0
    private let lock = NSLock()
    private var opened = false

    init(fingerprint: String) {
        self.fingerprint = fingerprint
        super.init()
        let cfg = URLSessionConfiguration.ephemeral
        cfg.timeoutIntervalForRequest = 60   // attente de donnees entrantes ; le ping (20 s) l'entretient
        session = URLSession(configuration: cfg, delegate: self, delegateQueue: nil)
    }

    func connect(host: String, port: Int) {
        guard let url = URL(string: "wss://\(host):\(port)/ingest") else { onClose?(); return }
        task = session.webSocketTask(with: url)
        task?.resume()
        receive()
        // adresse injoignable : on abandonne vite pour essayer la suivante
        DispatchQueue.global().asyncAfter(deadline: .now() + 5) { [weak self] in
            guard let self = self else { return }
            self.lock.lock(); let ok = self.opened; self.lock.unlock()
            if !ok { self.task?.cancel(with: .goingAway, reason: nil) }
        }
    }

    func urlSession(_ session: URLSession, webSocketTask: URLSessionWebSocketTask, didOpenWithProtocol protocol: String?) {
        lock.lock(); opened = true; lock.unlock()
        schedulePing()
    }

    /// Le PC n'envoie presque rien apres "accepted" : un ping toutes les 20 s garde la connexion
    /// vivante (le pong compte comme donnee recue) et detecte un PC disparu.
    private func schedulePing() {
        DispatchQueue.global().asyncAfter(deadline: .now() + 20) { [weak self] in
            guard let self = self, let t = self.task, t.state == .running else { return }
            t.sendPing { [weak self] err in
                if err != nil { self?.task?.cancel(with: .goingAway, reason: nil) } else { self?.schedulePing() }
            }
        }
    }

    func sendText(_ s: String) { task?.send(.string(s)) { _ in } }

    func sendBinary(_ d: Data, droppable: Bool) {
        lock.lock(); let backlog = pendingBytes; lock.unlock()
        if droppable && backlog > 2_000_000 { return }   // reseau lent : on saute les images non-cle
        lock.lock(); pendingBytes += d.count; lock.unlock()
        task?.send(.data(d)) { [weak self] _ in
            guard let self = self else { return }
            self.lock.lock(); self.pendingBytes -= d.count; self.lock.unlock()
        }
    }

    func close() { task?.cancel(with: .normalClosure, reason: nil); session.invalidateAndCancel() }

    private func receive() {
        task?.receive { [weak self] result in
            guard let self = self else { return }
            switch result {
            case .failure: self.onClose?()
            case .success(let msg):
                if case .string(let s) = msg { self.onText?(s) }
                self.receive()
            }
        }
    }

    // Epinglage : on compare l'empreinte du certificat feuille, pas la chaine systeme.
    func urlSession(_ session: URLSession, didReceive challenge: URLAuthenticationChallenge,
                    completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void) {
        guard challenge.protectionSpace.authenticationMethod == NSURLAuthenticationMethodServerTrust,
              let trust = challenge.protectionSpace.serverTrust,
              let chain = SecTrustCopyCertificateChain(trust) as? [SecCertificate],
              let leaf = chain.first else {
            completionHandler(.cancelAuthenticationChallenge, nil); return
        }
        let der = SecCertificateCopyData(leaf) as Data
        let hex = SHA256.hash(data: der).map { String(format: "%02x", $0) }.joined()
        if hex == fingerprint { completionHandler(.useCredential, URLCredential(trust: trust)) }
        else { completionHandler(.cancelAuthenticationChallenge, nil) }
    }
}
