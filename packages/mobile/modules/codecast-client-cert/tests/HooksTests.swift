// The fetch hook (ClientCertHooks): a request for the armed origin runs in a session of its own, and every
// other request in the shared one. React Native is not here: StandInHandler is its RCTHTTPRequestHandler in the parts the hook
// touches (one session, a table of delegates, the redirect, complete and cancel methods, no challenge method),
// TestTask is its network task (one request token it checks every callback against), and HookNetwork is a
// network that records which session served each request, what it was given, and redirects the way a server does.
// A session is named by a header its configuration adds, so the log tells the shared session from the armed one.

import Foundation
import ObjectiveC
import Security
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif

/// A request that runs `onURL` once, the first time its address is read.
final class LateRequest: NSURLRequest {
    var onURL: (() -> Void)?
    override var url: URL? {
        if let run = onURL { onURL = nil; run() }
        return super.url
    }
}

final class WeakBox {
    weak var value: AnyObject?
    init(_ value: AnyObject) { self.value = value }
}

@objc(RCTHTTPRequestHandler)
class StandInHandler: NSObject, URLSessionDataDelegate {
    static var configure: ((URLSessionConfiguration) -> Void)?
    static var invalidated = 0
    /// Sends that came after the handler was invalidated: React Native's answer to one is a nil task.
    static var deadSends = 0
    /// What each send was given as its delegate, weakly.
    static var sent: [WeakBox] = []
    /// The next request ends before its send returns, as one that fails at once can.
    static var endsAtOnce = false
    /// Runs before the delegate hears that a task ended.
    static var beforeComplete: ((URLSessionTask) -> Void)?
    private let lock = NSLock()
    private var session: URLSession?
    private var delegates: [Int: AnyObject] = [:]
    private var dead = false

    @objc(sendRequest:withDelegate:)
    dynamic func send(_ request: NSURLRequest, delegate: AnyObject) -> AnyObject? {
        lock.lock(); defer { lock.unlock() }
        StandInHandler.sent.append(WeakBox(delegate))
        if dead { StandInHandler.deadSends += 1; return nil }
        if session == nil {
            let config = URLSessionConfiguration.default
            StandInHandler.configure?(config)
            session = URLSession(configuration: config, delegate: self, delegateQueue: nil)
        }
        let task = session!.dataTask(with: request as URLRequest)
        if StandInHandler.endsAtOnce {
            StandInHandler.endsAtOnce = false
            delegate.standInComplete?(task, NSError(domain: NSURLErrorDomain, code: NSURLErrorCannotConnectToHost))
            task.cancel()
            return task
        }
        delegates[task.taskIdentifier] = delegate
        task.resume()
        return task
    }

    @objc(cancelRequest:)
    dynamic func cancel(_ token: AnyObject) {
        lock.lock()
        if let task = token as? URLSessionTask { delegates[task.taskIdentifier] = nil }
        lock.unlock()
        (token as? URLSessionTask)?.cancel()
    }

    @objc dynamic func invalidate() {
        lock.lock(); defer { lock.unlock() }
        dead = true
        session?.invalidateAndCancel()
        session = nil
        StandInHandler.invalidated += 1
    }

    private func delegate(_ task: URLSessionTask, remove: Bool = false) -> AnyObject? {
        lock.lock(); defer { lock.unlock() }
        let found = delegates[task.taskIdentifier]
        if remove { delegates[task.taskIdentifier] = nil }
        return found
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
        completionHandler(request)
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive response: URLResponse, completionHandler: @escaping (URLSession.ResponseDisposition) -> Void) {
        delegate(dataTask)?.standInResponse?(dataTask, response)
        completionHandler(.allow)
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
        delegate(dataTask)?.standInData?(dataTask, data as NSData)
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        StandInHandler.beforeComplete?(task)
        delegate(task, remove: true)?.standInComplete?(task, error as NSError?)
    }
}

/// React Native's network task: it is given one token by the handler and takes a callback under any other as a failure.
final class TestTask: NSObject {
    let done = DispatchSemaphore(value: 0)
    let lock = NSLock()
    var token: AnyObject?
    var responses: [URLResponse] = []
    var body = Data()
    var finished: [NSError?] = []
    var wrongToken = 0

