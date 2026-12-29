import Foundation

/// The shim's side of an app from a self-hosted server behind an access proxy
/// (docs/architecture/installed-apps.md, "Apps from your own server > macOS").
///
/// A WKWebView cannot add headers to the files its page loads, so Codecast sends
/// the saved access headers itself and hands the shim only the cookie the proxy
/// answers with. The shim keeps it in memory: the app's web views use a data
/// store that writes nothing to disk (ProxyPage.swift), and the cookie reaches it
/// from here, never from a file. Every decision (which cookies, what to say, when
/// to ask again) is made in Codecast's JavaScript (installedApps/macHost.js,
/// serverPages.js); this file only reads the answer. Foundation only, so
/// Tests/proxycookies compiles it alone. Nothing here logs a cookie.

/// What a cover says when Codecast stopped the app: words and the one control.
struct ProxyNotice: Equatable {
    /// Why, as the host named it ("headers-gone", "proxy", "no-cookie", ...).
    let state: String
    let title: String
    let detail: String
    /// The control opens Access Headers; otherwise it asks again.
    let headers: Bool

    static let unknown = ProxyNotice(state: "failed", title: "The app can't open",
                                     detail: "Codecast could not get the proxy's cookie.", headers: false)
}

/// What the host's answer to a cookie ask means for the shim.
enum ProxyReply {
    /// Cookies for the page host: put them in the store, then load the page.
    case cookies([HTTPCookie])
    /// Codecast says the app may not open (its words): drop the cookie and stop the page.
    case stop(ProxyNotice)
    /// The refusal was Codecast's own locked page (a team gate), not the proxy: leave the page as it is.
    case locked
    /// No answer (Codecast is not there, the connection dropped): nothing changes, and
    /// the connection coming back asks again.
    case unavailable
}

enum ProxyCookies {
    /// Cookies the host may hand over, at most.
    static let maxCookies = 8

    /// The reply to "proxy-cookies" or "proxy-retry", from the socket's envelope
    /// ({id, ok, value}). Cookies are accepted only for `pageHost`: an answer that
    /// names another host, or carries nothing usable, is a stop.
    static func reply(from message: [String: Any], pageHost: String, now: Date = Date()) -> ProxyReply {
        guard message["ok"] as? Bool == true, let value = message["value"] as? [String: Any],
              let state = value["state"] as? String else { return .unavailable }
        if state == "locked" { return .locked }
        if state != "ok" { return .stop(notice(from: value)) }
        guard (value["host"] as? String)?.lowercased() == pageHost.lowercased(),
              let list = value["cookies"] as? [[String: Any]] else { return .stop(.unknown) }
        let cookies = list.prefix(maxCookies).compactMap { cookie(from: $0, host: pageHost, now: now) }
        return cookies.isEmpty ? .stop(.unknown) : .cookies(Array(cookies))
    }

    /// The notice a `host-access` event carries, or nil when it says the app may open again.
    static func notice(fromEvent data: Any) -> ProxyNotice? {
        guard let dict = data as? [String: Any], let state = dict["state"] as? String else { return .unknown }
        return state == "ok" ? nil : notice(from: dict)
    }

    private static func notice(from dict: [String: Any]) -> ProxyNotice {
        ProxyNotice(state: dict["state"] as? String ?? "failed",
                    title: dict["title"] as? String ?? ProxyNotice.unknown.title,
                    detail: dict["detail"] as? String ?? ProxyNotice.unknown.detail,
                    headers: dict["headers"] as? Bool ?? false)
    }

    /// One cookie as the host wrote it: {name, value, path, httpOnly, sameSite, expires (ms)}.
    /// It is always for the page host alone (no leading dot, so host-only) and always
    /// Secure; the page host is https. A cookie already past its date is dropped.
    static func cookie(from dict: [String: Any], host: String, now: Date = Date()) -> HTTPCookie? {
        guard let name = dict["name"] as? String, !name.isEmpty, let value = dict["value"] as? String else { return nil }
        let path = (dict["path"] as? String).flatMap { $0.hasPrefix("/") ? $0 : nil } ?? "/"
        var properties: [HTTPCookiePropertyKey: Any] = [
            .name: name, .value: value, .domain: host.lowercased(), .path: path, .secure: "TRUE",
        ]
        if dict["httpOnly"] as? Bool == true { properties[HTTPCookiePropertyKey("HttpOnly")] = "TRUE" }
        if let ms = (dict["expires"] as? NSNumber)?.doubleValue {
            let date = Date(timeIntervalSince1970: ms / 1000)
            if date <= now { return nil }
            properties[.expires] = date
        }
        switch dict["sameSite"] as? String {
        case "lax": properties[.sameSitePolicy] = HTTPCookieStringPolicy.sameSiteLax.rawValue
        case "strict": properties[.sameSitePolicy] = HTTPCookieStringPolicy.sameSiteStrict.rawValue
        default: break
        }
        return HTTPCookie(properties: properties)
    }

    /// A status the proxy answers a request that lacks its pass with. (Codecast's own
    /// team gate is a 403 too: the host tells the two apart when it is asked.)
    static func isRefusal(status: Int) -> Bool { status == 401 || status == 403 }

    /// Whether the main frame going to another host is the proxy sending the person to
    /// sign in. Either the request the frame made is still unanswered (`provisional`), so
    /// this is where it was redirected, whatever started it: a link inside the page keeps
    /// its "link" type through the redirect. Or the page is still `loading` and sends
    /// itself away with no click, as a sign-in page that moves on by script does. It is a
    /// refusal: the shim never opens the proxy's sign-in page and never tries another address.
    static func isSignInRedirect(toOtherHost other: Bool, byLink: Bool, loading: Bool, provisional: Bool) -> Bool {
        other && (provisional || (loading && !byLink))
    }

