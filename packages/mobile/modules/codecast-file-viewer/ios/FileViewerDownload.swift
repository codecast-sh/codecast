// One download for the viewer, in a session of its own.
//
// An ephemeral session shares nothing with the app's networking: no cookies, no
// cache, no stored credentials. The access headers JS hands over go on that one
// request. A redirect that leaves the first URL's exact origin, or comes back to
// it from elsewhere, is followed without them, and one that leaves https is not
// followed at all. The size is capped while it arrives, and the answer is
// checked before the file is kept: a page where a file should be (a proxy's
// sign-in), a size that is not the one the message named, a status that is not 200.
//
// A server that asks for a client certificate gets the identity the app is armed with, through
// `certificate` (the client certificate module's rule: only its own origin, for the first and the
// current URL alike). Every other challenge, the server's own trust included, goes to the system.
// The session lives only as long as the download, so nothing that presented the identity is shared
// with another download. Within one download that presented the identity, or began at the armed origin, a redirect that
// leaves the first URL's origin is carried by a session of its own (the first one is cancelled and invalidated, and the request the
// redirect named goes out in a new one), and the chain, once out, stays in that second session, back
// at the origin included. That second session presents nothing, whatever the app is armed for by then.
//
// The bytes are written as they come into a partial file in the open's own folder,
// and the file takes its name only when it is whole. A download task would keep its
// partial file in the system's tmp, where a kill leaves it and no sweep of ours
// reaches it. Here whatever a kill leaves is inside the folder the next launch empties.

import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif

enum FileViewerFailure: String, Error {
    case tooLarge = "too_large"
    case timeout
    case offline
    case notFound = "not_found"
    case denied
    case proxy
    case mismatch
    case http
    case insecure
    case certRequired = "cert_required"
    case certRejected = "cert_rejected"
    case cancelled
    case empty
    case damaged
    case unsupported
    case error
}

struct FileViewerRequest {
    let url: URL
    let headers: [String: String]
    let maxBytes: Int64
    let expectedSize: Int64?
    let timeout: TimeInterval
}

enum FileViewerOrigin {
    static func of(_ url: URL?) -> String? {
        guard let url, let scheme = url.scheme?.lowercased(), scheme == "http" || scheme == "https",
              let host = url.host?.lowercased(), !host.isEmpty else { return nil }
        let isDefault = (scheme == "https" && url.port == 443) || (scheme == "http" && url.port == 80)
        let shown = host.contains(":") && !host.hasPrefix("[") ? "[\(host)]" : host
        return "\(scheme)://\(shown)\(url.port.flatMap { isDefault ? nil : ":\($0)" } ?? "")"
    }

    /// The headers stay only while the request that was answered and the one that follows are both on the first URL's origin.
    static func keepsHeaders(first: URL?, current: URL?, next: URL?) -> Bool {
        guard let home = of(first) else { return false }
        return of(current) == home && of(next) == home
    }
}

/// What the download lends from the client certificate module (FileViewerCertificateLink): an answer to a
/// certificate request, and a reading of a failed request. Injected, so this file builds without that module.
struct FileViewerCertificate {
    /// `ask`: the server of an armed origin asked for a certificate on this request, and one was sent or not.
    typealias Ask = (presented: Bool, at: Date)
    var answer: (URLSessionTask, URLAuthenticationChallenge) -> (URLSession.AuthChallengeDisposition, URLCredential?, Ask?)
    /// Why a failed request to the armed origin was a refused certificate, or nil.
    var refusal: (Error, URLSessionTask, Ask?) -> FileViewerFailure?
    /// Whether the module is armed for this URL's origin, so the download may present the identity to it.
    var armed: (URL) -> Bool = { _ in false }
}

final class FileViewerDownload: NSObject, URLSessionDataDelegate {
    /// Lets a test change the session's configuration (a stand-in network). Nil in the app.
    static var configure: ((URLSessionConfiguration) -> Void)?
    /// Set by the module at launch (on every JS reload) and read on the delegate queues, so behind a lock.
    /// Nil: no challenge is answered here.
    static var certificate: FileViewerCertificate? {
        get { certificateLock.lock(); defer { certificateLock.unlock() }; return installedCertificate }
        set { certificateLock.lock(); installedCertificate = newValue; certificateLock.unlock() }
    }
    private static let certificateLock = NSLock()
    private static var installedCertificate: FileViewerCertificate?

