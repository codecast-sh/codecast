// The app's side of client certificates for a self-hosted server (the rules and
// the screen are in lib/clientCert and components/auth; the TLS hooks are
// ClientCertHooks, a check's own session is ClientCertCheck, the keychain is
// ClientCertStore).
//
// A .p12 is first staged: opened in memory, described and refused or accepted,
// with nothing written. It is kept (written to the keychain under a server's key)
// only when the person connects, and removed with the server. JS holds a handle
// to a staged identity, never its key, and the passphrase only for the call that
// imports it.

import ExpoModulesCore
import Foundation

public class CodecastClientCertModule: Module {
    private static let lock = NSLock()
    private static var staged: [String: (identity: OpenedIdentity, used: Date)] = [:]
    /// Staged identities held at once. The one used last stays: an open form's
    /// handle is touched by every check and Connect, and a form holds one.
    private static let maxStaged = 8

    public func definition() -> ModuleDefinition {
        Name("CodecastClientCert")

        /// Whether the hooks for fetch and the socket could be installed in this
        /// binary. It only looks: the hooks go in when a launch arms an origin.
        Function("support") { () -> [String: Bool] in
            let found = ClientCertHooks.available()
            return ["fetch": found.fetch, "socket": found.socket]
        }

        /// What is installed now (a diagnostic).
        Function("hooksInstalled") { () -> [String: Bool] in
            let found = ClientCertHooks.installed()
            return ["fetch": found.fetch, "socket": found.socket, "redirect": AccessHeaderGuard.installed()]
        }

        /// Opens the .p12 at `uri` with `passphrase`; the file is read, not moved.
        AsyncFunction("stage") { (uri: String, passphrase: String) -> [String: Any] in
            guard let url = URL(string: uri), url.isFileURL, let file = try? Data(contentsOf: url, options: .mappedIfSafe) else {
                throw Self.exception(ClientCertError.unreadable)
            }
            do {
                let opened = try ClientCertStore.open(file: file, passphrase: passphrase)
                let handle = UUID().uuidString
                Self.lock.lock()
                if Self.staged.count >= Self.maxStaged, let oldest = Self.staged.min(by: { $0.value.used < $1.value.used })?.key {
                    Self.staged[oldest] = nil
                }
                Self.staged[handle] = (opened, Date())
                Self.lock.unlock()
                return ["handle": handle, "info": opened.info.dictionary]
            } catch let error as ClientCertError {
                throw Self.exception(error)
            }
        }

        /// Forgets a staged identity.
        Function("discard") { (handle: String) in
            Self.lock.lock(); defer { Self.lock.unlock() }
            Self.staged[handle] = nil
        }

        /// Deletes a file the picker made: only a copy in the picker's own folders.
        AsyncFunction("discardFile") { (uri: String) in
            guard let url = URL(string: uri), url.isFileURL else { return }
            ClientCertPicked.discard(url)
        }

        /// Deletes the .p12 and .pfx files an earlier run's picker left behind.
        Function("cleanPicked") { () -> Int in
            ClientCertPicked.clean()
        }

        /// Writes a staged identity to the keychain under `key`, for `origin`,
        /// replacing what was there in place. The handle stays valid: a Connect
        /// that failed later can be pressed again, and the form discards it when it goes.
        Function("keep") { (handle: String, key: String, origin: String) throws -> [String: Any] in
            guard let opened = Self.stagedIdentity(handle) else { throw Self.exception(ClientCertError.unreadable) }
            do {
                try ClientCertStore.keep(opened, as: key, origin: origin)
            } catch let error as ClientCertError {
                throw Self.exception(error)
            }
            return opened.info.dictionary
        }

        /// What `key` holds for `origin` (subject, issuer, dates), `{locked: true}`
        /// when the keychain cannot be read now, or nil when it holds nothing for
        /// that origin (an item kept for another one is not this server's).
        Function("describe") { (key: String, origin: String) -> [String: Any]? in
            switch ClientCertStore.info(of: key, origin: origin) {
            case .info(let info): return info.dictionary
            case .unavailable: return ["locked": true]
            case .none: return nil
            }
        }

        Function("remove") { (key: String, origin: String) in
            try ClientCertStore.remove(key, origin: origin)
        }

        /// Arms the server this launch is on, before its first request.
        Function("arm") { (origin: String, key: String?) -> [String: Bool] in
            // An empty origin: this launch is on a server that never gets an identity.
            if origin.isEmpty { ClientCertState.shared.disarm(); return ["fetch": false, "socket": false] }
            guard let normalized = ClientCertOrigin.normalized(origin) else { return ["fetch": false, "socket": false] }
            let found = ClientCertHooks.install()
            ClientCertState.shared.arm(origin: normalized, key: key)
            return ["fetch": found.fetch, "socket": found.socket]
        }

        /// One request that proves a certificate, in a session of its own. The
        /// identity is the staged `handle`, else the one `key` holds, else none.
        AsyncFunction("check") { (options: [String: Any], promise: Promise) in
            guard let text = options["url"] as? String, let url = URL(string: text), let origin = ClientCertOrigin.of(url), url.scheme?.lowercased() == "https" else {
                return promise.reject(ClientCertError.network.code, "not an https address")
            }
            var identity: OpenedIdentity?
            if let handle = options["handle"] as? String {
                identity = Self.stagedIdentity(handle)
                if identity == nil { return promise.reject(ClientCertError.unreadable.code, "staged identity is gone") }
            } else if let key = options["key"] as? String {
                switch ClientCertStore.load(key, origin: origin) {
                case .loaded(let opened): identity = opened
                case .none: identity = nil
                case .unavailable: return promise.reject(ClientCertError.locked.code, "keychain not readable yet")
                }
            }
            let timeout = ((options["timeoutMs"] as? Double) ?? 10_000) / 1000
            let request = ClientCertCheckRequest(
                url: url,
                origin: origin,
                method: (options["method"] as? String) ?? "GET",
                headers: (options["headers"] as? [String: String]) ?? [:],
                body: (options["body"] as? String)?.data(using: .utf8),
                timeout: timeout
            )
            ClientCertCheck.run(request, identity: identity) { result in
                switch result {
                case .success(let response):
                    promise.resolve(["status": response.status, "headers": response.headers, "body": response.body])
                case .failure(let error):
                    promise.reject(error.code, "check failed")
                }
            }
        }

        /// Why a request to `origin` that began at `since` (milliseconds) failed,
        /// when it was the certificate: once.
        Function("takeRefusal") { (origin: String, since: Double) -> String? in
            guard let normalized = ClientCertOrigin.normalized(origin) else { return nil }
            return ClientCertState.shared.takeRefusal(origin: normalized, since: since)
        }

        /// The names (never the values) of the access headers set for `origin`: a
        /// redirect that leaves it, or comes back to it from elsewhere, is handed
        /// on without them. An empty list removes the entry. The redirect hook goes
        /// in with the first name; the result is whether it is in place.
        Function("guardHeaders") { (origin: String, names: [String]) -> Bool in
            guard let normalized = AccessHeaderGuard.normalized(origin) else { return false }
            if names.isEmpty {
                AccessHeaderGuard.set(origin: normalized, names: [])
                return AccessHeaderGuard.installed()
            }
            let placed = AccessHeaderGuard.install()
            AccessHeaderGuard.set(origin: normalized, names: names)
            return placed
        }
    }

    private static func stagedIdentity(_ handle: String) -> OpenedIdentity? {
        lock.lock(); defer { lock.unlock() }
        guard let held = staged[handle] else { return nil }
        staged[handle] = (held.identity, Date())
        return held.identity
    }

    private static func exception(_ error: ClientCertError) -> Exception {
        Exception(name: "ClientCertError", description: "client certificate: \(error.code)", code: error.code)
    }
}
