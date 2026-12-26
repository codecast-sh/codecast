// The keychain item of a server's identity holds the origin it was kept for, and
// describe, arm (load) and remove all name the origin they are for. The keychain
// is a stand-in dictionary, so no test here can touch the real one.

import Foundation
import Security

private final class FakeKeychain {
    var items: [String: Data] = [:]
    var calls = 0
    /// What the next copy answers instead of the item (a locked keychain).
    var copyStatus: OSStatus?

    var backing: ClientCertBacking {
        ClientCertBacking(
            copy: { key in
                self.calls += 1
                if let status = self.copyStatus { return (status, nil) }
                guard let data = self.items[key] else { return (errSecItemNotFound, nil) }
                return (errSecSuccess, data)
            },
            update: { key, data in
                self.calls += 1
                guard self.items[key] != nil else { return errSecItemNotFound }
                self.items[key] = data
                return errSecSuccess
            },
            add: { key, data in
                self.calls += 1
                self.items[key] = data
                return errSecSuccess
            },
            delete: { key in
                self.calls += 1
                return self.items.removeValue(forKey: key) == nil ? errSecItemNotFound : errSecSuccess
            }
        )
    }
}

private func info(_ subject: String) -> CertInfo {
    CertInfo(subject: subject, issuer: "Test CA", notBefore: 1, notAfter: 2)
}

private func subject(_ result: ClientCertStore.InfoResult) -> String? {
    if case .info(let found) = result { return found.subject }
    return nil
}

private func isNone(_ result: ClientCertStore.InfoResult) -> Bool {
    if case .none = result { return true }
    return false
}

private func isNone(_ result: ClientCertStore.LoadResult) -> Bool {
    if case .none = result { return true }
    return false
}

