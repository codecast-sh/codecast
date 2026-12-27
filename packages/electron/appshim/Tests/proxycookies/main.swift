import Foundation

// Built with Sources/ProxyCookies.swift and Sources/HostState.swift by swift.test.js; exits nonzero on a failure.
var failures = 0
func expect(_ ok: Bool, _ label: String) {
    if !ok { failures += 1; print("FAIL: \(label)") }
}

let host = "pages.example.com"
let now = Date(timeIntervalSince1970: 1_800_000_000)
// A fake value built at run time: no token-shaped literal lives in the source.
let secret = "session-" + String(1234567890, radix: 16)
func good(_ extra: [String: Any] = [:]) -> [String: Any] {
    var c: [String: Any] = ["name": "CAS", "value": secret, "path": "/", "secure": true, "httpOnly": true]
    for (k, v) in extra { c[k] = v }
    return c
}
func ok(_ cookies: [[String: Any]], host answerHost: String = host) -> [String: Any] {
    ["id": 1, "ok": true, "value": ["state": "ok", "cookies": cookies, "host": answerHost]]
}

// ── a cookie is for the page host only, and https only ──
let c = ProxyCookies.cookie(from: good(), host: "Pages.Example.COM", now: now)
expect(c != nil, "a good cookie is read")
expect(c?.domain == host, "its domain is the page host, in lower case, with no leading dot (host only)")
expect(c?.path == "/" && c?.name == "CAS" && c?.value == secret, "name, value and path")
expect(c?.isSecure == true, "always Secure")
expect(c?.isHTTPOnly == true, "HttpOnly kept")
expect(c?.isSessionOnly == true, "no date: a session cookie")
let sub = ProxyCookies.cookie(from: good(["path": "/cli/a"]), host: host, now: now)
expect(sub?.path == "/cli/a", "a path is kept")
expect(ProxyCookies.cookie(from: good(["path": "cli"]), host: host, now: now)?.path == "/", "a path that is no path becomes the root")
expect(ProxyCookies.cookie(from: good(["domain": "example.com"]), host: host, now: now)?.domain == host, "a Domain in the answer is never used")
expect(ProxyCookies.cookie(from: good(["expires": (now.timeIntervalSince1970 + 600) * 1000]), host: host, now: now)?.expiresDate != nil, "a lifetime is kept")
expect(ProxyCookies.cookie(from: good(["expires": (now.timeIntervalSince1970 - 5) * 1000]), host: host, now: now) == nil, "an expired cookie is dropped")
expect(ProxyCookies.cookie(from: ["value": "x"], host: host, now: now) == nil, "no name, no cookie")
expect(ProxyCookies.cookie(from: ["name": "", "value": "x"], host: host, now: now) == nil, "an empty name, no cookie")

