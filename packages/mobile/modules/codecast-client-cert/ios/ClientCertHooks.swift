// The two places React Native gives no way in, and what goes into them.
//
// fetch and image loads: RCTHTTPRequestHandler (React Native's stock handler)
// owns one NSURLSession. A request to the armed origin does not run in that
// session: the stock handler hands it to a second instance of the same class (a
// runtime subclass, so the stock class never answers a certificate request) which
// owns a session of its own and runs every request for the armed origin, so the
// certificate's server gets its own connection. Streaming, uploads and their
// progress, cancel, cookies, timeouts and redirects all still run through React
// Native's own code, in that instance. A request for any other origin goes to the
// stock handler, and that session never carries the identity.
//
// The answer to a client certificate request is the one rule (ClientCertChallenge):
// only the armed origin, for a task whose first and current URL are both that
// origin, and every other challenge (the server's own trust included) is left
// to the system. A redirect that leaves the armed origin is not followed in the
// armed session: the armed task is cancelled and the same request, the one React
// Native's redirect code built (cookies for the new URL, access headers off), is
// sent by the stock handler, with every callback handed on to the caller as that
// of the first request (ArmedLeg). The caller sees one request, one final
// response and one cancel. A chain that left never comes back to the armed
// session, back at the origin included, as with the access headers.
//
// The armed session lasts as long as the stock handler (invalidate, which React
// Native calls when the JS runtime goes) and one arming: another arm, a disarm
// (a Replace, a Remove, a switch of server) makes the next request build a new
// one, so no request ever uses a connection of an earlier arming.
//
// The live socket: SocketRocket (under RCTWebSocketModule) takes a security
// policy that updates the stream's SSL settings. Before a socket to an armed
// origin opens, its policy is replaced by a subclass of the default one that
// calls the default first (chain validation and the host name stay as they were)
// and then adds the identity to the same settings. A socket to any other origin
// keeps its own policy. Each socket is a connection of its own, so none is shared.
//
// Both are installed only when a launch arms an origin (install, called by arm),
// so a launch that has no self-hosted server leaves React Native untouched, and
// so does the form: looking (available) installs nothing, and a check runs in its
// own session (ClientCertCheck). Each declines, and reports that it did, when the
// class or method it needs is not what it expects. Nothing falls back to the
// shared session with the identity: the stock class never answers a certificate request.

import Foundation
import ObjectiveC
import Security

enum ClientCertHooks {
    private static var fetchInstalled = false
    private static var socketInstalled = false
    private static let installLock = NSLock()
    private static var policyKey: UInt8 = 0

    /// Whether each hook could be installed here, looking only: no class is changed.
    static func available() -> (fetch: Bool, socket: Bool) {
        let fetch = NSClassFromString("RCTHTTPRequestHandler").map { fetchSelectorsPresent(in: $0) } ?? false
        let socket: Bool = {
            guard let socket = NSClassFromString("SRWebSocket"), let base = NSClassFromString("SRSecurityPolicy") else { return false }
            return class_getInstanceMethod(socket, NSSelectorFromString("open")) != nil
                && class_getInstanceVariable(socket, "_securityPolicy") != nil
                && class_getInstanceMethod(base, NSSelectorFromString("updateSecurityOptionsInStream:")) != nil
        }()
        return (fetch, socket)
    }

    /// What is installed now (for a diagnostic, never a decision).
    static func installed() -> (fetch: Bool, socket: Bool) {
        installLock.lock(); defer { installLock.unlock() }
        return (fetchInstalled, socketInstalled)
    }

    static func install() -> (fetch: Bool, socket: Bool) {
        installLock.lock(); defer { installLock.unlock() }
        if !fetchInstalled { fetchInstalled = installFetch() }
        if !socketInstalled { socketInstalled = installSocket() }
        return (fetchInstalled, socketInstalled)
    }

    // MARK: - fetch and images

    private enum Sel {
        static let send = NSSelectorFromString("sendRequest:withDelegate:")
        static let cancel = NSSelectorFromString("cancelRequest:")
        static let invalidate = NSSelectorFromString("invalidate")
        static let complete = NSSelectorFromString("URLSession:task:didCompleteWithError:")
        static let redirect = NSSelectorFromString("URLSession:task:willPerformHTTPRedirection:newRequest:completionHandler:")
        static let challenge = NSSelectorFromString("URLSession:task:didReceiveChallenge:completionHandler:")
        /// The same question for a whole session. Never added: a handler that has it is declined.
        static let sessionChallenge = NSSelectorFromString("URLSession:didReceiveChallenge:completionHandler:")
    }

