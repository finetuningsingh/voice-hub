import Foundation
import Security

/// What the QR code on the Mac contains.
struct Pairing: Codable, Equatable {
    var hosts: [String]
    let port: Int
    let token: String
    /// SHA-256 of the Mac's certificate, base64url without padding.
    let fingerprint: String

    init?(link: URL) {
        guard link.scheme == "voicehub", link.host() == "pair",
              let items = URLComponents(url: link, resolvingAgainstBaseURL: false)?.queryItems else { return nil }
        func value(_ name: String) -> String? { items.first { $0.name == name }?.value }
        guard let hosts = value("h")?.split(separator: ",").map(String.init), !hosts.isEmpty,
              let port = value("p").flatMap(Int.init), (1...65535).contains(port),
              let token = value("t"), !token.isEmpty,
              let fingerprint = value("f"), fingerprint.count == 43, // a SHA-256
              hosts.allSatisfy({ Self.address($0, port) != nil }) else { return nil }
        self.hosts = hosts
        self.port = port
        self.token = token
        self.fingerprint = fingerprint
    }

    static func address(_ host: String, _ port: Int) -> URL? {
        var parts = URLComponents()
        parts.scheme = "wss"
        parts.host = host
        parts.port = port
        parts.path = "/"
        return parts.url
    }

    // MARK: Keychain

    private static let query: [CFString: Any] = [
        kSecClass: kSecClassGenericPassword, kSecAttrService: "voice-hub", kSecAttrAccount: "pairing",
    ]

    static func load() -> Pairing? {
        var result: CFTypeRef?
        let status = SecItemCopyMatching(query.merging([kSecReturnData: true]) { $1 } as CFDictionary, &result)
        guard status == errSecSuccess, let data = result as? Data else { return nil }
        return try? JSONDecoder().decode(Pairing.self, from: data)
    }

    func save() {
        guard let data = try? JSONEncoder().encode(self) else { return }
        let values: [CFString: Any] = [
            kSecValueData: data, kSecAttrAccessible: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
        ]
        if SecItemUpdate(Self.query as CFDictionary, values as CFDictionary) == errSecItemNotFound {
            SecItemAdd(Self.query.merging(values) { $1 } as CFDictionary, nil)
        }
    }

    static func forget() { SecItemDelete(query as CFDictionary) }
}
