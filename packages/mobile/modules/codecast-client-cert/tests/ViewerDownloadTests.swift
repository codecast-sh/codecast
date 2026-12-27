// The file viewer's download against a server that asks for a client certificate, with the real rule
// (ClientCertChallenge, through FileViewerCertificateLink) and a stand-in network that issues the
// challenges, follows redirects and turns clients away the way a proxy does. What each server was
// given is read from the stand-in's log.

import Foundation
import Security
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif

private struct Hop {
    /// The server asks for a certificate before it answers.
    var asks = true
    var redirectTo: String?
    /// How it fails a request that sent no certificate, and one that sent a certificate (nil: it answers).
    var withoutCertificate: URLError.Code?
    var withCertificate: URLError.Code?
    /// The connection fails with this whatever was sent (before a response).
    var failure: URLError.Code?
    /// It answers 200, sends some of the body, then fails with this (a network switch).
    var dropAfterBody: URLError.Code?
}

private final class Sender: NSObject, URLAuthenticationChallengeSender {
    let answered: (Bool) -> Void
    init(_ answered: @escaping (Bool) -> Void) { self.answered = answered }
    func use(_ credential: URLCredential, for challenge: URLAuthenticationChallenge) { answered(true) }
    func continueWithoutCredential(for challenge: URLAuthenticationChallenge) { answered(false) }
    func cancel(_ challenge: URLAuthenticationChallenge) { answered(false) }
    func performDefaultHandling(for challenge: URLAuthenticationChallenge) { answered(false) }
    func rejectProtectionSpaceAndContinue(with challenge: URLAuthenticationChallenge) { answered(false) }
}

private final class Network: URLProtocol {
    static var hops: [String: Hop] = [:]
    static var log: [String] = []
    /// The session that served each request, in order: "host:port=sN".
    static var sessions: [String] = []
    /// Runs once, on the network's side, after a server answered with a redirect and before the download hears of it.
    static var beforeRedirect: (() -> Void)?
    private static let lock = NSLock()
    private var stopped = false

    static func note(_ line: String) { lock.lock(); log.append(line); lock.unlock() }
    static func noteSession(_ line: String) { lock.lock(); sessions.append(line); lock.unlock() }
    static func key(_ url: URL) -> String { "\(url.host ?? ""):\(url.port ?? 443)" }

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func stopLoading() { stopped = true }
    override func startLoading() {
        let url = request.url!
        // A hop is found by origin, or by origin and first path folder ("host:443/g") when the same origin acts twice.
        let folder = url.pathComponents.count > 1 ? "/" + url.pathComponents[1] : ""
        let hop = Network.hops[Network.key(url) + folder] ?? Network.hops[Network.key(url)] ?? Hop(asks: false)
        let header = request.value(forHTTPHeaderField: "X-Test-Access") ?? "-"
        guard hop.asks else { return serve(url, hop, header: header, sent: nil) }
        let space = URLProtectionSpace(host: url.host ?? "", port: url.port ?? 443, protocol: "https", realm: nil, authenticationMethod: NSURLAuthenticationMethodClientCertificate)
        let sender = Sender { used in self.serve(url, hop, header: header, sent: used) }
        let challenge = URLAuthenticationChallenge(protectionSpace: space, proposedCredential: nil, previousFailureCount: 0, failureResponse: nil, error: nil, sender: sender)
        DispatchQueue.global().async { self.client?.urlProtocol(self, didReceive: challenge) }
    }

    private func serve(_ url: URL, _ hop: Hop, header: String, sent: Bool?) {
        Network.noteSession("\(Network.key(url))=\(request.value(forHTTPHeaderField: "X-Test-Session") ?? "?")")
        Network.note("\(Network.key(url)) certificate=\(sent.map { $0 ? "sent" : "none" } ?? "not asked") header=\(header)")
        if let code = hop.failure ?? (sent == true ? hop.withCertificate : (sent == false ? hop.withoutCertificate : nil)) {
            return client!.urlProtocol(self, didFailWithError: URLError(code))
        }
        if let to = hop.redirectTo {
            let meanwhile = Network.beforeRedirect
            Network.beforeRedirect = nil
            meanwhile?()
            let response = HTTPURLResponse(url: url, statusCode: 302, httpVersion: "HTTP/1.1", headerFields: ["Location": to])!
            return client!.urlProtocol(self, wasRedirectedTo: URLRequest(url: URL(string: to)!), redirectResponse: response)
        }
        let response = HTTPURLResponse(url: url, statusCode: 200, httpVersion: "HTTP/1.1", headerFields: ["Content-Type": "application/pdf"])!
        client!.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client!.urlProtocol(self, didLoad: Data(repeating: 0x25, count: 100))
        if let code = hop.dropAfterBody { return client!.urlProtocol(self, didFailWithError: URLError(code)) }
        client!.urlProtocolDidFinishLoading(self)
    }
}

