// FileViewerDownload against a stand-in network (a URLProtocol): where the bytes go while they arrive, what is
// left behind when it goes wrong, and that the size is capped as the bytes come.
// The point of the data task: the partial file lives in the open's own folder, never in the system's tmp, so a kill
// leaves it where the next launch's sweep reaches it. Run by swift.test.ts.
//
// The system's tmp is shared with every other program, so the test never lists it. It asks this program's own open
// files instead (what a download task would have open there, a CFNetworkDownload_*.tmp), and for a file it saw open
// it checks afterwards that the file is gone.
import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif
#if canImport(Darwin)
import Darwin
#endif

var failures = 0
var checks = 0
func yes(_ label: String, _ ok: Bool, _ detail: @autoclosure () -> String = "") {
    checks += 1
    if !ok { failures += 1; print("FAIL \(label) \(detail())") }
}

struct Script {
    var status = 200
    var headers: [String: String] = ["Content-Type": "application/pdf"]
    var chunks: [Data] = []
    /// After this many chunks the answer stops and waits (the test looks around, then lets it go on).
    var holdAfter: Int? = nil
    var redirectTo: String? = nil
    /// The connection fails with this (a server that turns a client away).
    var failWith: URLError.Code? = nil
}

final class Stub: URLProtocol {
    static var script = Script()
    static let lock = NSLock()
    static var sent = 0
    static var reachedHold = DispatchSemaphore(value: 0)
    static var release = DispatchSemaphore(value: 0)
    private var stopped = false

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func stopLoading() { stopped = true }
    override func startLoading() {
        let script = Stub.script
        DispatchQueue.global().async {
            let url = self.request.url!
            if let to = script.redirectTo {
                let response = HTTPURLResponse(url: url, statusCode: 302, httpVersion: "HTTP/1.1", headerFields: ["Location": to])!
                self.client?.urlProtocol(self, wasRedirectedTo: URLRequest(url: URL(string: to)!), redirectResponse: response)
                return
            }
            if let code = script.failWith { return self.client?.urlProtocol(self, didFailWithError: URLError(code)) ?? () }
            let response = HTTPURLResponse(url: url, statusCode: script.status, httpVersion: "HTTP/1.1", headerFields: script.headers)!
            self.client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
            for (i, chunk) in script.chunks.enumerated() {
                if self.stopped { return }
                if script.holdAfter == i {
                    Stub.reachedHold.signal()
                    _ = Stub.release.wait(timeout: .now() + 10)
                    if self.stopped { return }
                }
                self.client?.urlProtocol(self, didLoad: chunk)
                Stub.lock.lock(); Stub.sent += 1; Stub.lock.unlock()
                usleep(2000)
            }
            if !self.stopped { self.client?.urlProtocolDidFinishLoading(self) }
        }
    }
}

var sessionConfig: URLSessionConfiguration?
FileViewerDownload.configure = { $0.protocolClasses = [Stub.self]; sessionConfig = $0 }

func names(_ dir: URL) -> Set<String> { Set((try? FileManager.default.contentsOfDirectory(atPath: dir.path)) ?? []) }
let tmp = URL(fileURLWithPath: NSTemporaryDirectory())
// The folders of these opens live in a root of the test's own (the app's are under Caches/CodecastFileViewer).
let testRoot = tmp.appendingPathComponent("fileviewer-download-\(UUID().uuidString)", isDirectory: true)
try? FileManager.default.createDirectory(at: testRoot, withIntermediateDirectories: true)
/// The path as the kernel reports an open file's (/private/var for /var), which resolvingSymlinksInPath does not give.
func realPath(_ url: URL) -> String {
    var buffer = [CChar](repeating: 0, count: Int(PATH_MAX))
    return realpath(url.path, &buffer) != nil ? String(cString: buffer) : url.path
}
let tmpPath = realPath(tmp)
let rootPath = realPath(testRoot)