// ── a reply ──
if case .cookies(let list) = ProxyCookies.reply(from: ok([good()]), pageHost: host, now: now) {
    expect(list.count == 1 && list[0].domain == host, "a reply with a cookie")
} else { expect(false, "a reply with a cookie") }
if case .stop = ProxyCookies.reply(from: ok([good()], host: "other.example.com"), pageHost: host, now: now) {} else { expect(false, "a cookie for another host is a stop, never set") }
if case .cookies = ProxyCookies.reply(from: ok([good()], host: "PAGES.example.com"), pageHost: host, now: now) {} else { expect(false, "the host compares without case") }
if case .stop = ProxyCookies.reply(from: ok([]), pageHost: host, now: now) {} else { expect(false, "no cookie is a stop") }
if case .stop = ProxyCookies.reply(from: ok([["name": "", "value": "x"]]), pageHost: host, now: now) {} else { expect(false, "no usable cookie is a stop") }
if case .cookies(let many) = ProxyCookies.reply(from: ok((0..<30).map { good(["name": "c\($0)"]) }), pageHost: host, now: now) {
    expect(many.count == ProxyCookies.maxCookies, "no more than the most")
} else { expect(false, "many cookies") }
if case .unavailable = ProxyCookies.reply(from: ["ok": false, "code": "failed", "message": "lost the connection to Codecast"], pageHost: host, now: now) {} else { expect(false, "no answer changes nothing") }
if case .unavailable = ProxyCookies.reply(from: ["id": 1, "ok": true], pageHost: host, now: now) {} else { expect(false, "an answer with no value changes nothing") }
if case .locked = ProxyCookies.reply(from: ["ok": true, "value": ["state": "locked"]], pageHost: host, now: now) {} else { expect(false, "Codecast's own gate leaves the page as it is") }
let words: [String: Any] = ["state": "headers-gone", "title": "Access headers removed", "detail": "Vitals needs the access headers for pages.example.com.", "headers": true]
if case .stop(let n) = ProxyCookies.reply(from: ["ok": true, "value": words], pageHost: host, now: now) {
    expect(n.state == "headers-gone" && n.title == "Access headers removed" && n.headers, "a stop carries the host's words and control")
    expect(HostState.proxy(n).title == "Access headers removed" && HostState.proxy(n).detail(app: "Vitals").contains("pages.example.com"), "the cover shows them")
    expect(HostState.proxy(n).action == "Open Access Headers", "with the Access Headers control")
} else { expect(false, "a stop") }
if case .stop(let n) = ProxyCookies.reply(from: ["ok": true, "value": ["state": "no-cookie", "title": "t", "detail": "d"]], pageHost: host, now: now) {
    expect(!n.headers && HostState.proxy(n).action == "Try Again", "a stop with no control of its own offers to try again")
} else { expect(false, "no-cookie stop") }

// ── host-access events ──
expect(ProxyCookies.notice(fromEvent: ["state": "ok"]) == nil, "ok: the app may open")
expect(ProxyCookies.notice(fromEvent: words)?.state == "headers-gone", "a stop")
expect(ProxyCookies.notice(fromEvent: NSNull()) == ProxyNotice.unknown, "an event that says nothing stops the app: it does not open on a guess")
expect(HostState.cover(host: .ready, page: .proxy(.unknown)) == .proxy(.unknown), "the proxy cover is the page's")
expect(HostState.cover(host: .notRunning, page: .proxy(.unknown)) == .notRunning, "Codecast's state still comes first")

// ── what counts as a refusal ──
expect(ProxyCookies.isRefusal(status: 401) && ProxyCookies.isRefusal(status: 403), "401 and 403")
expect(!ProxyCookies.isRefusal(status: 200) && !ProxyCookies.isRefusal(status: 404) && !ProxyCookies.isRefusal(status: 500) && !ProxyCookies.isRefusal(status: 302), "nothing else")
func signIn(other: Bool = true, byLink: Bool = false, loading: Bool = false, provisional: Bool = false) -> Bool {
    ProxyCookies.isSignInRedirect(toOtherHost: other, byLink: byLink, loading: loading, provisional: provisional)
}
expect(signIn(loading: true, provisional: true), "a redirect to another host while the page loads is the proxy's sign-in")
expect(signIn(byLink: true, loading: true, provisional: true), "so is the redirect of a link inside the page, which keeps its type")
expect(signIn(loading: true), "a page still loading that sends itself away is a sign-in page that moves on by script")
expect(!signIn(byLink: true) && !signIn(byLink: true, loading: true), "a clicked link to another site is not, loaded or loading")
expect(!signIn(), "a loaded page sending itself away is not")
expect(!signIn(other: false, loading: true, provisional: true), "a move inside the page is not")

// ── what the store may not keep ──
func stored(_ name: String, _ domain: String, path: String = "/") -> HTTPCookie {
    HTTPCookie(properties: [.name: name, .value: secret, .domain: domain, .path: path, .secure: "TRUE"])!
}
let handed = stored("CAS", host)
let jar = [handed, stored("CAS", "." + host), stored("slide", host), stored("wide", ".example.com"), stored("wider", ".COM"), stored("site", ".other.test"), stored("near", ".ages.example.com")]
func names(_ cookies: [HTTPCookie]) -> [String] { cookies.map { "\($0.name)@\($0.domain.lowercased())" } }
expect(names(ProxyCookies.unwanted(jar, pageHost: "Pages.example.com", held: [handed], all: false)) == ["wide@.example.com", "wider@.com"], "while the app runs only a cookie for a parent of the page host goes")
expect(ProxyCookies.unwanted(jar, pageHost: host, held: [], all: true).count == jar.count, "a stop leaves nothing, the proxy's own renewals and the page's cookies included")
expect(ProxyCookies.unwanted(jar, pageHost: host, held: [handed], all: true).count == jar.count - 1, "a stop's sweep that ends after a new cookie came in leaves that one")