func runViewerDownloadTests() {
    let fm = FileManager.default
    let root = URL(fileURLWithPath: NSTemporaryDirectory(), isDirectory: true).appendingPathComponent("viewer-cert-\(UUID().uuidString)", isDirectory: true)
    try? fm.createDirectory(at: root, withIntermediateDirectories: true)
    defer { try? fm.removeItem(at: root) }
    let identity = testIdentity()
    var sessionCount = 0
    var limits: [TimeInterval] = []
    FileViewerDownload.configure = { config in
        sessionCount += 1
        limits.append(config.timeoutIntervalForResource)
        config.protocolClasses = [Network.self]
        config.httpAdditionalHeaders = ["X-Test-Session": "s\(sessionCount)"]
    }
    let home = "https://convex.example.com:8443"
    let other = "https://other.example.com"

    struct Outcome { var result: Result<URL, FileViewerFailure>?; var log: [String]; var sessions: [String] = [] }
    func run(_ url: String, hops: [String: Hop], linked: Bool = true, armed: OpenedIdentity?? = .some(identity), armedAt: String? = nil, beforeRedirect: (() -> Void)? = nil) -> Outcome {
        Network.beforeRedirect = beforeRedirect
        Network.hops = hops
        Network.log = []
        Network.sessions = []
        sessionCount = 0
        limits = []
        if linked { FileViewerCertificateLink.install() } else { FileViewerDownload.certificate = nil }
        switch armed {
        case .some(let held): armForTests(identity: held, origin: armedAt ?? armedOrigin)
        case .none: ClientCertState.shared.disarm()
        }
        let folder = root.appendingPathComponent(UUID().uuidString, isDirectory: true)
        try? fm.createDirectory(at: folder, withIntermediateDirectories: true)
        let request = FileViewerRequest(url: URL(string: url)!, headers: ["X-Test-Access": "sesame"], maxBytes: 1_000_000, expectedSize: nil, timeout: 5)
        let done = DispatchSemaphore(value: 0)
        var result: Result<URL, FileViewerFailure>?
        let download = FileViewerDownload(request: request, destination: folder.appendingPathComponent("doc.pdf")) { result = $0; done.signal() }
        download.start()
        if done.wait(timeout: .now() + 15) == .timedOut { check(false, "the download of \(url) ended"); return Outcome(result: nil, log: Network.log, sessions: Network.sessions) }
        return Outcome(result: result, log: Network.log, sessions: Network.sessions)
    }
    func succeeded(_ o: Outcome) -> Bool { if case .success? = o.result { return true }; return false }
    func failed(_ o: Outcome, _ reason: FileViewerFailure) -> Bool { if case .failure(let got)? = o.result { return got == reason }; return false }

    // The armed server asks, and gets the identity and the access header.
    let direct = run("\(home)/f/a.pdf", hops: ["convex.example.com:8443": Hop()])
    check(succeeded(direct), "a file from a server that asks for a certificate opens")
    check(direct.log == ["convex.example.com:8443 certificate=sent header=sesame"], "and the server got the certificate and the header: \(direct.log)")

    // A redirect to another origin that also asks for one: it gets none, and no header.
    let away = run("\(home)/f/a.pdf", hops: [
        "convex.example.com:8443": Hop(asks: true, redirectTo: "\(other)/f/a.pdf"),
        "other.example.com:443": Hop(asks: true, withoutCertificate: .clientCertificateRequired),
    ])
    check(away.log == ["convex.example.com:8443 certificate=sent header=sesame", "other.example.com:443 certificate=none header=-"], "a redirect to another origin that asks gets no certificate and no header: \(away.log)")
    check(limits.count == 2 && limits[0] == 120 && limits[1] < 120 && limits[1] > 60, "the second session gets what is left of the download's time limit: \(limits)")
    check(failed(away, .error), "and what the other server says about a certificate is not shown as ours: \(String(describing: away.result))")

    // A chain that leaves and comes back: it never gets the certificate or a header again, as with the headers.
    let back = run("\(home)/f/a.pdf", hops: [
        "convex.example.com:8443/f": Hop(asks: true, redirectTo: "\(other)/bounce"),
        "convex.example.com:8443/g": Hop(asks: true),
        "other.example.com:443": Hop(asks: false, redirectTo: "\(home)/g/a.pdf"),
    ])
    let sawBackHome = back.log.filter { $0.hasPrefix("convex.example.com:8443") }
    check(succeeded(back), "a chain that comes back opens")
    check(back.log.first(where: { $0.hasPrefix("other.example.com") }) == "other.example.com:443 certificate=not asked header=-", "the other origin in the chain gets neither: \(back.log)")
    check(sawBackHome == ["convex.example.com:8443 certificate=sent header=sesame", "convex.example.com:8443 certificate=none header=-"],
          "the way back to the armed origin carries neither the certificate nor a header: \(back.log)")

    // What leaves the armed origin runs in a session of its own, and what comes back from there stays in that one. A redirect inside the origin, a download from an unarmed launch and a direct one keep one session.
    check(direct.sessions == ["convex.example.com:8443=s1"], "a direct download uses one session: \(direct.sessions)")
    check(away.sessions == ["convex.example.com:8443=s1", "other.example.com:443=s2"], "a redirect that leaves the armed origin runs in a new session: \(away.sessions)")
    check(back.sessions == ["convex.example.com:8443=s1", "other.example.com:443=s2", "convex.example.com:8443=s2"], "and the way back stays in that one: \(back.sessions)")
    let inside = run("\(home)/f/a.pdf", hops: [
        "convex.example.com:8443/f": Hop(asks: true, redirectTo: "\(home)/g/a.pdf"),
        "convex.example.com:8443/g": Hop(asks: true),
    ])
    check(succeeded(inside) && inside.sessions == ["convex.example.com:8443=s1", "convex.example.com:8443=s1"], "a redirect inside the origin keeps its session: \(inside.sessions)")
    let unarmedOut = run("\(home)/f/a.pdf", hops: [
        "convex.example.com:8443/f": Hop(asks: false, redirectTo: "\(other)/f/a.pdf"),
    ], armed: .none)
    check(succeeded(unarmedOut) && unarmedOut.sessions == ["convex.example.com:8443=s1", "other.example.com:443=s1"], "with nothing armed a redirect keeps the one session: \(unarmedOut.sessions)")
    let farAway = run("\(other)/f/a.pdf", hops: ["other.example.com:443": Hop(asks: false, redirectTo: "https://third.example.com/f/a.pdf")])
    check(succeeded(farAway) && farAway.sessions.count == 2 && Set(farAway.sessions.map { $0.components(separatedBy: "=")[1] }).count == 1, "a chain that did not begin at the armed origin keeps its session: \(farAway.sessions)")

    // Between the certificate and the redirect the arming changes: what the download already presented decides.
    let leaves = [
        "convex.example.com:8443": Hop(asks: true, redirectTo: "\(other)/f/a.pdf"),
        "other.example.com:443": Hop(asks: true, withoutCertificate: .clientCertificateRequired),
    ]
    let twoSessions = ["convex.example.com:8443=s1", "other.example.com:443=s2"]
    let removed = run("\(home)/f/a.pdf", hops: leaves, beforeRedirect: { ClientCertState.shared.disarm() })
    check(removed.sessions == twoSessions, "a certificate removed before the redirect: what leaves still runs in a new session: \(removed.sessions)")
    let replaced = run("\(home)/f/a.pdf", hops: leaves, beforeRedirect: { armForTests(identity: identity) })
    check(replaced.sessions == twoSessions, "a certificate replaced before the redirect: the same: \(replaced.sessions)")
    // The server is switched to the very host the redirect names: the second session is asked, and presents nothing.
    let switched = run("\(home)/f/a.pdf", hops: leaves, beforeRedirect: { armForTests(identity: identity, origin: other) })
    check(switched.sessions == twoSessions, "a switch to the redirect's host before the redirect: the same: \(switched.sessions)")
    check(switched.log.last == "other.example.com:443 certificate=none header=-", "and the second session presents nothing, armed for that host or not: \(switched.log)")
    check(failed(switched, .error), "and its refusal is not shown as ours (\(String(describing: switched.result)))")
    let armedThere = run("\(other)/f/a.pdf", hops: ["other.example.com:443": Hop(asks: true)], armedAt: other)
    check(armedThere.log == ["other.example.com:443 certificate=sent header=sesame"], "a download that begins at that host while it is armed does get it: \(armedThere.log)")
    let insideRemoved = run("\(home)/f/a.pdf", hops: [
        "convex.example.com:8443/f": Hop(asks: true, redirectTo: "\(home)/g/a.pdf"),
        "convex.example.com:8443/g": Hop(asks: false),
    ], beforeRedirect: { ClientCertState.shared.disarm() })
    check(succeeded(insideRemoved) && insideRemoved.sessions == ["convex.example.com:8443=s1", "convex.example.com:8443=s1"], "a redirect inside the origin keeps its session then too: \(insideRemoved.sessions)")

    // A cancel between the two. The system may drop the redirect of a cancelled task, so the delegate is called directly.
    func redirected(cancelled: Bool) -> (followed: URLRequest?, sessions: Int) {
        Network.hops = [:]
        FileViewerCertificateLink.install()
        armForTests(identity: identity)
        sessionCount = 0
        let ended = DispatchSemaphore(value: 0)
        let folder = root.appendingPathComponent(UUID().uuidString, isDirectory: true)
        try? fm.createDirectory(at: folder, withIntermediateDirectories: true)
        let request = FileViewerRequest(url: URL(string: "\(home)/f/a.pdf")!, headers: [:], maxBytes: 1_000_000, expectedSize: nil, timeout: 5)
        let download = FileViewerDownload(request: request, destination: folder.appendingPathComponent("doc.pdf")) { _ in ended.signal() }
        let session = URLSession(configuration: .ephemeral)
        let task = session.dataTask(with: request.url)
        let space = URLProtectionSpace(host: "convex.example.com", port: 8443, protocol: "https", realm: nil, authenticationMethod: NSURLAuthenticationMethodClientCertificate)
        let challenge = URLAuthenticationChallenge(protectionSpace: space, proposedCredential: nil, previousFailureCount: 0, failureResponse: nil, error: nil, sender: Sender { _ in })
        var used = false
        download.urlSession(session, task: task, didReceive: challenge) { disposition, _ in used = disposition == .useCredential }
        if cancelled { download.cancel() }
        let answer = HTTPURLResponse(url: request.url, statusCode: 302, httpVersion: "HTTP/1.1", headerFields: ["Location": "\(other)/f/a.pdf"])!
        var followed: URLRequest?
        var called = false
        download.urlSession(session, task: task, willPerformHTTPRedirection: answer, newRequest: URLRequest(url: URL(string: "\(other)/f/a.pdf")!)) { followed = $0; called = true }
        check(called && used, "the certificate was sent and the redirect was answered")
        if !cancelled { _ = ended.wait(timeout: .now() + 15) }
        session.invalidateAndCancel()
        return (followed, sessionCount)
    }
    let goesOn = redirected(cancelled: false)
    check(goesOn.followed == nil && goesOn.sessions == 1, "called directly, a redirect that leaves is not followed in the first session and starts the second (\(goesOn.sessions))")
    let stopped = redirected(cancelled: true)
    check(stopped.followed == nil && stopped.sessions == 0, "a download cancelled before the redirect is followed by neither session (\(String(describing: stopped.followed)), \(stopped.sessions))")

    // Another port of the same host, another host: asked, and nothing is presented.
    let port = run("https://convex.example.com:9443/f/a.pdf", hops: ["convex.example.com:9443": Hop(asks: true, withoutCertificate: .clientCertificateRequired)])
    check(port.log == ["convex.example.com:9443 certificate=none header=sesame"], "another port gets no certificate: \(port.log)")
    check(failed(port, .error), "and its refusal is not shown as ours")

    // The server wanted one and there was none, or turned the one it got down.
    let missing = run("\(home)/f/a.pdf", hops: ["convex.example.com:8443": Hop(withoutCertificate: .clientCertificateRequired)], armed: .some(nil))
    check(failed(missing, .certRequired), "no identity and the server wants one: certificate required (\(String(describing: missing.result)))")
    let turnedDown = run("\(home)/f/a.pdf", hops: ["convex.example.com:8443": Hop(withCertificate: .clientCertificateRejected)])
    check(failed(turnedDown, .certRejected), "the server turns the identity down: certificate rejected (\(String(describing: turnedDown.result)))")
    let closed = run("\(home)/f/a.pdf", hops: ["convex.example.com:8443": Hop(withCertificate: .networkConnectionLost)])
    check(failed(closed, .certRejected), "a connection closed right after the identity was sent reads as a refusal")

    // A server that took the certificate and the headers, sent part of the body, and lost the connection: offline, not a refusal.
    let dropped = run("\(home)/f/a.pdf", hops: ["convex.example.com:8443": Hop(dropAfterBody: .networkConnectionLost)])
    check(failed(dropped, .offline), "a connection lost while the body arrives is offline (\(String(describing: dropped.result)))")
    // A TLS 1.3 server that turns the identity down after the handshake: the failure comes before any response, and is a refusal.
    let lateAlert = run("\(home)/f/a.pdf", hops: ["convex.example.com:8443": Hop(failure: .networkConnectionLost)])
    check(failed(lateAlert, .certRejected), "a connection lost before any response, soon after the identity, is still a refusal (\(String(describing: lateAlert.result)))")
    // The ask of an earlier leg: the armed server asked and took the identity, redirected inside itself to a path
    // that does not ask (the connection is reused), and the connection then dropped before a response.
    let sameOrigin = run("\(home)/f/a.pdf", hops: [
        "convex.example.com:8443/f": Hop(asks: true, redirectTo: "\(home)/g/a.pdf"),
        "convex.example.com:8443/g": Hop(asks: false, failure: .networkConnectionLost),
    ])
    check(failed(sameOrigin, .offline), "a failure on a later leg is not explained by the ask of the first (\(String(describing: sameOrigin.result)))")
    // A file that starts on another origin and comes to the armed server: it got no identity there, and the card
    // must not say the first host needs one.
    let began = run("\(other)/f/a.pdf", hops: [
        "other.example.com:443": Hop(asks: false, redirectTo: "\(home)/g/a.pdf"),
        "convex.example.com:8443": Hop(asks: true, withoutCertificate: .clientCertificateRequired),
    ])
    check(began.log.last == "convex.example.com:8443 certificate=none header=-", "a chain from another origin presents nothing on ours: \(began.log)")
    check(failed(began, .error), "and its refusal is not shown as ours (\(String(describing: began.result)))")

    // A launch that arms nothing, and a build with no link: nothing is presented, and a refusal is a plain error.
    let unarmed = run("\(home)/f/a.pdf", hops: ["convex.example.com:8443": Hop(withoutCertificate: .clientCertificateRequired)], armed: .none)
    check(unarmed.log == ["convex.example.com:8443 certificate=none header=sesame"] && failed(unarmed, .error), "a launch that arms nothing presents nothing and shows no certificate words: \(unarmed.log)")
    let unlinked = run("\(home)/f/a.pdf", hops: ["convex.example.com:8443": Hop(withoutCertificate: .clientCertificateRequired)], linked: false)
    check(failed(unlinked, .error), "a download with no link to the module fails as an error")

    // A server that never asks is unchanged.
    let quiet = run("\(home)/f/a.pdf", hops: ["convex.example.com:8443": Hop(asks: false)])
    check(succeeded(quiet) && quiet.log == ["convex.example.com:8443 certificate=not asked header=sesame"], "a server with no certificate keeps working: \(quiet.log)")
    ClientCertState.shared.disarm()
    FileViewerDownload.certificate = nil
    FileViewerDownload.configure = nil
}
