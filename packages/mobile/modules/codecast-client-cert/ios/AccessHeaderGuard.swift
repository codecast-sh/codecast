// Keeps the access headers a person set for a server on that server.
//
// React Native's iOS networking (RCTHTTPRequestHandler) answers a redirect by
// copying the cookies for the new URL into the next request with
// allHTTPHeaderFields, a setter that only merges. Every other header of the
// request, an access header included, therefore goes on to the redirect target,
// whatever origin that is. JS names the headers (never their values) of each
// server it set some for, and this wraps the redirect method so that a request
// which leaves the server's exact origin, or is back from another one, is handed
// on without them. A redirect that stays on the origin keeps them, since the
// access proxy there still needs them, and every other header stays as it was.
//
// The wrapper goes in only when JS names a header for the first time (install),
// so a launch with no access headers leaves React Native untouched. It declines,
// and reports that it did, when the class or the method is not what it expects.
// It does not depend on a client certificate and works for http origins.

import Foundation
import ObjectiveC

enum AccessHeaderGuard {
    private static let lock = NSLock()
    private static var names: [String: [String]] = [:]
    private static var hooked = false

    /// scheme://host[:port] of an http(s) URL, lowercased, default port dropped,
    /// the form lib/accessHeaders originOf gives; nil for anything else.
    static func origin(of url: URL?) -> String? {
        guard let url, let scheme = url.scheme?.lowercased(), scheme == "http" || scheme == "https",
              url.user == nil, let host = url.host?.lowercased(), !host.isEmpty else { return nil }
        let shown = host.contains(":") && !host.hasPrefix("[") ? "[\(host)]" : host
        let isDefault = (scheme == "https" && url.port == 443) || (scheme == "http" && url.port == 80)
        let tail = url.port.flatMap { isDefault ? nil : ":\($0)" } ?? ""
        return "\(scheme)://\(shown)\(tail)"
    }

    /// The origin JS names, validated the same way (no path, query or login).
    static func normalized(_ text: String) -> String? {
        guard let url = URL(string: text), url.path.isEmpty || url.path == "/",
              url.query == nil, url.fragment == nil else { return nil }
        return origin(of: url)
    }

    /// Sets the header names kept to `origin`; an empty list removes the entry.
    static func set(origin: String, names list: [String]) {
        let lowered = Array(Set(list.map { $0.trimmingCharacters(in: .whitespaces).lowercased() }.filter { !$0.isEmpty })).sorted()
        lock.lock(); defer { lock.unlock() }
        if lowered.isEmpty { names[origin] = nil } else { names[origin] = lowered }
    }

    static func guarded(_ origin: String) -> [String] {
        lock.lock(); defer { lock.unlock() }
        return names[origin] ?? []
    }

    /// The names to take off a request that is being redirected. The first URL
    /// of the task decides whose headers they are. They stay only while both the
    /// request that was answered and the one that follows are on that origin, so
    /// a chain that leaves it never carries them again, not even back to it.
    static func namesToStrip(first: URL?, current: URL?, next: URL?) -> [String] {
        guard let home = origin(of: first) else { return [] }
        let held = guarded(home)
        if held.isEmpty { return [] }
        if origin(of: current) == home && origin(of: next) == home { return [] }
        return held
    }

    static func installed() -> Bool {
        lock.lock(); defer { lock.unlock() }
        return hooked
    }

    private typealias Completion = @convention(block) (NSURLRequest?) -> Void
    private typealias RedirectFn = @convention(c) (AnyObject, Selector, URLSession, URLSessionTask, HTTPURLResponse, NSURLRequest, @escaping Completion) -> Void

    @discardableResult
    static func install() -> Bool {
        lock.lock(); defer { lock.unlock() }
        if hooked { return true }
        guard let handler = NSClassFromString("RCTHTTPRequestHandler") else { return false }
        let redirect = NSSelectorFromString("URLSession:task:willPerformHTTPRedirection:newRequest:completionHandler:")
        guard let method = class_getInstanceMethod(handler, redirect) else { return false }
        let original = unsafeBitCast(method_getImplementation(method), to: RedirectFn.self)
        let wrapped: @convention(block) (AnyObject, URLSession, URLSessionTask, HTTPURLResponse, NSURLRequest, @escaping Completion) -> Void = { object, session, task, response, request, completion in
            let strip = namesToStrip(first: task.originalRequest?.url, current: task.currentRequest?.url ?? response.url, next: request.url)
            var handed = request
            if !strip.isEmpty, let copy = request.mutableCopy() as? NSMutableURLRequest {
                for name in strip { copy.setValue(nil, forHTTPHeaderField: name) }
                handed = copy
            }
            original(object, redirect, session, task, response, handed, completion)
        }
        method_setImplementation(method, imp_implementationWithBlock(wrapped))
        hooked = true
        return true
    }
}