/// The paths of the files this program has open: its own descriptors, so no other program's file can be in it.
func openFiles() -> Set<String> {
    var paths = Set<String>()
    #if canImport(Darwin)
    let bytes = proc_pidinfo(getpid(), PROC_PIDLISTFDS, 0, nil, 0)
    guard bytes > 0 else { return paths }
    var fds = [proc_fdinfo](repeating: proc_fdinfo(), count: Int(bytes) / MemoryLayout<proc_fdinfo>.stride)
    let got = proc_pidinfo(getpid(), PROC_PIDLISTFDS, 0, &fds, bytes)
    for fd in fds.prefix(Int(max(got, 0)) / MemoryLayout<proc_fdinfo>.stride) where fd.proc_fdtype == UInt32(PROX_FDTYPE_VNODE) {
        var info = vnode_fdinfowithpath()
        let size = Int32(MemoryLayout<vnode_fdinfowithpath>.size)
        guard proc_pidfdinfo(getpid(), fd.proc_fd, PROC_PIDFDVNODEPATHINFO, &info, size) == size else { continue }
        paths.insert(withUnsafePointer(to: &info.pvip.vip_path) {
            $0.withMemoryRebound(to: CChar.self, capacity: Int(MAXPATHLEN)) { String(cString: $0) }
        })
    }
    #else
    for fd in (try? FileManager.default.contentsOfDirectory(atPath: "/proc/self/fd")) ?? [] {
        if let path = try? FileManager.default.destinationOfSymbolicLink(atPath: "/proc/self/fd/\(fd)") { paths.insert(path) }
    }
    #endif
    return paths
}
/// What this program has open in the system's tmp, leaving out the root its opens' folders live in.
func openInTmp() -> Set<String> {
    openFiles().filter { $0.hasPrefix(tmpPath + "/") && !$0.hasPrefix(rootPath + "/") }
}
/// Files seen open in the tmp during a download: afterwards none of them may be left.
var seenInTmp = Set<String>()
func newFolder(_ name: String) -> (URL, URL) {
    let folder = testRoot.appendingPathComponent(UUID().uuidString, isDirectory: true)
    try! FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    return (folder, folder.appendingPathComponent(name))
}
func removeFolder(_ folder: URL) { try? FileManager.default.removeItem(at: folder) }

struct Outcome { var result: Result<URL, FileViewerFailure>?; var folder: URL; var target: URL }

/// Runs one download; `during` is called while it is held open (when the script holds).
func run(_ label: String, _ script: Script, maxBytes: Int64 = 1_000_000, expected: Int64? = nil, name: String = "doc.pdf",
         url: String = "https://files.example.test/doc", during: ((FileViewerDownload, URL) -> Void)? = nil) -> Outcome {
    Stub.script = script
    Stub.lock.lock(); Stub.sent = 0; Stub.lock.unlock()
    Stub.reachedHold = DispatchSemaphore(value: 0)
    Stub.release = DispatchSemaphore(value: 0)
    let (folder, target) = newFolder(name)
    let done = DispatchSemaphore(value: 0)
    var result: Result<URL, FileViewerFailure>?
    let request = FileViewerRequest(url: URL(string: url)!, headers: [:], maxBytes: maxBytes, expectedSize: expected, timeout: 5)
    let download = FileViewerDownload(request: request, destination: target) { result = $0; done.signal() }
    download.start()
    if script.holdAfter != nil {
        if Stub.reachedHold.wait(timeout: .now() + 10) == .timedOut { yes("\(label): the stand-in network held the answer", false) }
        during?(download, folder)
        Stub.release.signal()
    }
    if done.wait(timeout: .now() + 15) == .timedOut { yes("\(label): the download ended", false); exit(1) }
    return Outcome(result: result, folder: folder, target: target)
}

func fails(_ o: Outcome, _ want: FileViewerFailure) -> Bool {
    if case .failure(let got)? = o.result { return got == want }
    return false
}

let body = Data(repeating: 0x25, count: 600)
let chunks = [body, body, body]   // 1800 bytes

