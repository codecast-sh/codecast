// A server's client identity: the .p12 the person picked, kept in the app's own
// keychain, and the code that opens and describes it.
//
// What is kept is the file's bytes and the passphrase that opens it, in one
// keychain item per server (the account is the server's key, as the access
// headers' is), readable after the first unlock and never restored onto another
// device. The item also holds the origin it was imported for, and every read
// (describe, arm, a check) names the origin it is for: an item that holds
// another origin, or none, is not that server's and is never opened, so two
// servers whose keys happen to be the same cannot read each other's identity. They are opened with SecPKCS12Import, which on iOS keeps the identity
// in memory only, so nothing of it is left in the keychain's key or certificate
// classes for another server, or another app of this team, to find. Neither the
// passphrase nor the key ever leaves this file: not into an error, a log or what
// JS gets back (the subject, the issuer and the dates of the certificate).

import Foundation
import Security

struct CertInfo: Codable, Equatable {
    var subject: String
    var issuer: String
    var notBefore: Double
    var notAfter: Double

    var dictionary: [String: Any] {
        ["subject": subject, "issuer": issuer, "notBefore": notBefore, "notAfter": notAfter]
    }
}

/// An import the person must be told about, by the code JS maps to a sentence.
struct ClientCertError: Error {
    let code: String

    static let wrongPassphrase = ClientCertError(code: "ERR_WRONG_PASSPHRASE")
    static let notP12 = ClientCertError(code: "ERR_NOT_P12")
    static let noKey = ClientCertError(code: "ERR_NO_KEY")
    static let noCert = ClientCertError(code: "ERR_NO_CERT")
    static let unsupported = ClientCertError(code: "ERR_UNSUPPORTED_P12")
    static let unreadable = ClientCertError(code: "ERR_UNREADABLE")
    static let keychain = ClientCertError(code: "ERR_KEYCHAIN")
    static let locked = ClientCertError(code: "ERR_KEYCHAIN_LOCKED")
    /// A check the server refused for want of a certificate, or for the one sent.
    static let certRequired = ClientCertError(code: "ERR_CERT_REQUIRED")
    static let certRejected = ClientCertError(code: "ERR_CERT_REJECTED")
    static let network = ClientCertError(code: "ERR_NETWORK")
}

/// An opened identity, with what it takes to keep it.
struct OpenedIdentity {
    let identity: SecIdentity
    /// The certificates after the leaf, in the file's order.
    let chain: [SecCertificate]
    let info: CertInfo
    let file: Data
    let passphrase: String
}

private struct StoredIdentity: Codable {
    var v: Int
    /// The origin this identity was kept for (ClientCertOrigin form). An item
    /// without one is from no shipped build and is refused.
    var origin: String?
    var p12: Data
    var passphrase: String
    var info: CertInfo
}

/// The keychain calls the store makes, so a test can stand in for the keychain.
struct ClientCertBacking {
    var copy: (String) -> (OSStatus, Data?)
    var update: (String, Data) -> OSStatus
    var add: (String, Data) -> OSStatus
    var delete: (String) -> OSStatus

    /// Readable on a locked phone after its first unlock (as the server's
    /// address is), and never restored from a backup onto another device.
    static let system = ClientCertBacking(
        copy: { key in
            var q = ClientCertStore.query(key)
            q[kSecReturnData as String] = true
            q[kSecMatchLimit as String] = kSecMatchLimitOne
            var out: CFTypeRef?
            let status = SecItemCopyMatching(q as CFDictionary, &out)
            return (status, out as? Data)
        },
        update: { key, data in
            let attributes: [String: Any] = [
                kSecValueData as String: data,
                kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
            ]
            return SecItemUpdate(ClientCertStore.query(key) as CFDictionary, attributes as CFDictionary)
        },
        add: { key, data in
            var add = ClientCertStore.query(key)
            add[kSecValueData as String] = data
            add[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
            return SecItemAdd(add as CFDictionary, nil)
        },
        delete: { key in SecItemDelete(ClientCertStore.query(key) as CFDictionary) }
    )
}

enum ClientCertStore {
    static let service = "sh.codecast.client-cert"
    /// The keychain in use; a test replaces it.
    static var backing = ClientCertBacking.system
    /// What opens a kept file; a test replaces it to see whether it was asked.
    static var opener: (Data, String) throws -> OpenedIdentity = { try open(file: $0, passphrase: $1) }
    /// A .p12 of a person is a few KB; anything this large is not one.
    static let maxFileBytes = 256 * 1024

    // MARK: - opening

    /// Opens `file` with `passphrase` into memory. Throws the refusal to show.
    static func open(file: Data, passphrase: String) throws -> OpenedIdentity {
        guard file.count <= maxFileBytes, !file.isEmpty else { throw ClientCertError.notP12 }
        var (status, items) = importItems(file, passphrase)
        // A file made with no passphrase at all is opened with none, not with "".
        if status == errSecAuthFailed, passphrase.isEmpty {
            (status, items) = importItems(file, nil)
        }
        switch status {
        case errSecSuccess:
            break
        default:
            // iOS reports a SHA-256 MAC as a bad passphrase and AES (PBES2) content
            // as a bad file, so look at the file before blaming the person.
            switch ClientCertDER.p12Shape(file) {
            case .notPfx: throw ClientCertError.notP12
            case .needsNewerEncryption: throw ClientCertError.unsupported
            case .readable: throw status == errSecAuthFailed ? ClientCertError.wrongPassphrase : ClientCertError.notP12
            }
        }
        // iOS 17 returns no item at all for a file that holds a certificate and no
        // key, so an empty result is a file without a key.
        guard let item = items?.first else { throw ClientCertError.noKey }
        let chain = (item[kSecImportItemCertChain as String] as? [SecCertificate]) ?? []
        guard let identityRef = item[kSecImportItemIdentity as String] else {
            // iOS lists no chain for a file without a key, so this is what a
            // certificate-only file looks like.
            throw ClientCertError.noKey
        }
        let identity = identityRef as! SecIdentity
        var leaf: SecCertificate?
        SecIdentityCopyCertificate(identity, &leaf)
        guard let leaf else { throw ClientCertError.noCert }
        var key: SecKey?
        SecIdentityCopyPrivateKey(identity, &key)
        guard key != nil else { throw ClientCertError.noKey }
        let rest = chain.filter { CFEqual($0, leaf) == false }
        return OpenedIdentity(identity: identity, chain: rest, info: describe(leaf), file: file, passphrase: passphrase)
    }