    private func valid(_ t: AnyObject) -> Bool {
        lock.lock(); defer { lock.unlock() }
        if token == nil { token = t }
        if t !== token { wrongToken += 1; return false }
        return true
    }

    @objc(URLRequest:didSendDataWithProgress:)
    func standInSent(_ t: AnyObject, _ bytes: Int64) { _ = valid(t) }

    @objc(URLRequest:didReceiveResponse:)
    func standInResponse(_ t: AnyObject, _ response: URLResponse) {
        guard valid(t) else { return }
        lock.lock(); responses.append(response); lock.unlock()
    }

    @objc(URLRequest:didReceiveData:)
    func standInData(_ t: AnyObject, _ data: NSData) {
        guard valid(t) else { return }
        lock.lock(); body.append(data as Data); lock.unlock()
    }

    @objc(URLRequest:didCompleteWithError:)
    func standInComplete(_ t: AnyObject, _ error: NSError?) {
        guard valid(t) else { return }
        lock.lock(); finished.append(error); lock.unlock()
        done.signal()
    }

    var text: String { String(decoding: body, as: UTF8.self) }
}

private final class HookSender: NSObject, URLAuthenticationChallengeSender {
    let answered: (Bool) -> Void
    init(_ answered: @escaping (Bool) -> Void) { self.answered = answered }
    func use(_ credential: URLCredential, for challenge: URLAuthenticationChallenge) { answered(true) }
    func continueWithoutCredential(for challenge: URLAuthenticationChallenge) { answered(false) }
    func cancel(_ challenge: URLAuthenticationChallenge) { answered(false) }
    func performDefaultHandling(for challenge: URLAuthenticationChallenge) { answered(false) }
    func rejectProtectionSpaceAndContinue(with challenge: URLAuthenticationChallenge) { answered(false) }
}

/// The armed server asks for a certificate on every request. Paths: /ok answers, /go?c=CODE redirects to the other host's
/// /final, /same to its own /ok, /bounce to the other host's /back (which redirects to /ok on the armed host), /gohang
/// to the other host's /hang, /hang never answers. /twice?c=CODE goes to the other host's /hop, which redirects to its
/// /final with the same code. A 307 or 308 hands on the body the way URLSession does: as a stream, from the data the task
/// began with. A task that began with a stream has nothing to read again, and its request ends in a timeout.
private final class HookNetwork: URLProtocol {
    static var log: [String] = []
    static var stopped = 0
    static var stoppedPaths: [String] = []
    private static let lock = NSLock()
    static func note(_ line: String) { lock.lock(); log.append(line); lock.unlock() }
    static func reset() { lock.lock(); log = []; stopped = 0; stoppedPaths = []; lock.unlock() }
    static func stops() -> [String] { lock.lock(); defer { lock.unlock() }; return stoppedPaths }
    static func snapshot() -> [String] { lock.lock(); defer { lock.unlock() }; return log }

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func stopLoading() {
        HookNetwork.lock.lock()
        HookNetwork.stopped += 1
        if let url = request.url { HookNetwork.stoppedPaths.append("\(url.host ?? ""):\(url.port ?? 443)\(url.path)") }
        HookNetwork.lock.unlock()
    }

    private func bodyLength() -> Int {
        if let body = request.httpBody { return body.count }
        guard let stream = request.httpBodyStream else { return 0 }
        stream.open(); defer { stream.close() }
        var total = 0
        var buffer = [UInt8](repeating: 0, count: 1024)
        while stream.hasBytesAvailable {
            let n = stream.read(&buffer, maxLength: buffer.count)
            if n <= 0 { break }
            total += n
        }
        return total
    }

    override func startLoading() {
        let url = request.url!
        let host = "\(url.host ?? ""):\(url.port ?? 443)"
        guard host == "convex.example.com:8443" else { return serve(url, host: host, sent: nil) }
        let space = URLProtectionSpace(host: url.host ?? "", port: url.port ?? 443, protocol: "https", realm: nil, authenticationMethod: NSURLAuthenticationMethodClientCertificate)
        let sender = HookSender { used in self.serve(url, host: host, sent: used) }
        let challenge = URLAuthenticationChallenge(protectionSpace: space, proposedCredential: nil, previousFailureCount: 0, failureResponse: nil, error: nil, sender: sender)
        DispatchQueue.global().async { self.client?.urlProtocol(self, didReceive: challenge) }
    }