// 1. While it arrives, the partial file is in the open's own folder and this program has no file open in the system's tmp.
var script = Script(chunks: chunks, holdAfter: 2)
let ok = run("success", script, expected: 1800, during: { _, folder in
    let inFolder = names(folder)
    yes("partial: exactly one file in the open's folder while it arrives", inFolder.count == 1, "\(inFolder)")
    yes("partial: it is a partial file, not the final name", inFolder.allSatisfy { $0.hasPrefix(".part-") }, "\(inFolder)")
    let open = openInTmp()
    seenInTmp.formUnion(open)
    yes("partial: no file of ours is open in the system's tmp while it arrives", open.isEmpty, "\(open)")
})
if case .success(let url)? = ok.result {
    yes("success: the file is at its place", url == ok.target)
    yes("success: the bytes are all there", (try? Data(contentsOf: url))?.count == 1800)
    yes("success: the folder holds only the file", names(ok.folder) == [ok.target.lastPathComponent], "\(names(ok.folder))")
} else { yes("success: it succeeds", false, "\(String(describing: ok.result))") }
yes("success: no file of ours is open in the system's tmp", openInTmp().isEmpty, "\(openInTmp())")
removeFolder(ok.folder)

// 2. The cap holds as the bytes come: the answer is stopped long before its end, and nothing is left.
let big = Script(chunks: Array(repeating: Data(repeating: 0x41, count: 1000), count: 400))
let tooBig = run("cap", big, maxBytes: 5000)
yes("cap: too_large", fails(tooBig, .tooLarge), "\(String(describing: tooBig.result))")
Stub.lock.lock(); let sentBeforeStop = Stub.sent; Stub.lock.unlock()
yes("cap: stopped while it arrived, not after (\(sentBeforeStop) of 400 chunks sent)", sentBeforeStop < 100)
yes("cap: nothing left in the folder", names(tooBig.folder).isEmpty, "\(names(tooBig.folder))")
removeFolder(tooBig.folder)

// 3. Answers that are not a file leave nothing.
var notFound = Script(chunks: [body]); notFound.status = 404
let nf = run("404", notFound)
yes("404: not_found", fails(nf, .notFound)); yes("404: nothing left", names(nf.folder).isEmpty, "\(names(nf.folder))")
removeFolder(nf.folder)

var page = Script(chunks: [body]); page.headers = ["Content-Type": "text/html; charset=utf-8"]
let pg = run("html", page)
yes("html: proxy", fails(pg, .proxy)); yes("html: nothing left", names(pg.folder).isEmpty, "\(names(pg.folder))")
removeFolder(pg.folder)

let wrong = run("size", Script(chunks: chunks), expected: 999)
yes("size: mismatch", fails(wrong, .mismatch)); yes("size: nothing left", names(wrong.folder).isEmpty, "\(names(wrong.folder))")
removeFolder(wrong.folder)

var down = Script(chunks: chunks); down.redirectTo = "http://files.example.test/elsewhere"
let hop = run("redirect", down)
yes("redirect to http: insecure", fails(hop, .insecure), "\(String(describing: hop.result))")
yes("redirect to http: nothing left", names(hop.folder).isEmpty)
removeFolder(hop.folder)

let plain = run("http url", Script(chunks: chunks), url: "http://files.example.test/doc")
yes("http url: insecure, nothing sent", fails(plain, .insecure))
removeFolder(plain.folder)

// 3a. The session shares nothing: nothing that presented the identity can be kept or reused for anything else.
yes("session: no credential storage, cache or cookies", sessionConfig?.urlCredentialStorage == nil && sessionConfig?.urlCache == nil && sessionConfig?.httpCookieStorage == nil, "\(String(describing: sessionConfig))")

