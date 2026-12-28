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

    /// A "connection lost" counts as a refusal only this soon after the same
    /// request's certificate request: a server that turns a client away under
    /// TLS 1.3 closes right after the handshake, while an app that was
    /// suspended, a server restart or a dead network comes much later.
    static let lostWindow: TimeInterval = 5
    /// A refusal that nothing asked for within this long is forgotten.
    static let refusalLife: TimeInterval = 30

    private let lock = NSLock()
    /// Bumped by every arm and disarm, so a keychain read that started before
    /// one is never remembered after it.
    private var generation = 0
    private var bootOrigin: String?
    private var bootKey: String?
    private var bootIdentity: OpenedIdentity?
    private var bootLoaded = false
    private var refusals: [String: (kind: ClientCertRefusal, at: Date)] = [:]
    /// Requests whose server asked for a certificate: whether one was sent, and when. By the task itself, since
    /// two sessions number their tasks alike.
    private var asked: [ObjectIdentifier: (presented: Bool, at: Date)] = [:]

    /// Arms the server this launch is on: its origin, and the keychain key of
    /// its identity (nil: none, but a refusal is still watched for). The
    /// identity is opened on the first request that needs it, not here.
    func arm(origin: String, key: String?) {
        lock.lock(); defer { lock.unlock() }
        generation += 1
        bootOrigin = origin
        bootKey = key
        bootIdentity = nil
        bootLoaded = false
        refusals.removeAll()
    }

    /// Watches no server of this launch: a reload of the JS keeps this process
    /// (and so this state), so a launch on a server without an identity must
    /// clear what the one before it armed.
    func disarm() {
        lock.lock(); defer { lock.unlock() }
        generation += 1
        bootOrigin = nil
        bootKey = nil
        bootIdentity = nil
        bootLoaded = false
        refusals.removeAll()
    }

    /// The armed origin and which arming it is (bumped by every arm and disarm), or nil
    /// when nothing is armed. The fetch hook keeps one session of its own for this pair.
    func armed() -> (origin: String, generation: Int)? {
        lock.lock(); defer { lock.unlock() }
        guard let bootOrigin else { return nil }
        return (bootOrigin, generation)
    }

    func isArmed(_ origin: String) -> Bool {
        lock.lock(); defer { lock.unlock() }
        return bootOrigin == origin
    }

    /// Whether `origin` is watched, and the identity to present to it. The
    /// keychain is read and the file opened outside the lock. What is learned is
    /// remembered only when the answer is final: an identity, or no item at
    /// all. A keychain that cannot be read yet (a launch before the first
    /// unlock) is asked again by the next request.
    func lookup(origin: String) -> (armed: Bool, identity: OpenedIdentity?) {
        lock.lock()
        guard bootOrigin == origin else { lock.unlock(); return (false, nil) }
        if bootLoaded {
            let identity = bootIdentity
            lock.unlock()
            return (true, identity)
        }
        let key = bootKey
        let started = generation
        lock.unlock()
        guard let key else { settle(started, nil); return (true, nil) }
        // Only an identity kept for this very origin is presented to it.
        switch ClientCertStore.load(key, origin: origin) {
        case .loaded(let identity):
            settle(started, identity)
            return (true, identity)
        case .none:
            settle(started, nil)
            return (true, nil)
        case .unavailable:
            return (true, nil)
        }
    }

    private func settle(_ started: Int, _ identity: OpenedIdentity?) {
        lock.lock(); defer { lock.unlock() }
        guard generation == started else { return }
        bootIdentity = identity
        bootLoaded = true
    }

    // MARK: - why a connection failed

    /// The server of task `task` asked for a certificate, and one was (or was not) sent.
    func noteChallenge(task: URLSessionTask, presented: Bool) {
        lock.lock(); defer { lock.unlock() }
        let now = Date()
        if asked.count > 64 { asked = asked.filter { now.timeIntervalSince($0.value.at) < 60 } }
        asked[ObjectIdentifier(task)] = (presented, now)
    }

    /// A request to `url` is over. When it failed the way a refused certificate
    /// does, that is recorded for its origin, to be read once by the request
    /// that failed (takeRefusal).
    func taskFinished(url: URL?, task: URLSessionTask, error: Error?) {
        lock.lock()
        let ask = asked.removeValue(forKey: ObjectIdentifier(task))
        lock.unlock()
        guard let error, let origin = ClientCertOrigin.of(url), isArmed(origin) else { return }
        guard let kind = ClientCertState.refusalKind(error as NSError, ask: ask, now: Date()) else { return }
        lock.lock(); defer { lock.unlock() }
        refusals[origin] = (kind, Date())
    }

    /// What a failed request's error says about the certificate, and only that.
    /// `ask` is what this request's own handshake did: the server asked for a
    /// certificate and one was or was not sent (nil: it never asked).
    ///  - the URL errors that name it (-1206 required, -1205 rejected);
    ///  - a peer alert about the certificate (-9825 to -9829, -9831, -9832) or
    ///    the unanswered request for one (-9842);
    ///  - -9824 (handshake failed) and a bare -1200 only when the server asked
    ///    for a certificate in that handshake (a version fallback after the
    ///    request looks like this);
    ///  - -1005 (connection lost) only within `lostWindow` of that request's
    ///    certificate request.
    /// Offline, a timeout, a suspended app, a restart and an untrusted server
    /// name nothing.
    static func refusalKind(_ error: NSError, ask: (presented: Bool, at: Date)?, now: Date) -> ClientCertRefusal? {
        guard error.domain == NSURLErrorDomain else { return nil }
        switch error.code {
        case NSURLErrorClientCertificateRequired:
            return .required
        case NSURLErrorClientCertificateRejected:
            return .rejected
        case NSURLErrorSecureConnectionFailed:
            if let alert = certificateAlert(error) {
                if alert != -9824 { return (ask?.presented ?? false) ? .rejected : .required }
            }
            guard let ask else { return nil }
            return ask.presented ? .rejected : .required
        case NSURLErrorNetworkConnectionLost:
            guard let ask, now.timeIntervalSince(ask.at) <= lostWindow else { return nil }
            return ask.presented ? .rejected : .required
        default:
            return nil
        }
    }

    /// A TLS alert about the client's certificate: the stream error of a failed
    /// secure connection says which (-9824 handshake failed, -9825 to -9829 bad,
    /// unsupported, revoked, expired or unknown certificate, -9831 unknown CA,
    /// -9832 access denied, -9842 the request for one went unanswered). The
    /// server's own certificate failing locally is not one of them.
    static func certificateAlert(_ error: NSError) -> Int? {
        let code = (error.userInfo["_kCFStreamErrorCodeKey"] as? NSNumber)?.intValue
            ?? (error.userInfo[NSUnderlyingErrorKey] as? NSError)?.code
        guard let code else { return nil }
        return ((-9832 ... -9824).contains(code) && code != -9830) || code == -9842 ? code : nil
    }

    /// The refusal recorded for `origin` since `since` (milliseconds since 1970:
    /// when the request asking began), once: reading it clears it. One from
    /// before the request began, or older than `refusalLife`, is not its answer.
    func takeRefusal(origin: String, since: Double) -> String? {
        lock.lock(); defer { lock.unlock() }
        let now = Date()
        refusals = refusals.filter { now.timeIntervalSince($0.value.at) < ClientCertState.refusalLife }
        guard let refusal = refusals.removeValue(forKey: origin), refusal.at.timeIntervalSince1970 * 1000 >= since else { return nil }
        return refusal.kind.rawValue
    }
}