    private let request: FileViewerRequest
    private let destination: URL
    private let partial: URL
    private let finish: (Result<URL, FileViewerFailure>) -> Void
    private var session: URLSession?
    private var task: URLSessionDataTask?
    private var letGo: URLSessionTask?
    private let lock = NSLock()
    private var failure: FileViewerFailure?
    private var ask: FileViewerCertificate.Ask?
    /// A response (its status line and headers) came for the current leg: from then on no error is a refused certificate.
    private var answered = false
    private var done = false
    /// The chain left the first URL's origin: the rest of it runs in the second session.
    private var handedOver = false
    /// The first session presented the identity. It decides a redirect that leaves, whatever is armed when that arrives.
    private var presented = false
    /// When the download began (system uptime): the time limit is for the whole chain, whichever session runs it.
    private var began: TimeInterval = 0
    // Touched only on the session's delegate queue (serial).
    private var handle: FileHandle?
    private var written: Int64 = 0

    init(request: FileViewerRequest, destination: URL, finish: @escaping (Result<URL, FileViewerFailure>) -> Void) {
        self.request = request
        self.destination = destination
        partial = destination.deletingLastPathComponent().appendingPathComponent(".part-\(UUID().uuidString)", isDirectory: false)
        self.finish = finish
        super.init()
    }

    /// A session for one stretch of the download's redirect chain: ephemeral, with nothing shared with any other.
    private func makeSession() -> URLSession {
        let now = ProcessInfo.processInfo.systemUptime
        if began == 0 { began = now }
        let config = URLSessionConfiguration.ephemeral
        config.urlCache = nil
        config.httpCookieStorage = nil
        config.httpShouldSetCookies = false
        config.urlCredentialStorage = nil
        config.timeoutIntervalForRequest = request.timeout
        config.timeoutIntervalForResource = max(max(request.timeout * 4, 120) - (now - began), 1)
        #if !os(Linux)
        config.waitsForConnectivity = false
        #endif
        Self.configure?(config)
        return URLSession(configuration: config, delegate: self, delegateQueue: nil)
    }

    /// Whether `task` is one that was let go of: the first leg's task, when a redirect moved the chain to a new session.
    private func isLetGo(_ task: URLSessionTask) -> Bool {
        lock.lock(); defer { lock.unlock() }
        return letGo === task
    }

    func start() {
        guard request.url.scheme?.lowercased() == "https" else { return complete(.failure(.insecure)) }
        let session = makeSession()
        var urlRequest = URLRequest(url: request.url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: request.timeout)
        for (name, value) in request.headers { urlRequest.setValue(value, forHTTPHeaderField: name) }
        let task = session.dataTask(with: urlRequest)
        lock.lock()
        if let early = failure {
            // Cancelled before it began, or while the session was being built: nothing is sent.
            lock.unlock()
            session.invalidateAndCancel()
            return complete(.failure(early))
        }
        self.session = session; self.task = task
        lock.unlock()
        task.resume()
    }

    func cancel() {
        fail(.cancelled)
    }

    private func fail(_ reason: FileViewerFailure) {
        lock.lock()
        if failure == nil { failure = reason }
        let task = self.task
        lock.unlock()
        task?.cancel()
    }

    private func complete(_ result: Result<URL, FileViewerFailure>) {
        lock.lock()
        if done { lock.unlock(); return }
        done = true
        let session = self.session
        self.session = nil; self.task = nil
        lock.unlock()
        session?.invalidateAndCancel()
        if case .failure = result { discardPartial() }
        finish(result)
    }

    /// What the answer so far says is wrong, or nil.
    private func problem(with response: HTTPURLResponse) -> FileViewerFailure? {
        switch response.statusCode {
        case 200: break
        case 404, 410: return .notFound
        case 401, 403, 407: return .denied
        default: return .http
        }
        // A sign-in page where a file should be: html is never what is asked for here.
        let type = (response.value(forHTTPHeaderField: "Content-Type") ?? "").lowercased()
        if type.hasPrefix("text/html") || type.hasPrefix("application/xhtml") { return .proxy }
        if response.expectedContentLength > request.maxBytes { return .tooLarge }
        return nil
    }

    // MARK: URLSessionDataDelegate