// 3b. The client certificate module's answers reach the session through `certificate`, and only for a client
// certificate request: every other challenge goes to the system, as if the method were not there.
final class NoSender: NSObject, URLAuthenticationChallengeSender {
    func use(_ credential: URLCredential, for challenge: URLAuthenticationChallenge) {}
    func continueWithoutCredential(for challenge: URLAuthenticationChallenge) {}
    func cancel(_ challenge: URLAuthenticationChallenge) {}
}
func challenge(_ method: String) -> URLAuthenticationChallenge {
    let space = URLProtectionSpace(host: "files.example.test", port: 443, protocol: "https", realm: nil, authenticationMethod: method)
    return URLAuthenticationChallenge(protectionSpace: space, proposedCredential: nil, previousFailureCount: 0, failureResponse: nil, error: nil, sender: NoSender())
}
func answerTo(_ method: String) -> (URLSession.AuthChallengeDisposition, URLCredential?) {
    let (folder, target) = newFolder("doc.pdf")
    defer { removeFolder(folder) }
    let request = FileViewerRequest(url: URL(string: "https://files.example.test/doc")!, headers: [:], maxBytes: 1000, expectedSize: nil, timeout: 5)
    let download = FileViewerDownload(request: request, destination: target) { _ in }
    let session = URLSession(configuration: .ephemeral)
    defer { session.invalidateAndCancel() }
    let task = session.dataTask(with: URL(string: "https://files.example.test/doc")!)
    var got: (URLSession.AuthChallengeDisposition, URLCredential?)?
    download.urlSession(session, task: task, didReceive: challenge(method)) { got = ($0, $1) }
    return got ?? (.cancelAuthenticationChallenge, nil)
}
var asked: [String] = []
let lent = URLCredential(user: "lent", password: "x", persistence: .none)
FileViewerDownload.certificate = FileViewerCertificate(
    answer: { _, ch in asked.append(ch.protectionSpace.authenticationMethod); return (.useCredential, lent, nil) },
    refusal: { error, _, _ in (error as? URLError)?.code == .clientCertificateRequired ? .certRequired : nil })
let given = answerTo(NSURLAuthenticationMethodClientCertificate)
yes("certificate: a client certificate request is answered by the module's answer", given.0 == .useCredential && given.1 === lent && asked.count == 1)
for method in [NSURLAuthenticationMethodServerTrust, NSURLAuthenticationMethodHTTPBasic, NSURLAuthenticationMethodNTLM] {
    let other = answerTo(method)
    yes("certificate: \(method) goes to the system", other.0 == .performDefaultHandling && other.1 == nil)
}
yes("certificate: the module was asked about nothing but the client certificate request", asked.count == 1, "\(asked)")
FileViewerDownload.certificate = nil
let alone = answerTo(NSURLAuthenticationMethodClientCertificate)
yes("certificate: with no module a client certificate request goes to the system too", alone.0 == .performDefaultHandling && alone.1 == nil)

var turnedAway = Script(chunks: [body]); turnedAway.failWith = .clientCertificateRequired
let plainFail = run("no module", turnedAway)
yes("certificate: with no module a refused connection is a plain error", fails(plainFail, .error), "\(String(describing: plainFail.result))")
removeFolder(plainFail.folder)
FileViewerDownload.certificate = FileViewerCertificate(
    answer: { _, _ in (.performDefaultHandling, nil, nil) },
    refusal: { error, _, _ in (error as? URLError)?.code == .clientCertificateRequired ? .certRequired : nil })
let named = run("refused", turnedAway)
yes("certificate: a connection the module calls a refused certificate ends with its own failure", fails(named, .certRequired), "\(String(describing: named.result))")
yes("certificate: and leaves nothing", names(named.folder).isEmpty)
removeFolder(named.folder)
var timedOut = Script(chunks: [body]); timedOut.failWith = .timedOut
let late = run("timeout", timedOut)
yes("certificate: a failure the module does not call a refusal keeps its own reason", fails(late, .timeout), "\(String(describing: late.result))")
removeFolder(late.folder)
FileViewerDownload.certificate = nil

// 4. A cancel while it arrives: cancelled, and the partial file is gone with it.
let cancelled = run("cancel", Script(chunks: chunks + chunks, holdAfter: 2), during: { download, folder in
    yes("cancel: the partial file exists while it arrives", names(folder).count == 1, "\(names(folder))")
    download.cancel()
})
yes("cancel: cancelled", fails(cancelled, .cancelled), "\(String(describing: cancelled.result))")
yes("cancel: nothing left in the folder", names(cancelled.folder).isEmpty, "\(names(cancelled.folder))")
removeFolder(cancelled.folder)

yes("end: nothing seen open in the system's tmp is left there", seenInTmp.allSatisfy { !FileManager.default.fileExists(atPath: $0) }, "\(seenInTmp)")
yes("end: no file of ours is open in the system's tmp", openInTmp().isEmpty, "\(openInTmp())")
removeFolder(testRoot)
if failures > 0 { print("FAIL download: \(failures) of \(checks)"); exit(1) }
print("ok download: \(checks) cases")
