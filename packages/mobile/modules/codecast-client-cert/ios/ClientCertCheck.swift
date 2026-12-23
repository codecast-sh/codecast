// One request that proves a certificate to a server: the sign-in form's Check, a
// list refresh and the health check of the server the app is on.
//
// It runs in its own ephemeral URLSession, made for this request and invalidated
// when it is over, so it shares no connection, TLS session, cache or cookie with
// React Native's session. A wrong or removed certificate therefore cannot ride a
// connection the identity in use already opened, and the app's own requests
// never present the identity of a check. The session answers a client
// certificate request for the checked origin only (the challenge's server and
// the request's first and current URL all equal it), leaves the server's own
// trust to the system, and does not follow a redirect to another origin: the
// identity is not offered there, and neither are the headers the caller sent.

import Foundation

struct ClientCertCheckRequest {
    let url: URL
    let origin: String
    let method: String
    let headers: [String: String]
    let body: Data?
    let timeout: TimeInterval
}

struct ClientCertCheckResponse {
    let status: Int
    let headers: [String: String]
    let body: String
}

final class ClientCertCheck: NSObject, URLSessionTaskDelegate {
    /// A reply this long is not a server info answer or an error page.
    static let maxBody = 256 * 1024

    private let origin: String
    private let identity: OpenedIdentity?
    private let lock = NSLock()
    private var asked: (presented: Bool, at: Date)?
    private var running: ClientCertCheck?

    private init(origin: String, identity: OpenedIdentity?) {
        self.origin = origin
        self.identity = identity
    }

    /// Runs `request`, presenting `identity` to its origin. `completion` gets the
    /// response, or the code of what refused it: ERR_CERT_REQUIRED, ERR_CERT_REJECTED,
    /// or ERR_NETWORK for anything else.
    static func run(_ request: ClientCertCheckRequest, identity: OpenedIdentity?, completion: @escaping (Result<ClientCertCheckResponse, ClientCertError>) -> Void) {
        let check = ClientCertCheck(origin: request.origin, identity: identity)
        check.running = check
        let config = URLSessionConfiguration.ephemeral
        config.urlCache = nil
        config.httpCookieStorage = nil
        config.httpShouldSetCookies = false
        config.requestCachePolicy = .reloadIgnoringLocalAndRemoteCacheData
        config.waitsForConnectivity = false
        config.timeoutIntervalForRequest = request.timeout
        config.timeoutIntervalForResource = request.timeout
        let session = URLSession(configuration: config, delegate: check, delegateQueue: nil)
        var urlRequest = URLRequest(url: request.url, cachePolicy: .reloadIgnoringLocalAndRemoteCacheData, timeoutInterval: request.timeout)
        urlRequest.httpMethod = request.method
        urlRequest.httpBody = request.body
        for (name, value) in request.headers { urlRequest.setValue(value, forHTTPHeaderField: name) }
        let task = session.dataTask(with: urlRequest) { data, response, error in
            defer {
                session.finishTasksAndInvalidate()
                check.running = nil
            }
            if let error {
                check.lock.lock()
                let ask = check.asked
                check.lock.unlock()
                let kind = ClientCertState.refusalKind(error as NSError, ask: ask, now: Date())
                switch kind {
                case .required: completion(.failure(ClientCertError.certRequired))
                case .rejected: completion(.failure(ClientCertError.certRejected))
                case nil: completion(.failure(ClientCertError.network))
                }
                return
            }
            guard let http = response as? HTTPURLResponse else { return completion(.failure(ClientCertError.network)) }
            var headers: [String: String] = [:]
            for (name, value) in http.allHeaderFields {
                if let name = name as? String, let value = value as? String { headers[name.lowercased()] = value }
            }
            let bytes = (data ?? Data()).prefix(maxBody)
            completion(.success(ClientCertCheckResponse(status: http.statusCode, headers: headers, body: String(decoding: bytes, as: UTF8.self))))
        }
        task.resume()
    }

    // MARK: - URLSessionTaskDelegate

    func urlSession(_ session: URLSession, task: URLSessionTask, didReceive challenge: URLAuthenticationChallenge, completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void) {
        let space = challenge.protectionSpace
        guard space.authenticationMethod == NSURLAuthenticationMethodClientCertificate,
              space.protocol == "https" || space.protocol == nil,
              ClientCertOrigin.of(URL(string: ClientCertOrigin.format(host: space.host, port: space.port))) == origin,
              ClientCertOrigin.of(task.currentRequest?.url) == origin,
              ClientCertOrigin.of(task.originalRequest?.url) == origin
        else { return completionHandler(.performDefaultHandling, nil) }
        lock.lock()
        asked = (identity != nil, Date())
        lock.unlock()
        guard let identity else { return completionHandler(.performDefaultHandling, nil) }
        completionHandler(.useCredential, URLCredential(identity: identity.identity, certificates: identity.chain.isEmpty ? nil : identity.chain, persistence: .none))
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
        // Another origin gets neither the identity nor the caller's headers: the
        // redirect is not followed, and its response is what the caller sees.
        completionHandler(ClientCertOrigin.of(request.url) == origin ? request : nil)
    }
}
