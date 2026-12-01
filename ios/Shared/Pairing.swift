import Foundation

/// Donnees d'appairage partagees entre l'app et l'extension de diffusion (App Group).
struct Pairing: Codable, Equatable {
    var hosts: [String]
    var port: Int
    var fingerprint: String   // SHA-256 hex du certificat du PC
    var pin: String

    /// App Group commun a l'app et a l'extension : lu dans Info.plist (group.<bundle id>, voir project.yml).
    static let appGroup = (Bundle.main.object(forInfoDictionaryKey: "CastAppGroup") as? String) ?? "group.app.castapp"
    private static let key = "pairing"

    /// castapp://pair?h=ip1,ip2&p=8765&fp=<hex64>&pin=123456
    init?(url: URL) {
        guard url.scheme == "castapp", url.host == "pair",
              let items = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems else { return nil }
        func q(_ n: String) -> String? { items.first { $0.name == n }?.value }
        guard let h = q("h"), let fp = q("fp")?.lowercased(), let pin = q("pin"),
              fp.range(of: "^[0-9a-f]{64}$", options: .regularExpression) != nil else { return nil }
        let hosts = h.split(separator: ",").map { $0.trimmingCharacters(in: .whitespaces) }.filter { !$0.isEmpty }
        if hosts.isEmpty { return nil }
        self.hosts = hosts; self.port = Int(q("p") ?? "") ?? 8765; self.fingerprint = fp; self.pin = pin
    }

    init(hosts: [String], port: Int, fingerprint: String, pin: String) {
        self.hosts = hosts; self.port = port; self.fingerprint = fingerprint; self.pin = pin
    }

    func save() {
        if let d = try? JSONEncoder().encode(self) { UserDefaults(suiteName: Pairing.appGroup)?.set(d, forKey: Pairing.key) }
    }
    static func load() -> Pairing? {
        guard let d = UserDefaults(suiteName: appGroup)?.data(forKey: key) else { return nil }
        return try? JSONDecoder().decode(Pairing.self, from: d)
    }
}