    private typealias ChallengeBlock = @convention(block) (AnyObject, URLSession, URLSessionTask, URLAuthenticationChallenge, @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void) -> Void
    private typealias CompleteFn = @convention(c) (AnyObject, Selector, URLSession, URLSessionTask, Error?) -> Void
    private typealias RedirectDone = @convention(block) (NSURLRequest?) -> Void
    private typealias RedirectFn = @convention(c) (AnyObject, Selector, URLSession, URLSessionTask, HTTPURLResponse, NSURLRequest, @escaping RedirectDone) -> Void

    private static let armedClassName = "CodecastArmedHTTPRequestHandler"
    private static let companionLock = NSLock()
    private static var companionKey: UInt8 = 0
    private static var retiredKey: UInt8 = 0

    /// Whether `handler` has every method the fetch hook wraps or adds to, and none that already answers a certificate request.
    static func fetchSelectorsPresent(in handler: AnyClass) -> Bool {
        [Sel.send, Sel.cancel, Sel.invalidate, Sel.complete, Sel.redirect].allSatisfy { class_getInstanceMethod(handler, $0) != nil }
            && [Sel.challenge, Sel.sessionChallenge].allSatisfy { class_getInstanceMethod(handler, $0) == nil }
    }

    private final class Companion {
        let handler: NSObject
        let origin: String
        let generation: Int
        init(handler: NSObject, origin: String, generation: Int) {
            self.handler = handler
            self.origin = origin
            self.generation = generation
        }
    }