    private func serve(_ url: URL, host: String, sent: Bool?) {
        let tag = request.value(forHTTPHeaderField: "X-Test-Session") ?? "?"
        let header = request.value(forHTTPHeaderField: "X-Test-Access") ?? "-"
        let length = bodyLength()
        HookNetwork.note("\(host)\(url.path) session=\(tag) certificate=\(sent.map { $0 ? "sent" : "none" } ?? "not asked") method=\(request.httpMethod ?? "GET") body=\(length) header=\(header)")
        let code = Int(URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems?.first { $0.name == "c" }?.value ?? "") ?? 302
        func redirect(_ to: String) {
            let keeps = code == 307 || code == 308
            let began = task?.originalRequest
            if keeps, began?.httpBody == nil, began?.httpBodyStream != nil {
                return client!.urlProtocol(self, didFailWithError: URLError(.timedOut))
            }
            var next = URLRequest(url: URL(string: to)!)
            // A redirect that keeps the method keeps the body, and every header goes along: the hook's guards are what take them off.
            next.allHTTPHeaderFields = request.allHTTPHeaderFields?.filter { $0.key != "X-Test-Session" }
            if keeps { next.httpMethod = request.httpMethod }
            if keeps, let body = began?.httpBody { next.httpBodyStream = InputStream(data: body) }
            let response = HTTPURLResponse(url: url, statusCode: code, httpVersion: "HTTP/1.1", headerFields: ["Location": to])!
            client!.urlProtocol(self, wasRedirectedTo: next, redirectResponse: response)
        }
        switch url.path {
        case "/go": return redirect("https://other.example.com/final")
        case "/same": return redirect("https://convex.example.com:8443/ok")
        case "/twice": return redirect("https://other.example.com/hop?c=\(code)")
        case "/hop": return redirect("https://other.example.com/final")
        case "/bounce": return redirect("https://other.example.com/back")
        case "/gohang": return redirect("https://other.example.com/hang")
        case "/back": return redirect("https://convex.example.com:8443/ok")
        case "/hang": return
        default:
            let response = HTTPURLResponse(url: url, statusCode: 200, httpVersion: "HTTP/1.1", headerFields: nil)!
            client!.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
            client!.urlProtocol(self, didLoad: Data("\(url.path.dropFirst()) from \(host)".utf8))
            client!.urlProtocolDidFinishLoading(self)
        }
    }
}