    func urlSession(_ session: URLSession, task: URLSessionTask, didReceive challenge: URLAuthenticationChallenge, completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void) {
        guard challenge.protectionSpace.authenticationMethod == NSURLAuthenticationMethodClientCertificate,
              let certificate = Self.certificate else { return completionHandler(.performDefaultHandling, nil) }
        // Once the chain left the first origin nothing is presented, also when the app is armed for its new host meanwhile.
        lock.lock(); let left = handedOver; lock.unlock()
        if left { return completionHandler(.performDefaultHandling, nil) }
        let answer = certificate.answer(task, challenge)
        if let asked = answer.2 {
            lock.lock()
            ask = asked
            if asked.presented { presented = true }
            lock.unlock()
        }
        completionHandler(answer.0, answer.1)
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
        guard request.url?.scheme?.lowercased() == "https" else {
            fail(.insecure)
            return completionHandler(nil)
        }
        guard !isLetGo(task) else { return completionHandler(nil) }
        // A new leg: what the last one was asked says nothing about this one.
        lock.lock(); ask = nil; answered = false; lock.unlock()
        if FileViewerOrigin.keepsHeaders(first: task.originalRequest?.url, current: task.currentRequest?.url ?? response.url, next: request.url) {
            return completionHandler(request)
        }
        var next = request
        for name in self.request.headers.keys { next.setValue(nil, forHTTPHeaderField: name) }
        lock.lock()
        let first = task.originalRequest?.url
        // What this download presented counts, not only what is armed now: a switch of server, a new certificate or its
        // removal may come between the certificate and the redirect.
        let leaving = !handedOver && (presented || first.map { Self.certificate?.armed($0) == true } == true)
            && FileViewerOrigin.of(request.url) != FileViewerOrigin.of(first)
        if !leaving { lock.unlock(); return completionHandler(next) }
        // Cancelled or failed meanwhile: neither session follows.
        if done || failure != nil { lock.unlock(); return completionHandler(nil) }
        // The chain leaves the first origin: what follows runs in a new session, whose connections never held the identity.
        handedOver = true
        let old = session
        let second = makeSession()
        let moved = second.dataTask(with: next)
        letGo = task
        self.session = second; self.task = moved
        lock.unlock()
        task.cancel()
        completionHandler(nil)
        old.invalidateAndCancel()
        moved.resume()
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive response: URLResponse, completionHandler: @escaping (URLSession.ResponseDisposition) -> Void) {
        guard !isLetGo(dataTask) else { return completionHandler(.cancel) }
        lock.lock(); answered = true; lock.unlock()
        guard let http = response as? HTTPURLResponse else {
            fail(.error)
            return completionHandler(.cancel)
        }
        if let reason = problem(with: http) {
            fail(reason)
            return completionHandler(.cancel)
        }
        guard FileManager.default.createFile(atPath: partial.path, contents: nil),
              let opened = try? FileHandle(forWritingTo: partial) else {
            fail(.error)
            return completionHandler(.cancel)
        }
        FileViewerFiles.protect(partial)
        handle = opened
        completionHandler(.allow)
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
        guard !isLetGo(dataTask) else { return }
        guard let handle else { return fail(.error) }
        // The bytes counted are the ones written: a compressed answer is capped by what it unpacks to.
        written += Int64(data.count)
        if written > request.maxBytes { return fail(.tooLarge) }
        do { try handle.write(contentsOf: data) } catch { fail(.error) }
    }

    /// Takes the finished partial file into its place, or says what is wrong with it.
    private func keep() -> FileViewerFailure? {
        try? handle?.close()
        handle = nil
        let size = (try? FileManager.default.attributesOfItem(atPath: partial.path)[.size] as? Int64) ?? nil
        guard let size else { return .error }
        if size > request.maxBytes { return .tooLarge }
        if let expected = request.expectedSize, size != expected { return .mismatch }
        do {
            try FileManager.default.moveItem(at: partial, to: destination)
            FileViewerFiles.protect(destination)
            return nil
        } catch {
            return .error
        }
    }

    private func discardPartial() {
        try? handle?.close()
        handle = nil
        try? FileManager.default.removeItem(at: partial)
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        // The end of a leg that was let go of (the chain moved to a new session) is not the end of the download.
        guard !isLetGo(task) else { return }
        lock.lock(); let reason = failure; lock.unlock()
        if let reason { return complete(.failure(reason)) }
        if let error {
            // A refusal comes during the handshake, or on the first read of a TLS 1.3 connection: before any response. A
            // chain that left was given no certificate by us, so what its server says about one is not ours to explain.
            lock.lock(); let asked = ask; let got = answered || handedOver; lock.unlock()
            if !got, let refused = Self.certificate?.refusal(error, task, asked) { return complete(.failure(refused)) }
        }
        if let error = error as? URLError {
            switch error.code {
            case .timedOut: return complete(.failure(.timeout))
            case .notConnectedToInternet, .networkConnectionLost, .cannotFindHost, .cannotConnectToHost, .dnsLookupFailed, .dataNotAllowed, .internationalRoamingOff:
                return complete(.failure(.offline))
            case .cancelled: return complete(.failure(.cancelled))
            default: return complete(.failure(.error))
            }
        }
        if error != nil { return complete(.failure(.error)) }
        if let reason = keep() { return complete(.failure(reason)) }
        complete(.success(destination))
    }
}
