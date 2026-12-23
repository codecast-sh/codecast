// Which origins the phone presents a certificate to, and why a connection to
// one of them failed. The TLS hooks (ClientCertHooks) ask this state on every
// client certificate request, and it answers only for an origin it was armed
// for: https, the exact host and port. Anything else gets nothing.

import Foundation

enum ClientCertOrigin {
    /// scheme://host[:port] of an https (or wss) URL, lowercased, default port
    /// dropped, in the form lib/accessHeaders originOf gives; nil for any other
    /// scheme (a certificate is never offered over http).
    static func of(_ url: URL?) -> String? {
        guard let url, let scheme = url.scheme?.lowercased(), scheme == "https" || scheme == "wss",
              let host = url.host?.lowercased(), !host.isEmpty else { return nil }
        return format(host: host, port: url.port)
    }

    static func format(host: String, port: Int?) -> String {
        let shown = host.contains(":") && !host.hasPrefix("[") ? "[\(host)]" : host
        let tail = port.flatMap { $0 == 443 ? nil : ":\($0)" } ?? ""
        return "https://\(shown)\(tail)"
    }

    /// The origin JS names (originOf maps wss to https), validated the same way.
    static func normalized(_ text: String) -> String? {
        guard let url = URL(string: text), url.path.isEmpty || url.path == "/" else { return nil }
        return of(url)
    }
}

enum ClientCertRefusal: String {
    case required
    case rejected
}

final class ClientCertState {
    static let shared = ClientCertState()

    private let lock = NSLock()
    private var bootOrigin: String?
    private var bootKey: String?
    private var bootIdentity: OpenedIdentity?
    private var bootLoaded = false
    private var checks: [String: (identity: OpenedIdentity?, refs: Int)] = [:]
    private var refusal: (kind: ClientCertRefusal, at: Date)?
    /// Requests whose server asked for a certificate, and whether one was sent.
    private var asked: [Int: Bool] = [:]

    /// Arms the server this launch is on: its origin, and the keychain key of
    /// its identity (nil: none, but a refusal is still watched for). The
    /// identity is opened on the first request that needs it, not here.
    func arm(origin: String, key: String?) {
        lock.lock(); defer { lock.unlock() }
        bootOrigin = origin
        bootKey = key
        bootIdentity = nil
        bootLoaded = false
    }

    /// Watches no server of this launch: a reload of the JS keeps this process
    /// (and so this state), so a launch on a server without an identity must
    /// clear what the one before it armed.
    func disarm() {
        lock.lock(); defer { lock.unlock() }
        bootOrigin = nil
        bootKey = nil
        bootIdentity = nil
        bootLoaded = false
    }

    /// Arms an origin for a check (the sign-in form's, or a list refresh's), with
    /// the identity that check presents (or none). It replaces the boot server's
    /// identity for that origin only, until the check disarms it. Checks of
    /// different servers overlap; checks of one server share its entry.
    func armCheck(origin: String, identity: OpenedIdentity?) {
        lock.lock(); defer { lock.unlock() }
        checks[origin] = (identity, (checks[origin]?.refs ?? 0) + 1)
    }

    func disarmCheck(origin: String) {
        lock.lock(); defer { lock.unlock() }
        guard let held = checks[origin] else { return }
        if held.refs <= 1 { checks[origin] = nil } else { checks[origin] = (held.identity, held.refs - 1) }
    }

    /// Whether `origin` is watched at all, and the identity to present to it.
    func lookup(origin: String) -> (armed: Bool, identity: OpenedIdentity?) {
        lock.lock(); defer { lock.unlock() }
        if let check = checks[origin] { return (true, check.identity) }
        guard bootOrigin == origin else { return (false, nil) }
        if !bootLoaded {
            bootLoaded = true
            bootIdentity = bootKey.flatMap { ClientCertStore.load($0) }
        }
        return (true, bootIdentity)
    }

    // MARK: - why a connection failed

    /// Reads the reason a request to an armed origin failed, from the error
    /// iOS reported: the server asked for a certificate and none was sent, or it
    /// turned the one sent away. Anything else (offline, a timeout, an untrusted
    /// server) is not ours to name.
    func noteChallenge(task: Int, presented: Bool) {
        lock.lock(); defer { lock.unlock() }
        if asked.count > 64 { asked.removeAll() }
        asked[task] = presented
    }

    /// A request to `url` is over. When it failed, and its server had asked for a
    /// certificate on the way, that is the reason: a server that asks and then
    /// drops the connection (TLS 1.3 reports a refusal only after the handshake,
    /// as "connection lost") or fails the handshake has turned the client away.
    func taskFinished(url: URL?, task: Int, error: Error?) {
        lock.lock()
        let presented = asked.removeValue(forKey: task)
        lock.unlock()
        guard let error, let origin = ClientCertOrigin.of(url) else { return }
        let found = lookup(origin: origin)
        guard found.armed else { return }
        let ns = error as NSError
        guard ns.domain == NSURLErrorDomain else { return }
        let kind: ClientCertRefusal?
        switch ns.code {
        case NSURLErrorClientCertificateRequired: kind = .required
        case NSURLErrorClientCertificateRejected: kind = .rejected
        case NSURLErrorSecureConnectionFailed, NSURLErrorNetworkConnectionLost:
            if ns.code == NSURLErrorSecureConnectionFailed, ClientCertState.isCertificateAlert(ns) {
                kind = found.identity == nil ? .required : .rejected
            } else if let presented {
                kind = presented ? .rejected : .required
            } else {
                kind = nil
            }
        default: kind = nil
        }
        guard let kind else { return }
        lock.lock(); defer { lock.unlock() }
        refusal = (kind, Date())
    }

    /// A TLS alert about the client's certificate: the stream error of a failed
    /// secure connection says which. The peer's alerts (-9824 handshake failed,
    /// -9825 to -9829 bad, unsupported, revoked, expired or unknown certificate,
    /// -9831 unknown CA, -9832 access denied) and the request that went
    /// unanswered (-9842). The server's own certificate failing locally is not
    /// one of them.
    static func isCertificateAlert(_ error: NSError) -> Bool {
        let code = (error.userInfo["_kCFStreamErrorCodeKey"] as? NSNumber)?.intValue
            ?? (error.userInfo[NSUnderlyingErrorKey] as? NSError)?.code
        guard let code else { return false }
        return (-9832 ... -9824).contains(code) && code != -9830 || code == -9842
    }

    /// The last refusal, once: reading it clears it. One that is older than the
    /// request being asked about could be is not the answer.
    func takeRefusal() -> String? {
        lock.lock(); defer { lock.unlock() }
        defer { refusal = nil }
        guard let refusal, Date().timeIntervalSince(refusal.at) < 30 else { return nil }
        return refusal.kind.rawValue
    }
}
