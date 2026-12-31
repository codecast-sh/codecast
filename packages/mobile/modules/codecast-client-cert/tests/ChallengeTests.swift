// The rule for a client certificate request (ClientCertChallenge): the identity goes only to a request
// for the armed origin whose challenge, first URL and current URL are all that origin, and everything
// else is left to the system. The keychain is a stand-in, and the identity is a throwaway one that
// run.sh makes in the test's own folder and imports into memory only.

import Foundation
import Security

func testIdentity() -> OpenedIdentity {
    guard let path = ProcessInfo.processInfo.environment["CLIENT_CERT_TEST_P12"], let data = FileManager.default.contents(atPath: path) else {
        print("FAIL: no test identity (CLIENT_CERT_TEST_P12)")
        exit(1)
    }
    let options: [String: Any] = [kSecImportExportPassphrase as String: "test", kSecImportToMemoryOnly as String: true]
    var items: CFArray?
    guard SecPKCS12Import(data as CFData, options as CFDictionary, &items) == errSecSuccess,
          let first = (items as? [[String: Any]])?.first, let any = first[kSecImportItemIdentity as String] else {
        print("FAIL: the test identity did not import")
        exit(1)
    }
    return OpenedIdentity(identity: any as! SecIdentity, chain: [], info: info("Test Phone"), file: data, passphrase: "test")
}

let armedOrigin = "https://convex.example.com:8443"
let armedKey = "codecast.server_client_cert.convexexamplecom8443"

/// Arms the shared state for `armedOrigin` with (or without) an identity in a stand-in keychain.
func armForTests(identity: OpenedIdentity?, origin: String = armedOrigin) {
    let keychain = FakeKeychain()
    ClientCertStore.backing = keychain.backing
    ClientCertStore.opener = { _, _ in
        guard let identity else { throw ClientCertError.notP12 }
        return identity
    }
    if identity != nil {
        try? ClientCertStore.keep(file: Data([1]), passphrase: "", info: info("Test Phone"), as: armedKey, origin: origin)
    }
    ClientCertState.shared.arm(origin: origin, key: armedKey)
}

