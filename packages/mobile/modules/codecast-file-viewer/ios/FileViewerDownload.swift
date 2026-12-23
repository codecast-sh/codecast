// One download for the viewer, in a session of its own.
//
// An ephemeral session shares nothing with the app's networking: no cookies, no
// cache, no stored credentials. The access headers JS hands over go on that one
// request. A redirect that leaves the first URL's exact origin, or comes back to
// it from elsewhere, is followed without them, and one that leaves https is not
// followed at all. The size is capped while it arrives, and the answer is
// checked before the file is kept: a page where a file should be (a proxy's
// sign-in), a size that is not the one the message named, a status that is not 200.

import Foundation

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

final class FileViewerDownload: NSObject, URLSessionDownloadDelegate {
    private let request: FileViewerRequest
    private let destination: URL
    private let finish: (Result<URL, FileViewerFailure>) -> Void
    private var session: URLSession?
    private var task: URLSessionDownloadTask?
    private let lock = NSLock()
    private var failure: FileViewerFailure?
    private var moved = false
    private var done = false

    init(request: FileViewerRequest, destination: URL, finish: @escaping (Result<URL, FileViewerFailure>) -> Void) {
        self.request = request
        self.destination = destination
        self.finish = finish
        super.init()
    }

    func start() {
        guard request.url.scheme?.lowercased() == "https" else { return complete(.failure(.insecure)) }
        let config = URLSessionConfiguration.ephemeral
        config.urlCache = nil
        config.httpCookieStorage = nil
        config.httpShouldSetCookies = false
        config.timeoutIntervalForRequest = request.timeout
        config.timeoutIntervalForResource = max(request.timeout * 4, 120)
        config.waitsForConnectivity = false
        let session = URLSession(configuration: config, delegate: self, delegateQueue: nil)
        var urlRequest = URLRequest(url: request.url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: request.timeout)
        for (name, value) in request.headers { urlRequest.setValue(value, forHTTPHeaderField: name) }
        let task = session.downloadTask(with: urlRequest)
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

    // MARK: URLSessionDownloadDelegate

    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
        guard request.url?.scheme?.lowercased() == "https" else {
            fail(.insecure)
            return completionHandler(nil)
        }
        if FileViewerOrigin.keepsHeaders(first: task.originalRequest?.url, current: task.currentRequest?.url ?? response.url, next: request.url) {
            return completionHandler(request)
        }
        var next = request
        for name in self.request.headers.keys { next.setValue(nil, forHTTPHeaderField: name) }
        completionHandler(next)
    }

    func urlSession(_ session: URLSession, downloadTask: URLSessionDownloadTask, didWriteData bytesWritten: Int64, totalBytesWritten: Int64, totalBytesExpectedToWrite: Int64) {
        if let response = downloadTask.response as? HTTPURLResponse, let reason = problem(with: response) { return fail(reason) }
        if totalBytesWritten > request.maxBytes { fail(.tooLarge) }
    }

    func urlSession(_ session: URLSession, downloadTask: URLSessionDownloadTask, didFinishDownloadingTo location: URL) {
        guard let response = downloadTask.response as? HTTPURLResponse else { return fail(.error) }
        if let reason = problem(with: response) { return fail(reason) }
        let size = (try? FileManager.default.attributesOfItem(atPath: location.path)[.size] as? Int64) ?? nil
        guard let size else { return fail(.error) }
        if size > request.maxBytes { return fail(.tooLarge) }
        if let expected = request.expectedSize, size != expected { return fail(.mismatch) }
        do {
            try FileManager.default.moveItem(at: location, to: destination)
            FileViewerFiles.protect(destination)
            lock.lock(); moved = true; lock.unlock()
        } catch {
            fail(.error)
        }
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        lock.lock(); let reason = failure; let kept = moved; lock.unlock()
        if let reason { return complete(.failure(reason)) }
        if let error = error as? URLError {
            switch error.code {
            case .timedOut: return complete(.failure(.timeout))
            case .notConnectedToInternet, .networkConnectionLost, .cannotFindHost, .cannotConnectToHost, .dnsLookupFailed, .dataNotAllowed, .internationalRoamingOff:
                return complete(.failure(.offline))
            case .cancelled: return complete(.failure(.cancelled))
            default: return complete(.failure(.error))
            }
        }
        if error != nil || !kept { return complete(.failure(.error)) }
        complete(.success(destination))
    }
}