// ── the state: one ask at a time, one report for one refusal, no loop ──
var s = ProxyState()
expect(s.shouldAskOnConnect, "a fresh app asks when it connects")
expect(s.beginAsk(), "the first ask starts")
expect(!s.beginAsk(), "a second ask while one runs does not")
expect(!s.shouldAskOnConnect, "connecting while it asks asks nothing more")
expect(!s.shouldReportRefusal, "a refusal before the cookie is in is the same refusal")
s.endAsk()
let installed = ProxyCookies.cookie(from: good(), host: host, now: now)!
expect(s.install([installed]).isEmpty && s.installing && !s.ready && !s.stopped, "the first cookie goes in, nothing old to delete, and nothing loads yet")
expect(!s.shouldAskOnConnect && !s.beginAsk() && !s.shouldReportRefusal, "while it goes in nothing asks")
expect(s.stored(s.turn) && s.ready && !s.installing, "it is in the store: the page may load")
expect(!s.stored(s.turn), "once")
expect(!s.shouldAskOnConnect, "reconnecting with the cookie in use asks nothing")
expect(s.shouldReportRefusal, "with the cookie in use a refusal is reported")
expect(s.beginAsk(), "a retry runs")
expect(!s.shouldReportRefusal, "more refusals while the retry runs are the same refusal")
s.endAsk()
expect(s.shouldReportRefusal, "after the retry's answer a new refusal is reported, and Codecast's rule (one retry, then the message) answers it")
expect(s.install([installed]).isEmpty, "a new cookie of the same name takes the old one's place: a delete could take the new one away")
expect(s.stored(s.turn), "and it loads the page")
let renamed = ProxyCookies.cookie(from: good(["name": "CAS2"]), host: host, now: now)!
let elsewhere = ProxyCookies.cookie(from: good(["path": "/cli"]), host: host, now: now)!
expect(s.install([renamed, elsewhere]).map(\.name) == ["CAS"], "an old cookie that no new one replaces is handed back for deletion")
expect(s.install([installed]).count == 2, "so are two, one of the same name for another path")
expect(s.stored(s.turn), "and loads the page")
expect(s.drop(stopping: true).count == 1 && s.held.isEmpty, "a stop hands back the cookie and holds none")
expect(s.stopped && !s.ready && !s.shouldReportRefusal, "stopped: no report")
expect(!s.shouldAskOnConnect, "stopped: reconnecting asks nothing, Codecast says when it may open")
expect(s.drop(stopping: true).isEmpty, "a second stop has nothing left to delete")
expect(s.install([installed]).isEmpty && !s.stopped && s.stored(s.turn) && s.ready, "a new cookie takes the app out of the stop")

// ── a stop between the answer and the store ──
var late = ProxyState()
_ = late.install([installed])
let first = late.turn
expect(late.drop(stopping: true).count == 1, "the cookie on its way in is handed back for deletion")
expect(!late.stored(first) && !late.ready && late.stopped && !late.installing, "a stop before the cookie is in the store: nothing loads")
_ = late.install([installed])
expect(!late.stored(first) && late.installing, "the old install does not finish the new one")
expect(late.stored(late.turn) && late.ready, "the new one does")

// ── the watcher of refused files says nothing but a status ──
expect(ProxyWatch.script.contains("castProxy") && ProxyWatch.script.contains("responseStatus"), "the watcher reads timings and posts to its handler")
expect(!ProxyWatch.script.contains("document.cookie") && !ProxyWatch.script.contains("localStorage"), "it reads no cookie or storage")
expect(ProxyWatch.handlerName == "castProxy", "its handler name")

if failures > 0 { exit(1) }
print("ok")
