// The two places React Native gives no way in, and what goes into them.
//
// fetch and image loads: RCTHTTPRequestHandler (React Native's stock handler)
// owns one NSURLSession and is its delegate, but answers no authentication
// challenge. The handler stays as it is: streaming, uploads and their progress,
// cancel, cookies, timeouts and redirects all run through its own code. What is
// added is the one delegate method it lacks, which answers a client certificate
// request for an armed origin and leaves every other challenge (the server's
// own trust included) to the system, as if the method were not there. The task's
// own URL must be the armed origin too, so a request that was redirected to
// another origin never offers the identity there.
//
// The live socket: SocketRocket (under RCTWebSocketModule) takes a security
// policy that updates the stream's SSL settings. Before a socket to an armed
// origin opens, its policy is replaced by a subclass of the default one that
// calls the default first (chain validation and the host name stay as they were)
// and then adds the identity to the same settings. A socket to any other origin
// keeps its own policy.
//
// Both are installed only when a launch arms an origin (install, called by arm),
// so a launch that has no self-hosted server leaves React Native untouched, and
// so does the form: looking (available) installs nothing, and a check runs in its
// own session (ClientCertCheck). Each declines, and reports that it did, when the
// class or method it needs is not what it expects.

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
        let fetch: Bool = {
            guard let handler = NSClassFromString("RCTHTTPRequestHandler") else { return false }
            guard class_getInstanceMethod(handler, NSSelectorFromString("URLSession:task:didCompleteWithError:")) != nil else { return false }
            return class_getInstanceMethod(handler, NSSelectorFromString("URLSession:task:didReceiveChallenge:completionHandler:")) == nil
                || ClientCertHooks.installed().fetch
        }()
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

    private typealias ChallengeBlock = @convention(block) (AnyObject, URLSession, URLSessionTask, URLAuthenticationChallenge, @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void) -> Void
    private typealias CompleteFn = @convention(c) (AnyObject, Selector, URLSession, URLSessionTask, Error?) -> Void

    private static func installFetch() -> Bool {
        guard let handler = NSClassFromString("RCTHTTPRequestHandler") else { return false }
        let challenge = NSSelectorFromString("URLSession:task:didReceiveChallenge:completionHandler:")
        let complete = NSSelectorFromString("URLSession:task:didCompleteWithError:")
        // A handler that answers challenges itself is not one to add to.
        guard class_getInstanceMethod(handler, challenge) == nil,
              let completeMethod = class_getInstanceMethod(handler, complete) else { return false }

        let answer: ChallengeBlock = { _, _, task, challenge, completion in
            let (disposition, credential) = clientCertificateResponse(task: task, challenge: challenge)
            completion(disposition, credential)
        }
        guard class_addMethod(handler, challenge, imp_implementationWithBlock(answer), "v@:@@@@?") else { return false }

        // Notes why a request to an armed origin failed, then does what it did.
        let original = unsafeBitCast(method_getImplementation(completeMethod), to: CompleteFn.self)
        let noted: @convention(block) (AnyObject, URLSession, URLSessionTask, Error?) -> Void = { handler, session, task, error in
            ClientCertState.shared.taskFinished(url: task.currentRequest?.url ?? task.originalRequest?.url, task: task.taskIdentifier, error: error)
            original(handler, complete, session, task, error)
        }
        method_setImplementation(completeMethod, imp_implementationWithBlock(noted))
        return true
    }

    /// The identity for a client certificate request, only when the request's
    /// server, the task's current URL and the task's first URL are all the armed
    /// origin; the system's default handling for everything else.
    private static func clientCertificateResponse(task: URLSessionTask, challenge: URLAuthenticationChallenge) -> (URLSession.AuthChallengeDisposition, URLCredential?) {
        let space = challenge.protectionSpace
        guard space.authenticationMethod == NSURLAuthenticationMethodClientCertificate,
              space.protocol == "https" || space.protocol == nil,
              let asked = ClientCertOrigin.of(URL(string: ClientCertOrigin.format(host: space.host, port: space.port)))
        else { return (.performDefaultHandling, nil) }
        guard ClientCertOrigin.of(task.currentRequest?.url) == asked, ClientCertOrigin.of(task.originalRequest?.url) == asked else {
            return (.performDefaultHandling, nil)
        }
        let found = ClientCertState.shared.lookup(origin: asked)
        if found.armed { ClientCertState.shared.noteChallenge(task: task.taskIdentifier, presented: found.identity != nil) }
        guard let opened = found.identity else { return (.performDefaultHandling, nil) }
        return (.useCredential, URLCredential(identity: opened.identity, certificates: opened.chain.isEmpty ? nil : opened.chain, persistence: .none))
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