    private static func importItems(_ file: Data, _ passphrase: String?) -> (OSStatus, [[String: Any]]?) {
        var options: [String: Any] = [:]
        if let passphrase { options[kSecImportExportPassphrase as String] = passphrase }
        if #available(iOS 18.0, *) { options[kSecImportToMemoryOnly as String] = true }
        var items: CFArray?
        let status = SecPKCS12Import(file as CFData, options as CFDictionary, &items)
        return (status, items as? [[String: Any]])
    }

    static func describe(_ certificate: SecCertificate) -> CertInfo {
        let der = SecCertificateCopyData(certificate) as Data
        let parsed = ClientCertDER.parse(der)
        let summary = (SecCertificateCopySubjectSummary(certificate) as String?) ?? ""
        return CertInfo(
            subject: parsed?.subject ?? (summary.isEmpty ? "Certificate" : summary),
            issuer: parsed?.issuer ?? "",
            notBefore: (parsed?.notBefore.timeIntervalSince1970 ?? 0) * 1000,
            notAfter: (parsed?.notAfter.timeIntervalSince1970 ?? 0) * 1000
        )
    }

    // MARK: - keeping

    fileprivate static func query(_ key: String) -> [String: Any] {
        [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: key,
        ]
    }

    /// Replaces what `key` holds with `opened`, kept for `origin`, in place: an
    /// item that is there is updated, and one that is not is added, so a write
    /// that fails leaves what was there. An origin that is not an https origin
    /// keeps nothing.
    static func keep(_ opened: OpenedIdentity, as key: String, origin: String) throws {
        try keep(file: opened.file, passphrase: opened.passphrase, info: opened.info, as: key, origin: origin)
    }

    static func keep(file: Data, passphrase: String, info: CertInfo, as key: String, origin: String) throws {
        guard let origin = ClientCertOrigin.normalized(origin) else { throw ClientCertError.keychain }
        let stored = StoredIdentity(v: 2, origin: origin, p12: file, passphrase: passphrase, info: info)
        guard let data = try? JSONEncoder().encode(stored) else { throw ClientCertError.keychain }
        let updated = backing.update(key, data)
        if updated == errSecSuccess { return }
        guard updated == errSecItemNotFound else { throw ClientCertError.keychain }
        guard backing.add(key, data) == errSecSuccess else { throw ClientCertError.keychain }
    }

    /// What the keychain answered for `key` asked for `origin`: the item, no
    /// item (also an item of another origin, or of none, or one this build
    /// cannot decode), or "cannot be read now" (locked since a reboot, say),
    /// which is not the same as none.
    private enum Read {
        case found(StoredIdentity)
        case none
        case unavailable
    }

    private static func read(_ key: String, origin: String) -> Read {
        guard let wanted = ClientCertOrigin.normalized(origin) else { return .none }
        let (status, out) = backing.copy(key)
        if status == errSecItemNotFound { return .none }
        guard status == errSecSuccess else { return .unavailable }
        // An item this build cannot decode will never open: no identity.
        guard let data = out, let item = try? JSONDecoder().decode(StoredIdentity.self, from: data) else { return .none }
        // Another server's identity, or one that says nobody's, is not this one's.
        guard item.origin == wanted else { return .none }
        return .found(item)
    }

    enum InfoResult {
        case info(CertInfo)
        case none
        case unavailable
    }

    /// What `key` holds for `origin`, without opening the file.
    static func info(of key: String, origin: String) -> InfoResult {
        switch read(key, origin: origin) {
        case .found(let item): return .info(item.info)
        case .none: return .none
        case .unavailable: return .unavailable
        }
    }

    enum LoadResult {
        case loaded(OpenedIdentity)
        case none
        case unavailable
    }

    /// The identity `key` holds for `origin`, opened. `.none` is final (no item,
    /// one for another origin, or one that does not open); `.unavailable` says
    /// the keychain cannot be read yet.
    static func load(_ key: String, origin: String) -> LoadResult {
        switch read(key, origin: origin) {
        case .found(let item):
            guard let opened = try? opener(item.p12, item.passphrase) else { return .none }
            return .loaded(opened)
        case .none: return .none
        case .unavailable: return .unavailable
        }
    }

    /// Forgets the identity kept for `key` for `origin`. An item that holds another
    /// origin is another server's and stays. Nothing to delete is fine, a keychain
    /// that refuses is not: the caller must not go on as if it were gone.
    static func remove(_ key: String, origin: String) throws {
        guard let wanted = ClientCertOrigin.normalized(origin) else { return }
        let (found, out) = backing.copy(key)
        if found == errSecSuccess, let data = out, let item = try? JSONDecoder().decode(StoredIdentity.self, from: data), let held = item.origin, held != wanted {
            return
        }
        let status = backing.delete(key)
        switch status {
        case errSecSuccess, errSecItemNotFound: return
        case errSecInteractionNotAllowed, errSecAuthFailed: throw ClientCertError.locked
        default: throw ClientCertError.keychain
        }
    }
}
