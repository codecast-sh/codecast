// The app's side of client certificates for a self-hosted server (the rules and
// the screen are in lib/clientCert and components/auth; the TLS hooks are
// ClientCertHooks, the keychain is ClientCertStore).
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
    private static var staged: [String: OpenedIdentity] = [:]
    private static let maxStaged = 4

    public func definition() -> ModuleDefinition {
        Name("CodecastClientCert")

        /// Whether the hooks for fetch and the socket are in this binary.
        Function("support") { () -> [String: Bool] in
            let found = ClientCertHooks.install()
            return ["fetch": found.fetch, "socket": found.socket]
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
                if Self.staged.count >= Self.maxStaged { Self.staged.removeAll() }
                Self.staged[handle] = opened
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

        /// Deletes the picked file (a copy the picker made in the app's cache).
        AsyncFunction("discardFile") { (uri: String) in
            guard let url = URL(string: uri), url.isFileURL else { return }
            let path = url.standardizedFileURL.path
            let roots = [NSTemporaryDirectory(), NSSearchPathForDirectoriesInDomains(.cachesDirectory, .userDomainMask, true).first]
                .compactMap { $0 }.map { URL(fileURLWithPath: $0).standardizedFileURL.path }
            guard roots.contains(where: { path.hasPrefix($0 + "/") }) else { return }
            try? FileManager.default.removeItem(at: url)
        }

        /// Writes a staged identity to the keychain under `key`, replacing what was there.
        Function("keep") { (handle: String, key: String) throws -> [String: Any] in
            Self.lock.lock()
            let opened = Self.staged.removeValue(forKey: handle)
            Self.lock.unlock()
            guard let opened else { throw Self.exception(ClientCertError.unreadable) }
            do {
                try ClientCertStore.keep(opened, as: key)
            } catch let error as ClientCertError {
                throw Self.exception(error)
            }
            return opened.info.dictionary
        }

        /// What `key` holds (subject, issuer, dates), or nil.
        Function("describe") { (key: String) -> [String: Any]? in
            ClientCertStore.info(of: key)?.dictionary
        }

        Function("remove") { (key: String) in
            ClientCertStore.remove(key)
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

        /// Arms `origin` for the form's check with a staged identity, or with
        /// the one `key` holds, or with none.
        Function("armCheck") { (origin: String, handle: String?, key: String?) in
            guard let normalized = ClientCertOrigin.normalized(origin) else { return }
            _ = ClientCertHooks.install()
            Self.lock.lock()
            let staged = handle.flatMap { Self.staged[$0] }
            Self.lock.unlock()
            ClientCertState.shared.armCheck(origin: normalized, identity: staged ?? key.flatMap { ClientCertStore.load($0) })
        }

        Function("disarmCheck") { (origin: String) in
            guard let normalized = ClientCertOrigin.normalized(origin) else { return }
            ClientCertState.shared.disarmCheck(origin: normalized)
        }

        /// Why the last request to an armed origin failed, if it was the certificate.
        Function("takeRefusal") { () -> String? in
            ClientCertState.shared.takeRefusal()
        }
    }

    private static func exception(_ error: ClientCertError) -> Exception {
        Exception(name: "ClientCertError", description: "client certificate: \(error.code)", code: error.code)
    }
}
