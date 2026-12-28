// JS face of the file viewer (modules/codecast-file-viewer/index.ts).
//
// open downloads one file in a session of its own, keeps it in a folder of its
// own, shows it in Quick Look, and answers when the viewer is closed or the
// attempt failed. It never rejects: the answer says which. One open at a time.
//
// The life of an open is FileViewerMachine, driven by FileViewerOpen on the main
// thread. cancel stops an open until UIKit says the viewer is shown, also while it is
// on its way up. From then on the person alone closes it (Done, a swipe down), and a
// card that scrolls away or unmounts does not take the document with it. With the app
// lock on, an open belongs to the count of background trips at the tap (presence,
// epoch): a different count at any step ends the open or takes the viewer down.

import ExpoModulesCore
import Foundation

public class CodecastFileViewerModule: Module {
    public func definition() -> ModuleDefinition {
        Name("CodecastFileViewer")

        // The presence is always on from the moment the module exists. The module is created again when
        // the JS side restarts (an update applied, a server switched), and then the app starts over locked
        // without a trip to the background: what an open of the old JS left (a download, a wait, a viewer)
        // is cut off. Queued on the main queue, so it runs before any open of the new JS.
        OnCreate {
            FileViewerPresence.shared.install()
            FileViewerCertificateLink.install()
            DispatchQueue.main.async { FileViewerOpen.abandon() }
        }

        /// Whether this binary can show a file in Quick Look.
        Function("support") { () -> Bool in true }

        /// How many times the app has entered the background, as it was at `atMs` (the touch time of the
        /// press, in milliseconds of the system uptime clock), or now when there is no usable time.
        /// Read at the press, before anything else.
        Function("presence") { (atMs: Double?) -> Int in
            FileViewerPresence.shared.install()
            return FileViewerPresence.shared.counter(atMs: atMs)
        }

        /// Options: id, url, headers, fileName (already safe), title, maxBytes,
        /// expectedSize (0 when unknown), timeoutMs, privacyCover (the app lock is on),
        /// epoch (presence at the tap).
        AsyncFunction("open") { (options: [String: Any], promise: Promise) in
            let reply: ([String: Any]) -> Void = { promise.resolve($0) }
            let failed: (String) -> [String: Any] = { ["status": "failed", "reason": $0] }
            let id = options["id"] as? String ?? ""
            guard let text = options["url"] as? String, let url = URL(string: text), !id.isEmpty,
                  let name = options["fileName"] as? String else { return reply(failed("error")) }
            let expected = Int64((options["expectedSize"] as? Double) ?? 0)
            let request = FileViewerRequest(
                url: url,
                headers: (options["headers"] as? [String: String]) ?? [:],
                maxBytes: Int64((options["maxBytes"] as? Double) ?? 25_000_000),
                expectedSize: expected > 0 ? expected : nil,
                timeout: ((options["timeoutMs"] as? Double) ?? 30_000) / 1000
            )
            FileViewerOpen.open(FileViewerOpenParams(
                id: id,
                request: request,
                fileName: name,
                title: (options["title"] as? String) ?? name,
                privacy: (options["privacyCover"] as? Bool) ?? false,
                epoch: (options["epoch"] as? Double).map { Int($0) }
            ), resolve: reply)
        }.runOnQueue(.main)

        /// Stops an open that has not been shown. An open viewer stays until the person closes it.
        /// Queued behind `open` on the main queue, so a cancel never overtakes its own open.
        Function("cancel") { (id: String) in
            DispatchQueue.main.async { FileViewerOpen.cancel(id: id) }
        }

        /// The session ended: an open document comes down, one that is downloading or waiting ends, and the
        /// sheets over the viewer (share, print, Save to Files) go with it. Lock or no lock.
        Function("signedOut") {
            DispatchQueue.main.async { FileViewerOpen.signedOut() }
        }

        /// Deletes what an earlier run left behind; how many folders went.
        Function("sweep") { () -> Int in FileViewerFiles.sweep() }
    }
}
