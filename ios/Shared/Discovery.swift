import Foundation

/// "Trouver le PC" sans rien scanner (Wi-Fi, partage de connexion USB ou Bluetooth) : interrogation UDP
/// adresse par adresse des reseaux locaux de l'iPhone (pas besoin de l'autorisation multicast d'Apple).
/// Meme protocole que hub/src/discovery.js. La confiance vient du code compare a l'ecran + "Autoriser" sur le PC.
enum Discovery {
    struct PC: Identifiable, Equatable {
        let name: String, host: String
        let port: Int
        let fingerprint: String
        var id: String { fingerprint }
        var code: String { Discovery.verifyCode(fingerprint) }
    }

    /// identique a verifyCode() de hub/src/discovery.js (reference : "0a1b2c3d4e5f..." -> "0A1B 2C3D")
    static func verifyCode(_ fp: String) -> String {
        let s = String(fp.prefix(8)).uppercased()
        return "\(s.prefix(4)) \(s.dropFirst(4))"
    }

    /// adresses a interroger : sous-reseau (au plus /24) de chaque interface privee active
    private static func targets() -> [UInt32] {
        var out = Set<UInt32>()
        var list: UnsafeMutablePointer<ifaddrs>?
        guard getifaddrs(&list) == 0 else { return [] }
        defer { freeifaddrs(list) }
        var cur = list
        while let p = cur {
            cur = p.pointee.ifa_next
            let flags = Int32(p.pointee.ifa_flags)
            guard flags & IFF_UP != 0, flags & IFF_LOOPBACK == 0,
                  let sa = p.pointee.ifa_addr, sa.pointee.sa_family == UInt8(AF_INET), let nm = p.pointee.ifa_netmask else { continue }
            if String(cString: p.pointee.ifa_name).hasPrefix("pdp_ip") { continue } // donnees mobiles
            let ip = sa.withMemoryRebound(to: sockaddr_in.self, capacity: 1) { UInt32(bigEndian: $0.pointee.sin_addr.s_addr) }
            var mask = nm.withMemoryRebound(to: sockaddr_in.self, capacity: 1) { UInt32(bigEndian: $0.pointee.sin_addr.s_addr) }
            let isPrivate = ip >> 24 == 10 || ip >> 20 == 0xAC1 || ip >> 16 == 0xC0A8
            guard isPrivate else { continue }
            mask = max(mask, 0xFFFF_FF00)
            let base = ip & mask, count = ~mask
            guard count > 1 else { continue }
            for h in 1..<count where base + h != ip { out.insert(base + h) }
        }
        return Array(out)
    }

    /// Bloquant (~2,5 s) : a appeler hors du fil principal.
    static func find() -> [PC] {
        let fd = socket(AF_INET, SOCK_DGRAM, 0)
        guard fd >= 0 else { return [] }
        defer { close(fd) }
        var tv = timeval(tv_sec: 0, tv_usec: 200_000)
        setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &tv, socklen_t(MemoryLayout<timeval>.size))
        let ask = Array("CASTAPP_DISCOVER 1".utf8)
        let all = targets()
        for _ in 0..<2 {
            for ip in all {
                var addr = sockaddr_in()
                addr.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
                addr.sin_family = sa_family_t(AF_INET)
                addr.sin_port = UInt16(8767).bigEndian
                addr.sin_addr.s_addr = ip.bigEndian
                withUnsafePointer(to: &addr) { p in
                    p.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                        _ = sendto(fd, ask, ask.count, 0, $0, socklen_t(MemoryLayout<sockaddr_in>.size))
                    }
                }
            }
        }
        var found: [String: PC] = [:]
        let end = Date().addingTimeInterval(2.5)
        var buf = [UInt8](repeating: 0, count: 1024)
        while Date() < end {
            var from = sockaddr_in()
            var len = socklen_t(MemoryLayout<sockaddr_in>.size)
            let n = withUnsafeMutablePointer(to: &from) { p in
                p.withMemoryRebound(to: sockaddr.self, capacity: 1) { recvfrom(fd, &buf, buf.count, 0, $0, &len) }
            }
            guard n > 0,
                  let j = try? JSONSerialization.jsonObject(with: Data(buf[0..<n])) as? [String: Any],
                  (j["castapp"] as? Int) == 1,
                  let fp = j["fp"] as? String, fp.range(of: "^[0-9a-f]{64}$", options: .regularExpression) != nil,
                  let port = j["port"] as? Int else { continue }
            var text = [CChar](repeating: 0, count: Int(INET_ADDRSTRLEN))
            var a = from.sin_addr
            inet_ntop(AF_INET, &a, &text, socklen_t(INET_ADDRSTRLEN))
            found[fp] = PC(name: String(((j["name"] as? String) ?? "PC").prefix(60)), host: String(cString: text), port: port, fingerprint: fp)
        }
        return Array(found.values)
    }
}