    private static func installFetch() -> Bool {
        guard let stock = NSClassFromString("RCTHTTPRequestHandler"), fetchSelectorsPresent(in: stock),
              let sendMethod = class_getInstanceMethod(stock, Sel.send),
              let cancelMethod = class_getInstanceMethod(stock, Sel.cancel),
              let invalidateMethod = class_getInstanceMethod(stock, Sel.invalidate),
              let completeMethod = class_getInstanceMethod(stock, Sel.complete),
              let redirectMethod = class_getInstanceMethod(stock, Sel.redirect),
              let sendTypes = method_getTypeEncoding(sendMethod),
              let cancelTypes = method_getTypeEncoding(cancelMethod),
              let invalidateTypes = method_getTypeEncoding(invalidateMethod),
              let completeTypes = method_getTypeEncoding(completeMethod),
              let redirectTypes = method_getTypeEncoding(redirectMethod),
              let armed = objc_allocateClassPair(stock, armedClassName, 0) else { return false }

        let originalSend = unsafeBitCast(method_getImplementation(sendMethod), to: SendFn.self)
        let originalCancel = unsafeBitCast(method_getImplementation(cancelMethod), to: CancelFn.self)
        let originalInvalidate = unsafeBitCast(method_getImplementation(invalidateMethod), to: PlainFn.self)
        let originalComplete = unsafeBitCast(method_getImplementation(completeMethod), to: CompleteFn.self)

        // What the armed instance is: the stock handler plus the answer to a certificate request, a note of why a
        // request to the armed origin failed, and the hand-over of a redirect that leaves the origin. Its own send,
        // cancel and invalidate are the stock ones (the stock class's are replaced below).
        let answer: ChallengeBlock = { _, _, task, challenge, completion in
            let (disposition, credential) = clientCertificateResponse(task: task, challenge: challenge)
            completion(disposition, credential)
        }
        let noted: @convention(block) (AnyObject, URLSession, URLSessionTask, Error?) -> Void = { handler, session, task, error in
            ClientCertState.shared.taskFinished(url: task.currentRequest?.url ?? task.originalRequest?.url, task: task, error: error)
            originalComplete(handler, Sel.complete, session, task, error)
        }
        let redirected: @convention(block) (AnyObject, URLSession, URLSessionTask, HTTPURLResponse, NSURLRequest, @escaping RedirectDone) -> Void = { handler, session, task, response, request, completion in
            // React Native's own redirect code (with the access header guard in front of it, when that is in) builds the next request.
            let current = unsafeBitCast(class_getMethodImplementation(stock, Sel.redirect), to: RedirectFn.self)
            current(handler, Sel.redirect, session, task, response, request) { next in
                guard let next, let home = ClientCertOrigin.of(task.originalRequest?.url), ClientCertOrigin.of(next.url) != home else { return completion(next) }
                // It leaves the armed origin: this session does not carry it. The shared handler sends it instead.
                ArmedLeg.of(task)?.handOver(next)
                task.cancel()
                completion(nil)
            }
        }
        let ownSend: @convention(block) (AnyObject, NSURLRequest, AnyObject) -> AnyObject? = { handler, request, delegate in originalSend(handler, Sel.send, request, delegate) }
        let ownCancel: @convention(block) (AnyObject, AnyObject) -> Void = { handler, token in originalCancel(handler, Sel.cancel, token) }
        let ownInvalidate: @convention(block) (AnyObject) -> Void = { handler in originalInvalidate(handler, Sel.invalidate) }
        guard class_addMethod(armed, Sel.challenge, imp_implementationWithBlock(answer), "v@:@@@@?"),
              class_addMethod(armed, Sel.complete, imp_implementationWithBlock(noted), completeTypes),
              class_addMethod(armed, Sel.redirect, imp_implementationWithBlock(redirected), redirectTypes),
              class_addMethod(armed, Sel.send, imp_implementationWithBlock(ownSend), sendTypes),
              class_addMethod(armed, Sel.cancel, imp_implementationWithBlock(ownCancel), cancelTypes),
              class_addMethod(armed, Sel.invalidate, imp_implementationWithBlock(ownInvalidate), invalidateTypes) else {
            objc_disposeClassPair(armed)
            return false
        }
        objc_registerClassPair(armed)

        // The stock handler: a request for the armed origin goes to its armed instance, the rest is as it was.
        let routed: @convention(block) (AnyObject, NSURLRequest, AnyObject) -> AnyObject? = { handler, request, delegate in
            guard let origin = ClientCertOrigin.of(request.url), ClientCertState.shared.isArmed(origin) else {
                return originalSend(handler, Sel.send, request, delegate)
            }
            // The arming is read, and the armed instance made and used, under one lock: another request's newer arming
            // cannot be replaced by an older one, and an invalidate cannot retire the instance in between.
            companionLock.lock()
            var armedToken: AnyObject?
            var taken = false
            if let now = ClientCertState.shared.armed(), now.origin == origin, let companion = companionLocked(for: handler, armed: now, class: armed) {
                taken = true
                armedToken = ArmedLeg.begin(request: request, delegate: delegate, stock: handler, companion: companion, send: originalSend, cancel: originalCancel)
            }
            companionLock.unlock()
            return taken ? armedToken : originalSend(handler, Sel.send, request, delegate)
        }
        let routedCancel: @convention(block) (AnyObject, AnyObject) -> Void = { handler, token in
            if let leg = ArmedLeg.of(token) { leg.cancel() } else { originalCancel(handler, Sel.cancel, token) }
        }
        let routedInvalidate: @convention(block) (AnyObject) -> Void = { handler in
            retireCompanion(of: handler)
            originalInvalidate(handler, Sel.invalidate)
        }
        method_setImplementation(sendMethod, imp_implementationWithBlock(routed))
        method_setImplementation(cancelMethod, imp_implementationWithBlock(routedCancel))
        method_setImplementation(invalidateMethod, imp_implementationWithBlock(routedInvalidate))
        return true
    }

    /// The armed instance of `stock` for this arming: kept while the same origin stays armed by the same arming, built
    /// (and the one of an earlier arming invalidated) otherwise. Called with companionLock held. The lock order is
    /// companionLock, then ClientCertState's lock or ArmedLeg's registry, then React Native's own mutex. The one callback that takes companionLock (the start of a second leg) holds no React Native mutex when it does.
    private static func companionLocked(for stock: AnyObject, armed now: (origin: String, generation: Int), class armed: AnyClass) -> NSObject? {
        // A handler that React Native invalidated takes no more requests, the armed ones included.
        if objc_getAssociatedObject(stock, &retiredKey) != nil { return nil }
        if let held = objc_getAssociatedObject(stock, &companionKey) as? Companion {
            if held.origin == now.origin && held.generation == now.generation { return held.handler }
            _ = held.handler.perform(Sel.invalidate)
            objc_setAssociatedObject(stock, &companionKey, nil, .OBJC_ASSOCIATION_RETAIN_NONATOMIC)
        }
        guard let made = (armed as? NSObject.Type)?.init() else { return nil }
        // The module registry is what React Native gives the handler for its callback queue; the armed one gets the same.
        let registry = "moduleRegistry"
        if let source = stock as? NSObject, source.responds(to: NSSelectorFromString(registry)), made.responds(to: NSSelectorFromString("setModuleRegistry:")) {
            made.setValue(source.value(forKey: registry), forKey: registry)
        }
        objc_setAssociatedObject(stock, &companionKey, Companion(handler: made, origin: now.origin, generation: now.generation), .OBJC_ASSOCIATION_RETAIN_NONATOMIC)
        return made
    }