func runHooksTests() {
    let identity = testIdentity()
    var sessions = 0
    StandInHandler.configure = { config in
        sessions += 1
        config.protocolClasses = [HookNetwork.self]
        config.httpAdditionalHeaders = ["X-Test-Session": "s\(sessions)"]
    }
    let home = "https://convex.example.com:8443"
    let other = "https://other.example.com"

    // A handler that lacks a method the hook wraps, or already answers a certificate request, is declined.
    let bare: AnyClass = objc_allocateClassPair(NSObject.self, "HookBareHandler", 0)!
    objc_registerClassPair(bare)
    check(!ClientCertHooks.fetchSelectorsPresent(in: bare), "a handler with none of the methods is declined")
    check(ClientCertHooks.fetchSelectorsPresent(in: StandInHandler.self), "the stand-in has what the hook needs")
    let answering: AnyClass = objc_allocateClassPair(StandInHandler.self, "HookAnsweringHandler", 0)!
    let answer: @convention(block) (AnyObject, URLSession, URLSessionTask, URLAuthenticationChallenge, @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void) -> Void = { _, _, _, _, done in done(.performDefaultHandling, nil) }
    class_addMethod(answering, NSSelectorFromString("URLSession:task:didReceiveChallenge:completionHandler:"), imp_implementationWithBlock(answer), "v@:@@@@?")
    objc_registerClassPair(answering)
    check(!ClientCertHooks.fetchSelectorsPresent(in: answering), "a handler that answers certificate requests itself is declined")
    let sessionAnswering: AnyClass = objc_allocateClassPair(StandInHandler.self, "HookSessionAnsweringHandler", 0)!
    let sessionAnswer: @convention(block) (AnyObject, URLSession, URLAuthenticationChallenge, @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void) -> Void = { _, _, _, done in done(.performDefaultHandling, nil) }
    class_addMethod(sessionAnswering, NSSelectorFromString("URLSession:didReceiveChallenge:completionHandler:"), imp_implementationWithBlock(sessionAnswer), "v@:@@@?")
    objc_registerClassPair(sessionAnswering)
    check(!ClientCertHooks.fetchSelectorsPresent(in: sessionAnswering), "and so is one that answers them for its whole session")
    check(ClientCertHooks.installed().fetch == false, "nothing is installed before a launch arms an origin")

    let installed = ClientCertHooks.install()
    check(installed.fetch, "the fetch hook installs against the stand-in")
    check(ClientCertHooks.available().fetch, "and is still available after")
    check(class_getInstanceMethod(StandInHandler.self, NSSelectorFromString("URLSession:task:didReceiveChallenge:completionHandler:")) == nil, "the shared handler never answers a certificate request")

    func fresh(armed: Bool = true) -> StandInHandler {
        HookNetwork.reset()
        sessions = 0
        StandInHandler.invalidated = 0
        if armed { armForTests(identity: identity) } else { ClientCertState.shared.disarm() }
        return StandInHandler()
    }
    func fire(_ stock: StandInHandler, _ url: String, method: String = "GET", body: Data? = nil, headers: [String: String] = [:]) -> TestTask {
        var request = URLRequest(url: URL(string: url)!)
        request.httpMethod = method
        request.httpBody = body
        for (name, value) in headers { request.setValue(value, forHTTPHeaderField: name) }
        let task = TestTask()
        let token = stock.send(request as NSURLRequest, delegate: task)
        check(token != nil, "a request is taken: \(url)")
        if task.done.wait(timeout: .now() + 10) == .timedOut { check(false, "\(url) ended") }
        return task
    }
    func session(_ line: String) -> String { line.components(separatedBy: " session=").last?.components(separatedBy: " ").first ?? "" }

    // Nothing armed: every request goes to the shared session, none is given an identity, and no other session is made.
    var stock = fresh(armed: false)
    var task = fire(stock, "\(home)/ok")
    check(HookNetwork.snapshot() == ["convex.example.com:8443/ok session=s1 certificate=none method=GET body=0 header=-"], "with nothing armed the shared session serves the origin and sends no identity: \(HookNetwork.snapshot())")
    check(task.text == "ok from convex.example.com:8443" && sessions == 1, "and no other session exists (\(sessions))")

    // Armed: the armed origin's requests run in a session of their own and present the identity there; any other host runs in the shared one.
    stock = fresh()
    task = fire(stock, "\(other)/final")
    task = fire(stock, "\(home)/ok", headers: ["X-Test-Access": "sesame"])
    task = fire(stock, "\(other)/final")
    var log = HookNetwork.snapshot()
    check(log.count == 3 && session(log[0]) == "s1" && session(log[1]) == "s2" && session(log[2]) == "s1", "the armed origin is served by a session that no other host uses: \(log)")
    check(log[1].contains("certificate=sent") && log[1].hasSuffix("header=sesame"), "which presents the identity and keeps the caller's headers: \(log[1])")
    check(log[0].contains("certificate=not asked") && log[2].contains("certificate=not asked"), "the shared session is never asked, and so never presents one: \(log)")
    check(task.wrongToken == 0 && task.finished.count == 1, "the network task saw one request")

    // The armed request, many times, keeps to its session; a request by another path to the same origin too.
    for _ in 0..<3 { _ = fire(stock, "\(home)/ok") }
    check(HookNetwork.snapshot().suffix(3).allSatisfy { session($0) == "s2" }, "every request for the armed origin keeps to its session")

    // A redirect that stays on the armed origin stays in its session, with the identity.
    stock = fresh()
    task = fire(stock, "\(home)/same", headers: ["X-Test-Access": "sesame"])
    log = HookNetwork.snapshot()
    check(log.count == 2 && log.allSatisfy { session($0) == "s1" && $0.contains("certificate=sent") && $0.hasSuffix("header=sesame") }, "a redirect inside the armed origin stays in the armed session with the identity and the headers: \(log)")
    check(task.text == "ok from convex.example.com:8443" && task.wrongToken == 0, "and the caller gets its final response")

    // A redirect that leaves the armed origin: the other host is served by the shared session, with no identity.
    stock = fresh()
    task = fire(stock, "\(home)/go", headers: ["X-Test-Access": "sesame"])
    log = HookNetwork.snapshot()
    check(log.count == 2, "a redirect that leaves is followed, once: \(log)")
    check(log.count == 2 && session(log[0]) == "s1" && log[0].contains("certificate=sent"), "the armed host is served in the armed session: \(log)")
    check(log.count == 2 && session(log[1]) == "s2" && log[1].hasPrefix("other.example.com:443/final") && log[1].contains("certificate=not asked"), "the other host is served by the shared session, never asked for a certificate: \(log)")
    check(task.text == "final from other.example.com:443" && task.responses.count == 1 && task.finished.count == 1 && task.finished[0] == nil, "the caller gets the one final response, its body and one end: \(task.text) \(task.responses.count) \(task.finished)")
    check(task.wrongToken == 0 && (task.responses.first as? HTTPURLResponse)?.url?.host == "other.example.com", "under the one token it was given, with the other host's URL")
    check(ClientCertState.shared.isArmed(armedOrigin), "the armed state is untouched")

    // The method and the body follow the request the redirect built: a 302 turns a POST into what the request says,
    // a 307 keeps it.
    stock = fresh()
    _ = fire(stock, "\(home)/go?c=302", method: "POST", body: Data("hello".utf8))
    log = HookNetwork.snapshot()
    check(log.last?.contains("method=GET body=0") == true, "a 302 hands on the request React Native's redirect gave: \(log)")
    stock = fresh()
    _ = fire(stock, "\(home)/go?c=307", method: "POST", body: Data("hello".utf8))
    log = HookNetwork.snapshot()
    check(log.last?.contains("method=POST body=5") == true, "a 307 keeps the method and the body: \(log)")
    // Redirected again after it left: the shared session needs the body once more, so it was given the data, not the used stream.
    for code in [307, 308] {
        stock = fresh()
        task = fire(stock, "\(home)/twice?c=\(code)", method: "POST", body: Data("hello".utf8))
        log = HookNetwork.snapshot()
        check(log.count == 3 && log.allSatisfy { $0.contains("method=POST body=5") }, "a body survives a second \(code): \(log)")
        check(log.dropFirst().allSatisfy { session($0) == "s2" && $0.contains("certificate=not asked") }, "both later requests are in the shared session: \(log)")
        check(task.text == "final from other.example.com:443" && task.finished.count == 1 && task.finished[0] == nil, "and the caller gets the final response: \(task.text) \(task.finished)")
    }
    stock = fresh()
    task = fire(stock, "\(home)/twice?c=302", method: "POST", body: Data("hello".utf8))
    log = HookNetwork.snapshot()
    check(log.count == 3 && log.dropFirst().allSatisfy { $0.contains("method=GET body=0") }, "a request that became a GET gets no body back: \(log)")

    // The access headers stay off a request that left (#711), and the redirect is still the one the guard saw.
    check(AccessHeaderGuard.install(), "the access header guard installs on the stand-in too")
    AccessHeaderGuard.set(origin: armedOrigin, names: ["X-Test-Access"])
    stock = fresh()
    task = fire(stock, "\(home)/go", headers: ["X-Test-Access": "sesame", "X-Other": "kept"])
    log = HookNetwork.snapshot()
    check(log.count == 2 && log[0].hasSuffix("header=sesame") && log[1].hasSuffix("header=-"), "the headers are on the armed host and off the other one: \(log)")
    check(log.count == 2 && log[1].contains("certificate=not asked") && session(log[1]) == "s2", "and the other one is in the shared session: \(log)")
    stock = fresh()
    task = fire(stock, "\(home)/same", headers: ["X-Test-Access": "sesame"])
    check(HookNetwork.snapshot().allSatisfy { $0.hasSuffix("header=sesame") }, "a redirect that stays keeps the headers")
    AccessHeaderGuard.set(origin: armedOrigin, names: [])

    // A chain that left never comes back to the armed session, the way back included: it is the shared session's, with no identity.
    stock = fresh()
    task = fire(stock, "\(home)/bounce")
    log = HookNetwork.snapshot()
    check(log.count == 3 && session(log[0]) == "s1" && session(log[1]) == "s2" && session(log[2]) == "s2", "the way back to the armed origin is served by the shared session: \(log)")
    check(log.count == 3 && log[2].hasPrefix("convex.example.com:8443/ok") && log[2].contains("certificate=none"), "and presents nothing: \(log)")
    check(task.text == "ok from convex.example.com:8443" && task.wrongToken == 0, "but the caller still gets the final response")

    // Cancel: on the armed leg, and after the hand-over; nothing more reaches the caller either way.
    stock = fresh()
    var request = URLRequest(url: URL(string: "\(home)/hang")!)
    var cancelled = TestTask()
    var token = stock.send(request as NSURLRequest, delegate: cancelled)
    Thread.sleep(forTimeInterval: 0.5)
    stock.cancel(token!)
    Thread.sleep(forTimeInterval: 0.5)
    check(HookNetwork.stopped == 1, "a cancel stops the request in the armed session (\(HookNetwork.stopped))")
    check(cancelled.finished.isEmpty && cancelled.responses.isEmpty, "and nothing more reaches the caller")
    stock = fresh()
    request = URLRequest(url: URL(string: "\(home)/hang")!)
    cancelled = TestTask()
    token = stock.send(request as NSURLRequest, delegate: cancelled)
    Thread.sleep(forTimeInterval: 0.5)
    stock.cancel(token!)
    stock.cancel(token!)
    check(cancelled.finished.isEmpty, "cancelling twice is harmless")
    // A hand-over that is cancelled while the second leg waits: the second leg stops and nothing more reaches the caller.
    stock = fresh()
    let waiting = TestTask()
    let waitingToken = stock.send(URLRequest(url: URL(string: "\(home)/gohang")!) as NSURLRequest, delegate: waiting)
    var waited = 0
    while !HookNetwork.snapshot().contains(where: { $0.hasPrefix("other.example.com:443/hang") }) && waited < 100 { Thread.sleep(forTimeInterval: 0.05); waited += 1 }
    log = HookNetwork.snapshot()
    check(log.count == 2 && session(log[0]) == "s1" && session(log[1]) == "s2", "the second leg is running in the shared session: \(log)")
    check(!HookNetwork.stops().contains("other.example.com:443/hang"), "the second leg is waiting: \(HookNetwork.stops())")
    stock.cancel(waitingToken!)
    Thread.sleep(forTimeInterval: 0.5)
    check(HookNetwork.stops().contains("other.example.com:443/hang"), "a cancel with the first token stops the second leg: \(HookNetwork.stops())")
    check(waiting.finished.isEmpty && waiting.responses.isEmpty && waiting.wrongToken == 0, "and nothing reaches the caller")
    stock.cancel(waitingToken!)
    check(waiting.finished.isEmpty, "a second cancel is harmless")

    // A request that went through a hand-over ends once, under its token.
    stock = fresh()
    let through = TestTask()
    let throughToken = stock.send(URLRequest(url: URL(string: "\(home)/bounce")!) as NSURLRequest, delegate: through)
    _ = through.done.wait(timeout: .now() + 10)
    check(through.finished.count == 1 && through.wrongToken == 0 && throughToken != nil, "a request that went through a hand-over ends once, under its token")
    stock.cancel(throughToken!)
    check(through.finished.count == 1, "and a cancel after its end ends nothing more")

    // A finished request is let go of: the task React Native holds, and the leg that stands in for it, are freed.
    func leaks(_ scenario: (StandInHandler) -> [WeakBox]) -> [String] {
        let handler = fresh()
        StandInHandler.sent = []
        var held: [WeakBox] = []
        autoreleasepool { held = scenario(handler) }
        var left: [String] = []
        for _ in 0..<60 {
            autoreleasepool {}
            left = (held + StandInHandler.sent).compactMap { $0.value.map { String(describing: type(of: $0)) } }
            if left.isEmpty { break }
            Thread.sleep(forTimeInterval: 0.1)
        }
        withExtendedLifetime(handler) {}
        return left
    }
    func settle(_ path: String, cancelAfter wait: String? = nil) -> (StandInHandler) -> [WeakBox] {
        { handler in
            let caller = TestTask()
            let token = handler.send(URLRequest(url: URL(string: "\(home)\(path)")!) as NSURLRequest, delegate: caller)
            if let wait {
                var n = 0
                while !HookNetwork.snapshot().contains(where: { $0.hasPrefix(wait) }) && n < 100 { Thread.sleep(forTimeInterval: 0.05); n += 1 }
                handler.cancel(token!)
                Thread.sleep(forTimeInterval: 0.3)
            } else if caller.done.wait(timeout: .now() + 10) == .timedOut { check(false, "\(path) ended") }
            return [WeakBox(caller)]
        }
    }
    check(leaks(settle("/ok")) == [], "a request that ended is freed: \(leaks(settle("/ok")))")
    check(leaks(settle("/go")) == [], "and one that went through a hand-over: \(leaks(settle("/go")))")
    check(leaks(settle("/hang", cancelAfter: "convex.example.com:8443/hang")) == [], "and one cancelled on its first leg: \(leaks(settle("/hang", cancelAfter: "convex.example.com:8443/hang")))")
    check(leaks(settle("/gohang", cancelAfter: "other.example.com:443/hang")) == [], "and one cancelled on its second leg: \(leaks(settle("/gohang", cancelAfter: "other.example.com:443/hang")))")

    let atOnce = leaks { handler in
        let caller = TestTask()
        StandInHandler.endsAtOnce = true
        let token = handler.send(URLRequest(url: URL(string: "\(home)/ok")!) as NSURLRequest, delegate: caller)
        check(caller.finished.count == 1 && token === caller.token, "a request that ends before its send returns ends once, under its token")
        return [WeakBox(caller), WeakBox(token!)]
    }
    check(atOnce == [], "and is freed: \(atOnce)")

    // The shared handler was invalidated between a redirect and its second leg: nothing is sent to it, and the request ends cancelled.
    var ended: [NSError?] = []
    var wrong = 0
    let doomedLeft = leaks { victim in
        let doomed = TestTask()
        var once = true
        StandInHandler.beforeComplete = { _ in if once { once = false; victim.invalidate() } }
        _ = victim.send(URLRequest(url: URL(string: "\(home)/go")!) as NSURLRequest, delegate: doomed)
        if doomed.done.wait(timeout: .now() + 10) == .timedOut { check(false, "the request of an invalidated handler ended") }
        StandInHandler.beforeComplete = nil
        ended = doomed.finished
        wrong = doomed.wrongToken
        return [WeakBox(doomed)]
    }
    check(StandInHandler.deadSends == 0, "an invalidated handler is not sent the second leg (\(StandInHandler.deadSends))")
    check(ended.count == 1 && ended[0]?.code == NSURLErrorCancelled && wrong == 0, "the request ends once, cancelled, under its token: \(ended)")
    check(doomedLeft == [], "and is freed: \(doomedLeft)")
    check(HookNetwork.snapshot().count == 1, "and only the first leg went out: \(HookNetwork.snapshot())")

    // A new arming makes the next request build a new armed session; the old one is invalidated, none of its connections is used.
    stock = fresh()
    _ = fire(stock, "\(home)/ok")
    armForTests(identity: identity)
    _ = fire(stock, "\(home)/ok")
    log = HookNetwork.snapshot()
    check(log.count == 2 && session(log[0]) == "s1" && session(log[1]) == "s2", "another arming means a new session: \(log)")
    check(StandInHandler.invalidated == 1, "and the old armed session was invalidated (\(StandInHandler.invalidated))")
    ClientCertState.shared.disarm()
    _ = fire(stock, "\(home)/ok")
    check(HookNetwork.snapshot().last?.contains("session=s3") == true && HookNetwork.snapshot().last?.contains("certificate=none") == true, "a launch that arms nothing sends the origin through the shared session again, which answers no certificate request: \(HookNetwork.snapshot())")
    armForTests(identity: identity)
    _ = fire(stock, "\(home)/ok")
    check(HookNetwork.snapshot().last?.contains("session=s4") == true && HookNetwork.snapshot().last?.contains("certificate=sent") == true, "and arming it again builds another armed session, never the first: \(HookNetwork.snapshot())")

    // A new arming, and a request under it, come while an earlier request is being routed: that one joins the new armed session and does not replace it.
    stock = fresh()
    _ = fire(stock, "\(home)/ok")
    let running = TestTask()
    let late = LateRequest(url: URL(string: "\(home)/ok")!, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 10)
    late.onURL = {
        armForTests(identity: identity)
        _ = stock.send(URLRequest(url: URL(string: "\(home)/hang")!) as NSURLRequest, delegate: running)
    }
    let joined = TestTask()
    _ = stock.send(late, delegate: joined)
    check(joined.done.wait(timeout: .now() + 10) == .success && joined.finished == [nil], "a request routed during a new arming is answered: \(joined.finished)")
    check(StandInHandler.invalidated == 1, "only the armed session of the earlier arming was invalidated (\(StandInHandler.invalidated))")
    check(running.finished.isEmpty, "and the request already running under the new one goes on: \(running.finished)")
    log = HookNetwork.snapshot()
    check(log.filter { $0.contains("/ok") }.map(session) == ["s1", "s2"], "both run in the new armed session: \(log)")

    // Two sessions number their tasks alike: the end of one session's task says nothing about the other's.
    _ = fresh()
    let blank = URLRequest(url: URL(string: "\(home)/ok")!)
    let (sessionA, sessionB) = (URLSession(configuration: .ephemeral), URLSession(configuration: .ephemeral))
    let (oldTask, newTask) = (sessionA.dataTask(with: blank), sessionB.dataTask(with: blank))
    check(oldTask.taskIdentifier == newTask.taskIdentifier, "the two tasks have one number")
    ClientCertState.shared.noteChallenge(task: newTask, presented: true)
    ClientCertState.shared.taskFinished(url: blank.url, task: oldTask, error: URLError(.cancelled))
    ClientCertState.shared.taskFinished(url: blank.url, task: newTask, error: URLError(.networkConnectionLost))
    check(ClientCertState.shared.takeRefusal(origin: armedOrigin, since: 0) == "rejected", "a refusal is told by the task it happened to")
    sessionA.invalidateAndCancel(); sessionB.invalidateAndCancel()

    // The runtime going away (RCTNetworking.invalidate) takes the armed session with it.
    stock = fresh()
    _ = fire(stock, "\(home)/ok")
    stock.invalidate()
    check(StandInHandler.invalidated == 2, "invalidating the shared handler invalidates its armed one (\(StandInHandler.invalidated))")
    let after = TestTask()
    StandInHandler.deadSends = 0
    check(stock.send(URLRequest(url: URL(string: "\(home)/ok")!) as NSURLRequest, delegate: after) == nil, "and a request after that is not taken")
    check(StandInHandler.deadSends == 1, "by the shared handler, which gives React Native's answer to it (\(StandInHandler.deadSends))")

    // A different origin armed: the first one's requests go to the shared session, the new one's to the armed one.
    stock = fresh()
    ClientCertState.shared.arm(origin: other, key: nil)
    _ = fire(stock, "\(other)/final")
    _ = fire(stock, "\(home)/ok")
    log = HookNetwork.snapshot()
    check(log.count == 2 && session(log[0]) == "s1" && session(log[1]) == "s2" && log[1].contains("certificate=none"), "the armed session belongs to the armed origin only, the old origin is the shared session's and gets no identity: \(log)")
    ClientCertState.shared.disarm()
}