func runChallengeTests() {
    let identity = testIdentity()
    func url(_ text: String) -> URL { URL(string: text)! }
    let home = url("\(armedOrigin)/files/a.pdf")
    let method = NSURLAuthenticationMethodClientCertificate

    func answer(_ host: String, _ port: Int, method: String = method, scheme: String? = "https", original: URL?, current: URL?) -> ClientCertChallenge.Answer {
        ClientCertChallenge.answer(method: method, scheme: scheme, host: host, port: port, original: original, current: current)
    }
    func gets(_ a: ClientCertChallenge.Answer) -> Bool { a.disposition == .useCredential && a.credential != nil }
    func system(_ a: ClientCertChallenge.Answer) -> Bool { a.disposition == .performDefaultHandling && a.credential == nil }

    armForTests(identity: identity)

    let own = answer("convex.example.com", 8443, original: home, current: home)
    check(gets(own), "the armed origin's own request gets the identity")
    check(own.credential?.persistence == URLCredential.Persistence.none, "and it is never kept by the system")
    check(own.ask?.presented == true, "and the answer says a certificate was sent")

    let host = answer("other.example.com", 8443, original: url("https://other.example.com:8443/a"), current: url("https://other.example.com:8443/a"))
    check(system(host) && host.ask == nil, "another host gets nothing")
    let port = answer("convex.example.com", 9443, original: url("https://convex.example.com:9443/a"), current: url("https://convex.example.com:9443/a"))
    check(system(port) && port.ask == nil, "another port of the same host gets nothing")
    let plain = answer("convex.example.com", 8443, scheme: "http", original: url("http://convex.example.com:8443/a"), current: url("http://convex.example.com:8443/a"))
    check(system(plain), "http gets nothing, whatever the host")
    // The challenge names the server, and the request's URLs alone do not decide: a challenge from another
    // server (or port, or as plain http) on a request whose URLs are the armed origin gets nothing.
    check(system(answer("other.example.com", 8443, original: home, current: home)), "a challenge from another host on a request for ours gets nothing")
    check(system(answer("convex.example.com", 9443, original: home, current: home)), "a challenge from another port on a request for ours gets nothing")
    check(system(answer("convex.example.com", 8443, scheme: "http", original: home, current: home)), "a plain http challenge on a request for ours gets nothing")
    let wrongURL = answer("convex.example.com", 8443, original: url("http://convex.example.com:8443/a"), current: url("http://convex.example.com:8443/a"))
    check(system(wrongURL), "a challenge that says https for an http URL gets nothing")

    // A redirect away: the request began on the armed origin and now is elsewhere, so a certificate request
    // there (its challenge names the other server) is not answered, and neither is one that names ours.
    let away = url("https://other.example.com/landed")
    check(system(answer("other.example.com", 443, original: home, current: away)), "a redirect to another origin gets nothing there")
    check(system(answer("convex.example.com", 8443, original: home, current: away)), "a challenge for ours on a request now elsewhere gets nothing")
    // A request that began elsewhere and was redirected to the armed origin never gets it either.
    check(system(answer("convex.example.com", 8443, original: away, current: home)), "a request that began on another origin and came to ours gets nothing")
    // A chain that leaves and comes back ends on the armed origin with the first URL the armed origin: its own
    // identity goes to its own server (the access headers do not, see FileViewerOrigin).
    check(gets(answer("convex.example.com", 8443, original: home, current: url("\(armedOrigin)/final.pdf"))), "a chain that comes back to the armed origin presents its own identity there")

    // The server's own trust and every other kind of challenge stay with the system, identity or not.
    check(system(answer("convex.example.com", 8443, method: NSURLAuthenticationMethodServerTrust, original: home, current: home)), "the server's own trust is left to the system")
    check(system(answer("convex.example.com", 8443, method: NSURLAuthenticationMethodHTTPBasic, original: home, current: home)), "a password challenge is left to the system")

    // No identity: the server asked, nothing was sent, and the answer says so.
    armForTests(identity: nil)
    let none = answer("convex.example.com", 8443, original: home, current: home)
    check(system(none) && none.ask?.presented == false, "an armed origin with no identity presents nothing and says it asked")
    ClientCertState.shared.disarm()
    let unarmed = answer("convex.example.com", 8443, original: home, current: home)
    check(system(unarmed) && unarmed.ask == nil, "a launch that arms nothing presents nothing and records nothing")
    armForTests(identity: identity)

    // A refused identity: what a failed request says about the certificate, only for the armed origin.
    let now = Date()
    func refusal(_ error: NSError, _ target: URL? = home, from first: URL? = nil, presented: Bool? = true, secondsAgo: TimeInterval = 0) -> String? {
        ClientCertChallenge.refusal(of: error, original: first ?? target, current: target, ask: presented.map { ClientCertChallenge.Ask(presented: $0, at: now.addingTimeInterval(-secondsAgo)) })
    }
    func urlError(_ code: Int, alert: Int? = nil) -> NSError {
        NSError(domain: NSURLErrorDomain, code: code, userInfo: alert.map { ["_kCFStreamErrorCodeKey": NSNumber(value: $0)] } ?? [:])
    }
    check(refusal(urlError(NSURLErrorClientCertificateRejected)) == "rejected", "the system's 'certificate rejected' is a refusal")
    check(refusal(urlError(NSURLErrorClientCertificateRequired), presented: nil) == "required", "the system's 'certificate required' is a refusal even when no challenge came")
    check(refusal(urlError(NSURLErrorSecureConnectionFailed, alert: -9829)) == "rejected", "a peer alert about the certificate after one was sent is a refusal")
    check(refusal(urlError(NSURLErrorSecureConnectionFailed, alert: -9829), presented: false) == "required", "and one after none was sent says it was required")
    check(refusal(urlError(NSURLErrorNetworkConnectionLost), presented: false, secondsAgo: 1) == "required", "a connection closed right after the request for a certificate is a refusal")
    check(refusal(urlError(NSURLErrorNetworkConnectionLost), presented: false, secondsAgo: 30) == nil, "a connection lost long after it is not")
    check(refusal(urlError(NSURLErrorClientCertificateRejected), url("https://other.example.com/x")) == nil, "a refusal on another origin is not ours")
    check(refusal(urlError(NSURLErrorClientCertificateRejected), url("https://convex.example.com:9443/x")) == nil, "nor on another port")
    // A request that began elsewhere was given no identity, so its failure on our server is not a refusal of ours.
    check(refusal(urlError(NSURLErrorClientCertificateRequired), home, from: url("https://other.example.com/x")) == nil, "a request that began on another origin and ended on ours names no certificate")
    check(refusal(urlError(NSURLErrorNetworkConnectionLost), home, from: url("https://other.example.com/x"), presented: false, secondsAgo: 1) == nil, "nor does a lost connection there")
    check(refusal(urlError(NSURLErrorClientCertificateRequired), home, from: url("\(armedOrigin)/first")) == "required", "a request that began on ours and ended on ours still does")
    check(refusal(urlError(NSURLErrorServerCertificateUntrusted)) == nil, "an untrusted server certificate is not a refused identity")
    check(refusal(urlError(NSURLErrorNotConnectedToInternet)) == nil && refusal(urlError(NSURLErrorTimedOut)) == nil, "offline and a timeout are not either")
    check(refusal(NSError(domain: "other", code: NSURLErrorClientCertificateRejected)) == nil, "an error of another domain is not one")
    ClientCertState.shared.disarm()
}