    /// Runs `send` on `stock` unless React Native invalidated it, under the same lock the armed instance is made under.
    /// A retired handler takes nothing: the answer is nil.
    fileprivate static func sendIfLive(_ stock: AnyObject, _ send: () -> AnyObject?) -> AnyObject? {
        companionLock.lock(); defer { companionLock.unlock() }
        if objc_getAssociatedObject(stock, &retiredKey) != nil { return nil }
        return send()
    }

    private static func retireCompanion(of stock: AnyObject) {
        companionLock.lock()
        let held = objc_getAssociatedObject(stock, &companionKey) as? Companion
        objc_setAssociatedObject(stock, &companionKey, nil, .OBJC_ASSOCIATION_RETAIN_NONATOMIC)
        objc_setAssociatedObject(stock, &retiredKey, true, .OBJC_ASSOCIATION_RETAIN_NONATOMIC)
        companionLock.unlock()
        _ = held?.handler.perform(Sel.invalidate)
    }

    /// The answer to a client certificate request on a fetch or image task, from the one rule (ClientCertChallenge).
    private static func clientCertificateResponse(task: URLSessionTask, challenge: URLAuthenticationChallenge) -> (URLSession.AuthChallengeDisposition, URLCredential?) {
        let answer = ClientCertChallenge.answer(task: task, challenge: challenge)
        if let ask = answer.ask { ClientCertState.shared.noteChallenge(task: task, presented: ask.presented) }
        return (answer.disposition, answer.credential)
    }

    // MARK: - the live socket

    private typealias OpenFn = @convention(c) (AnyObject, Selector) -> Void
    private typealias UpdateFn = @convention(c) (AnyObject, Selector, Stream) -> Void

    private static func installSocket() -> Bool {
        guard let socket = NSClassFromString("SRWebSocket"), let base = NSClassFromString("SRSecurityPolicy") else { return false }
        let open = NSSelectorFromString("open")
        let update = NSSelectorFromString("updateSecurityOptionsInStream:")
        guard let openMethod = class_getInstanceMethod(socket, open),
              class_getInstanceVariable(socket, "_securityPolicy") != nil,
              class_getInstanceMethod(base, update) != nil,
              let policy = objc_allocateClassPair(base, "CodecastClientCertPolicy", 0) else { return false }

        let superUpdate = unsafeBitCast(class_getMethodImplementation(base, update), to: UpdateFn.self)
        let addIdentity: @convention(block) (AnyObject, Stream) -> Void = { policyObject, stream in
            superUpdate(policyObject, update, stream)
            guard let opened = objc_getAssociatedObject(policyObject, &policyKey) as? IdentityHolder else { return }
            let key = Stream.PropertyKey(rawValue: kCFStreamPropertySSLSettings as String)
            var settings = (stream.property(forKey: key) as? [String: Any]) ?? [:]
            settings[kCFStreamSSLCertificates as String] = [opened.identity.identity] + opened.identity.chain
            stream.setProperty(settings, forKey: key)
        }
        guard class_addMethod(policy, update, imp_implementationWithBlock(addIdentity), "v@:@") else { return false }
        objc_registerClassPair(policy)

        let original = unsafeBitCast(method_getImplementation(openMethod), to: OpenFn.self)
        let armedOpen: @convention(block) (AnyObject) -> Void = { socketObject in
            if let url = (socketObject as? NSObject)?.value(forKey: "url") as? URL,
               let origin = ClientCertOrigin.of(url),
               let opened = ClientCertState.shared.lookup(origin: origin).identity,
               let instance = (policy as? NSObject.Type)?.init() {
                objc_setAssociatedObject(instance, &policyKey, IdentityHolder(opened), .OBJC_ASSOCIATION_RETAIN_NONATOMIC)
                (socketObject as? NSObject)?.setValue(instance, forKey: "_securityPolicy")
            }
            original(socketObject, open)
        }
        method_setImplementation(openMethod, imp_implementationWithBlock(armedOpen))
        return true
    }

