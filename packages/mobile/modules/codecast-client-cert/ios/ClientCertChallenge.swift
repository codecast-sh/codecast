// The rule for answering a client certificate request, in one place: the fetch hook
// (ClientCertHooks) and the file viewer's download session both ask it. The identity
// goes only to a request for the armed origin whose challenge, first URL and current
// URL are all that origin. Anything else is left to the system, the server's own
// trust included, as if no one had answered.
//
// This is the entry point other pods may use, so it is public and small.

import Foundation

public enum ClientCertChallenge {
    /// The server of a request asked for a certificate, and one was or was not sent.
    public struct Ask {
        public let presented: Bool
        public let at: Date
        public init(presented: Bool, at: Date) {
            self.presented = presented
            self.at = at
        }
    }

    public struct Answer {
        public let disposition: URLSession.AuthChallengeDisposition
        public let credential: URLCredential?
        /// Set only when an armed origin asked for a certificate on its own request.
        public let ask: Ask?
    }

    public static func answer(task: URLSessionTask, challenge: URLAuthenticationChallenge) -> Answer {
        let space = challenge.protectionSpace
        return answer(method: space.authenticationMethod, scheme: space.protocol, host: space.host, port: space.port,
                      original: task.originalRequest?.url, current: task.currentRequest?.url)
    }

    static func answer(method: String, scheme: String?, host: String, port: Int, original: URL?, current: URL?) -> Answer {
        let system = Answer(disposition: .performDefaultHandling, credential: nil, ask: nil)
        guard method == NSURLAuthenticationMethodClientCertificate,
              scheme == "https" || scheme == nil,
              let asked = ClientCertOrigin.of(URL(string: ClientCertOrigin.format(host: host, port: port)))
        else { return system }
        guard ClientCertOrigin.of(current) == asked, ClientCertOrigin.of(original) == asked else { return system }
        let found = ClientCertState.shared.lookup(origin: asked)
        let ask = found.armed ? Ask(presented: found.identity != nil, at: Date()) : nil
        guard let opened = found.identity else { return Answer(disposition: .performDefaultHandling, credential: nil, ask: ask) }
        // .none: the identity is never kept by the system for later requests.
        let credential = URLCredential(identity: opened.identity, certificates: opened.chain.isEmpty ? nil : opened.chain, persistence: .none)
        return Answer(disposition: .useCredential, credential: credential, ask: ask)
    }

    /// Whether `url` is for the armed origin: a request that begins there may be given the identity.
    public static func isArmed(url: URL?) -> Bool {
        ClientCertOrigin.of(url).map { ClientCertState.shared.isArmed($0) } ?? false
    }

    /// "required" or "rejected" when `error`, the end of a request to the armed
    /// origin, says its server wanted a certificate and had none or turned the one
    /// it got down (ClientCertState.refusalKind); nil for anything else, and for a
    /// request that began or ended on another origin (the identity went to neither).
    public static func refusal(of error: Error, task: URLSessionTask, ask: Ask?) -> String? {
        refusal(of: error, original: task.originalRequest?.url, current: task.currentRequest?.url ?? task.originalRequest?.url, ask: ask)
    }

    static func refusal(of error: Error, original: URL?, current: URL?, ask: Ask?) -> String? {
        guard let origin = ClientCertOrigin.of(current), ClientCertOrigin.of(original) == origin, ClientCertState.shared.isArmed(origin) else { return nil }
        return ClientCertState.refusalKind(error as NSError, ask: ask.map { ($0.presented, $0.at) }, now: Date())?.rawValue
    }
}