    /// Whether two cookies take the same place in the store: setting one replaces the other,
    /// and deleting one deletes whichever of them is there.
    static func samePlace(_ a: HTTPCookie, _ b: HTTPCookie) -> Bool { a.name == b.name && a.path == b.path && a.domain == b.domain }

    /// The old cookies to delete when `new` ones go in: only those `new` does not replace. The
    /// store does not promise to finish a delete before a set that follows it, so deleting the
    /// old one of the same place could take the new one away.
    static func stale(_ old: [HTTPCookie], replacedBy new: [HTTPCookie]) -> [HTTPCookie] {
        old.filter { cookie in !new.contains { samePlace($0, cookie) } }
    }

    /// The cookies of the app's store that have to go. A proxy can set cookies on the
    /// app's own requests too, a sliding renewal for one, and those come straight from the
    /// network, past the rules the handed-over ones were held to.
    /// `all` (the app is stopped, or holds no cookie yet): everything but `held`, the page's
    /// own cookies included. Otherwise only a cookie for a parent of the page host, which
    /// would open more than the page host. One with no Domain, or with the page host as
    /// its Domain, stays, and so does one of another site.
    static func unwanted(_ cookies: [HTTPCookie], pageHost: String, held: [HTTPCookie], all: Bool) -> [HTTPCookie] {
        let page = pageHost.lowercased()
        return cookies.filter { cookie in
            if all { return !held.contains { samePlace($0, cookie) } }
            let domain = cookie.domain.lowercased().trimmingCharacters(in: CharacterSet(charactersIn: "."))
            return domain != page && page.hasSuffix("." + domain)
        }
    }

    /// The cookie names and nothing else, for a log line: never a value. (The shim logs counts only.)
    static func summary(_ cookies: [HTTPCookie]) -> String { "\(cookies.count) cookie(s)" }
}

/// What the shim holds and is doing about the proxy cookie. Plain values and no
/// timers: ProxyPage.swift acts on what it returns, and Tests/proxycookies drives it.
struct ProxyState {
    /// The cookies this process put in the store; only here and in the store, in memory.
    private(set) var held: [HTTPCookie] = []
    /// A request to Codecast is in flight: a second refusal in that time is the same refusal.
    private(set) var asking = false
    /// Cookies are on their way into the store; the page may not load yet.
    private(set) var installing = false
    /// Cookies are in the store and the page was told to load.
    private(set) var ready = false
    /// A cover with the host's words is up, and nothing loads until the host or the person says so.
    private(set) var stopped = false
    /// Counts installs and stops, so that an install knows whether it is still the current one.
    private(set) var turn = 0

    /// Starts a request, or false when one is already running or its cookies are going in.
    mutating func beginAsk() -> Bool {
        if asking || installing { return false }
        asking = true
        return true
    }

    mutating func endAsk() { asking = false }

    /// A refusal of the page or one of its files is worth telling Codecast: only while the
    /// cookie is in use, with no request running, and no cover up. Anything else is the
    /// same refusal seen again, or one the person already has the words for. So one
    /// refusal makes one request, and a refusal of what that request answers waits for
    /// Codecast's own rule (macHost.js: one retry, then the message), never a loop here.
    var shouldReportRefusal: Bool { ready && !asking && !stopped }

    /// The answer was cookies: they replace the held ones. The ones they do not take the place of are returned for deletion.
    /// Nothing loads until `stored` says they are in the store.
    mutating func install(_ cookies: [HTTPCookie]) -> [HTTPCookie] {
        let old = held
        held = cookies
        turn += 1
        installing = true
        ready = false
        stopped = false
        return ProxyCookies.stale(old, replacedBy: cookies)
    }

    /// The cookies of the install `turn` are in the store: true when the page may load now,
    /// false when a stop or another install came in between.
    mutating func stored(_ turn: Int) -> Bool {
        guard installing, turn == self.turn else { return false }
        installing = false
        ready = true
        return true
    }

    /// The cookie goes (headers removed, a stop): everything held is returned for deletion.
    mutating func drop(stopping: Bool) -> [HTTPCookie] {
        let old = held
        held = []
        turn += 1
        installing = false
        ready = false
        stopped = stopping
        return old
    }

    /// The connection to Codecast came (back): ask unless the cookie is in use, a cover is up
    /// (Codecast pushes `host-access` when that changes), or a request is already running.
    var shouldAskOnConnect: Bool { !ready && !installing && !stopped && !asking }
}

/// A script that tells the shim when a file of the page is refused. WKNavigationDelegate
/// sees only the document, so this runs in a content world of its own, which the page
/// cannot reach, and watches the page's resource timings for a same-origin file the proxy
/// refused (401, 403). It posts the status to the
/// shim's "castProxy" handler and nothing else: no URL, no header.
enum ProxyWatch {
    static let handlerName = "castProxy"
    static let worldName = "castProxy"

    static let script = #"""
    (() => {
      if (window.top !== window) return;
      const post = (status) => { try { window.webkit.messageHandlers.castProxy.postMessage(status); } catch (e) {} };
      try {
        new PerformanceObserver((list) => {
          for (const e of list.getEntries()) {
            let same = false;
            try { same = new URL(e.name).origin === location.origin; } catch (err) {}
            if (!same) continue;
            if (e.responseStatus === 401 || e.responseStatus === 403) { post(e.responseStatus); return; }
          }
        }).observe({ type: "resource", buffered: true });
      } catch (e) {}
    })();
    """#
}