    private final class IdentityHolder {
        let identity: OpenedIdentity
        init(_ identity: OpenedIdentity) { self.identity = identity }
    }
}

fileprivate typealias SendFn = @convention(c) (AnyObject, Selector, NSURLRequest, AnyObject) -> AnyObject?
fileprivate typealias CancelFn = @convention(c) (AnyObject, Selector, AnyObject) -> Void
fileprivate typealias PlainFn = @convention(c) (AnyObject, Selector) -> Void

/// One request to the armed origin, as React Native's network task sees it: a single request token, whatever
/// happens on the way. It stands in for the task as the delegate of the armed instance. Its first leg runs there.
/// When a redirect leaves the armed origin (handOver), that leg is cancelled, and the shared handler sends the
/// redirect's request as the second leg. Every callback of the legs reaches the task under the first token, so
/// the task takes the legs for one request, and a cancel stops whichever leg is running.
fileprivate final class ArmedLeg: NSObject {
    private static let registry = NSLock()
    private static var key: UInt8 = 0

    private let lock = NSLock()
    private let real: AnyObject
    private weak var stock: AnyObject?
    private let companion: AnyObject
    private let send: SendFn
    private let cancelOriginal: CancelFn
    /// The body the caller gave, for a second leg that keeps it.
    private let body: Data?
    private var first: AnyObject?
    private var second: AnyObject?
    private var onward: NSURLRequest?
    private var secondStarted = false
    private var cancelled = false
    /// The request is over for the caller, which can come before `begin` has the first token.
    private var over = false

    private init(body: Data?, real: AnyObject, stock: AnyObject, companion: AnyObject, send: @escaping SendFn, cancel: @escaping CancelFn) {
        self.body = body
        self.real = real
        self.stock = stock
        self.companion = companion
        self.send = send
        cancelOriginal = cancel
    }

    /// Sends `request` through the armed instance, with a leg as its delegate; the token is that of the first leg.
    static func begin(request: NSURLRequest, delegate: AnyObject, stock: AnyObject, companion: AnyObject, send: @escaping SendFn, cancel: @escaping CancelFn) -> AnyObject? {
        let leg = ArmedLeg(body: request.httpBody, real: delegate, stock: stock, companion: companion, send: send, cancel: cancel)
        registry.lock(); defer { registry.unlock() }
        guard let token = send(companion, NSSelectorFromString("sendRequest:withDelegate:"), request, leg) else { return nil }
        leg.lock.lock()
        leg.first = token
        let over = leg.over
        leg.lock.unlock()
        // A request that already ended needs no leg to find, and would never let go of one.
        if !over { objc_setAssociatedObject(token, &key, leg, .OBJC_ASSOCIATION_RETAIN_NONATOMIC) }
        return token
    }

    /// The leg a request token belongs to (the first leg's token), or nil. Waits for `begin` to finish its own request.
    static func of(_ token: AnyObject) -> ArmedLeg? {
        registry.lock(); defer { registry.unlock() }
        return objc_getAssociatedObject(token, &key) as? ArmedLeg
    }

    /// The armed leg was redirected out of the armed origin: `next` is to be sent by the shared handler.
    ///
    /// A redirect that keeps the body (307, 308) hands it on as a stream, which can be read once: a second redirect
    /// would find it empty and never end. `next` starts a task of its own, so it gets the caller's data back. One
    /// without a stream (a 302 that became a GET) stays without a body.
    func handOver(_ next: NSURLRequest) {
        var sent = next
        if next.httpBodyStream != nil, let body, let whole = next.mutableCopy() as? NSMutableURLRequest {
            whole.httpBody = body
            sent = whole
        }
        lock.lock(); onward = sent; lock.unlock()
    }

    /// The caller cancelled: whichever leg is running stops, and nothing more reaches the caller.
    func cancel() {
        lock.lock()
        cancelled = true
        let one = first, two = second
        lock.unlock()
        if let two, let stock { cancelOriginal(stock, NSSelectorFromString("cancelRequest:"), two) }
        if let one { cancelOriginal(companion, NSSelectorFromString("cancelRequest:"), one) }
        release()
    }

    /// The request is over for the caller: the first token lets go of the leg, so the leg, the task it tells and the
    /// token are freed. A cancel with that token after this goes to the handler's own cancel, which ends nothing.
    private func release() {
        lock.lock(); over = true; let one = first; lock.unlock()
        guard let one else { return }
        ArmedLeg.registry.lock(); defer { ArmedLeg.registry.unlock() }
        objc_setAssociatedObject(one, &ArmedLeg.key, nil, .OBJC_ASSOCIATION_RETAIN_NONATOMIC)
    }

    /// The token to tell the task, or nil when the callback is not for it: the caller cancelled, or it is the end of
    /// a leg that was handed over.
    private func token(for token: AnyObject) -> AnyObject? {
        lock.lock(); defer { lock.unlock() }
        if cancelled { return nil }
        let legOne = first == nil || token === first
        if legOne && onward != nil { return nil }
        return first ?? token
    }

    private func tell<F>(_ name: String, as: F.Type, _ call: (F, Selector) -> Void) {
        let selector = NSSelectorFromString(name)
        guard real.responds(to: selector) else { return }
        call(unsafeBitCast(class_getMethodImplementation(object_getClass(real), selector), to: F.self), selector)
    }

    @objc(URLRequest:didSendDataWithProgress:)
    func didSend(_ token: AnyObject, _ bytes: Int64) {
        guard let told = self.token(for: token) else { return }
        tell("URLRequest:didSendDataWithProgress:", as: (@convention(c) (AnyObject, Selector, AnyObject, Int64) -> Void).self) { $0(real, $1, told, bytes) }
    }

    @objc(URLRequest:didReceiveResponse:)
    func didReceive(_ token: AnyObject, _ response: URLResponse) {
        guard let told = self.token(for: token) else { return }
        tell("URLRequest:didReceiveResponse:", as: (@convention(c) (AnyObject, Selector, AnyObject, URLResponse) -> Void).self) { $0(real, $1, told, response) }
    }

    @objc(URLRequest:didReceiveData:)
    func didReceive(_ token: AnyObject, data: NSData) {
        guard let told = self.token(for: token) else { return }
        tell("URLRequest:didReceiveData:", as: (@convention(c) (AnyObject, Selector, AnyObject, NSData) -> Void).self) { $0(real, $1, told, data) }
    }

    @objc(URLRequest:didCompleteWithError:)
    func didComplete(_ token: AnyObject, _ error: NSError?) {
        lock.lock()
        let legOne = first == nil || token === first
        if !cancelled, legOne, let next = onward, !secondStarted {
            secondStarted = true
            lock.unlock()
            return continueOnShared(next)
        }
        lock.unlock()
        finish(token, error)
    }

    private func finish(_ token: AnyObject, _ error: NSError?) {
        guard let told = self.token(for: token) else { return }
        tell("URLRequest:didCompleteWithError:", as: (@convention(c) (AnyObject, Selector, AnyObject, NSError?) -> Void).self) { $0(real, $1, told, error) }
        release()
    }

    /// The request ends in `error`: the shared handler could not take the second leg.
    private func fail(_ error: NSError) {
        lock.lock()
        let told = cancelled ? nil : first
        lock.unlock()
        guard let told else { return }
        tell("URLRequest:didCompleteWithError:", as: (@convention(c) (AnyObject, Selector, AnyObject, NSError?) -> Void).self) { $0(real, $1, told, error) }
        release()
    }

    /// The second leg: the redirect's request, in the shared session, which never presents the identity.
    private func continueOnShared(_ next: NSURLRequest) {
        guard let stock else { return fail(NSError(domain: NSURLErrorDomain, code: NSURLErrorCancelled)) }
        let started = ClientCertHooks.sendIfLive(stock) {
            ArmedLeg.registry.lock(); defer { ArmedLeg.registry.unlock() }
            return send(stock, NSSelectorFromString("sendRequest:withDelegate:"), next, self)
        }
        guard let started else { return fail(NSError(domain: NSURLErrorDomain, code: NSURLErrorCancelled)) }
        lock.lock()
        second = started
        let stopped = cancelled
        lock.unlock()
        if stopped { cancelOriginal(stock, NSSelectorFromString("cancelRequest:"), started) }
    }
}