func runStoreTests() {
    // Two addresses whose short names are the same key (the key is built from the
    // letters and digits of the host, so these two clash).
    let a = "https://convex-a.example.com"
    let b = "https://convex.a-example.com"
    let key = "codecast.server_client_cert.convexaexamplecom"
    let file = Data([1, 2, 3])

    var opened = 0
    ClientCertStore.opener = { _, _ in
        opened += 1
        throw ClientCertError.notP12
    }

    func fresh() -> FakeKeychain {
        let keychain = FakeKeychain()
        ClientCertStore.backing = keychain.backing
        opened = 0
        return keychain
    }

    // A certificate kept for A is not B's, whatever the key.
    do {
        let keychain = fresh()
        try? ClientCertStore.keep(file: file, passphrase: "", info: info("Alice"), as: key, origin: a)
        check(subject(ClientCertStore.info(of: key, origin: a)) == "Alice", "the server it was kept for reads it")
        check(isNone(ClientCertStore.info(of: key, origin: b)), "describe refuses an item of another origin")
        check(isNone(ClientCertStore.load(key, origin: b)) && opened == 0, "arm refuses an item of another origin, and never opens its file")
        _ = ClientCertStore.load(key, origin: a)
        check(opened == 1, "the server it was kept for has its file opened")
        check(keychain.items[key] != nil, "reading it for another origin leaves it")
    }

    // The same two IPv4 addresses the review named.
    do {
        _ = fresh()
        try? ClientCertStore.keep(file: file, passphrase: "", info: info("Alice"), as: "k", origin: "https://192.168.1.11")
        check(isNone(ClientCertStore.info(of: "k", origin: "https://192.168.11.1")), "another address with the same digits is another origin")
    }

    // The origin is compared in its one form: case and the default port do not make another one.
    do {
        _ = fresh()
        try? ClientCertStore.keep(file: file, passphrase: "", info: info("Alice"), as: key, origin: "https://Convex-A.Example.com:443")
        check(subject(ClientCertStore.info(of: key, origin: a)) == "Alice", "a default port and capitals are the same origin")
        check(isNone(ClientCertStore.info(of: key, origin: "https://convex-a.example.com:8443")), "another port is another origin")
    }

    // An item without an origin inside (nothing shipped writes one) is refused for every origin.
    do {
        let keychain = fresh()
        let legacy = #"{"v":1,"p12":"AQID","passphrase":"","info":{"subject":"Old","issuer":"CA","notBefore":1,"notAfter":2}}"#
        keychain.items[key] = Data(legacy.utf8)
        check(isNone(ClientCertStore.info(of: key, origin: a)), "an item with no origin is refused (describe)")
        check(isNone(ClientCertStore.load(key, origin: a)) && opened == 0, "an item with no origin is refused (arm), and never opened")
        // It is garbage nobody reads, and removing it is allowed.
        try? ClientCertStore.remove(key, origin: a)
        check(keychain.items[key] == nil, "an item with no origin can be removed")
    }

    // Replacing for the same origin keeps one item; the origin goes with it.
    do {
        let keychain = fresh()
        try? ClientCertStore.keep(file: file, passphrase: "", info: info("One"), as: key, origin: a)
        try? ClientCertStore.keep(file: file, passphrase: "", info: info("Two"), as: key, origin: a)
        check(keychain.items.count == 1 && subject(ClientCertStore.info(of: key, origin: a)) == "Two", "keeping again replaces in place")
    }

    // Removing for B does not delete A's item; removing for A does.
    do {
        let keychain = fresh()
        try? ClientCertStore.keep(file: file, passphrase: "", info: info("Alice"), as: key, origin: a)
        try? ClientCertStore.remove(key, origin: b)
        check(keychain.items[key] != nil, "removing a server leaves another origin's item")
        try? ClientCertStore.remove(key, origin: a)
        check(keychain.items[key] == nil, "removing the server removes its item")
        var failed = false
        do { try ClientCertStore.remove(key, origin: a) } catch { failed = true }
        check(!failed, "nothing to remove is fine")
    }

    // Only an https origin keeps anything.
    do {
        let keychain = fresh()
        var threw = false
        do { try ClientCertStore.keep(file: file, passphrase: "", info: info("Alice"), as: key, origin: "http://convex.example.com") } catch { threw = true }
        check(threw && keychain.items.isEmpty, "a certificate is never kept for an http origin")
        threw = false
        do { try ClientCertStore.keep(file: file, passphrase: "", info: info("Alice"), as: key, origin: "") } catch { threw = true }
        check(threw && keychain.items.isEmpty, "nor for no origin")
    }

    // A keychain that cannot be read yet is not "none", and not another origin's.
    do {
        let keychain = fresh()
        try? ClientCertStore.keep(file: file, passphrase: "", info: info("Alice"), as: key, origin: a)
        keychain.copyStatus = errSecInteractionNotAllowed
        var unavailable = false
        if case .unavailable = ClientCertStore.info(of: key, origin: a) { unavailable = true }
        check(unavailable, "a locked keychain reads as unavailable")
    }

    // What the launch arms for B asks for B: an item kept for A is not offered to B's handshake.
    do {
        _ = fresh()
        try? ClientCertStore.keep(file: file, passphrase: "", info: info("Alice"), as: key, origin: a)
        let state = ClientCertState()
        state.arm(origin: b, key: key)
        let found = state.lookup(origin: b)
        check(found.armed && found.identity == nil && opened == 0, "a server armed with a key that holds another origin's item presents nothing, and its file is never opened")
    }

    // A launch before the first unlock: the keychain says "interaction not allowed". The
    // handshakes of that moment present nothing and are not remembered as "no identity",
    // so the first request after the unlock reads the item and opens it.
    do {
        let keychain = fresh()
        try? ClientCertStore.keep(file: file, passphrase: "", info: info("Alice"), as: key, origin: a)
        keychain.copyStatus = errSecInteractionNotAllowed
        keychain.calls = 0
        let state = ClientCertState()
        state.arm(origin: a, key: key)
        let first = state.lookup(origin: a)
        let second = state.lookup(origin: a)
        check(first.armed && first.identity == nil && second.armed && second.identity == nil, "before the first unlock the armed server presents nothing")
        check(keychain.calls == 2 && opened == 0, "and each request asks the keychain again, none opens a file")
        keychain.copyStatus = nil
        let third = state.lookup(origin: a)
        check(opened == 1 && third.armed, "after the unlock the next request reads the item and opens it (the locked answers were not remembered)")
        let calls = keychain.calls
        _ = state.lookup(origin: a)
        check(keychain.calls == calls, "an answer that is final is remembered: no further keychain reads")
    }
}
