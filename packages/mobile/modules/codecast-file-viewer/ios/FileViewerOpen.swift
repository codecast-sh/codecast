// One open at run time: the driver of a FileViewerMachine, and the app's presence.
//
// Everything here runs on the main thread, one event at a time. The machine decides, this
// file does: it starts and stops the download, asks the presenter to show, wait for a
// transition or bring the viewer down, and answers JS exactly once.
//
// The presence is installed once, with the module, and is always on: it counts how many
// times the app has entered the background, with the uptime of the last few trips. JS
// reads the count at the tap, before it does anything else, as it was at the time of the
// touch (JS may handle a touch late), and the open carries it. No object per open listens for itself, so
// a trip to the background that happens before an open has any object (the lock setting
// is still being read, the call is still queued) is still seen.

import Foundation
import UIKit

final class FileViewerPresence {
    static let shared = FileViewerPresence()

    private let lock = NSLock()
    private var trips = FileViewerTrips()
    private var installed = false

    /// How many times the app has entered the background. Safe to read from any thread.
    var counter: Int {
        lock.lock(); defer { lock.unlock() }
        return trips.count
    }

    /// The count as it was at `atMs`, a touch time in milliseconds of the system uptime clock
    /// (what a press event's timestamp is). The count now when there is no usable time.
    func counter(atMs: Double?) -> Int {
        lock.lock(); defer { lock.unlock() }
        return trips.count(at: atMs.map { $0 / 1000 })
    }

    /// Main thread only.
    var env: ViewerEnv {
        ViewerEnv(counter: counter, active: UIApplication.shared.applicationState == .active)
    }

    func install() {
        lock.lock()
        let already = installed
        installed = true
        lock.unlock()
        guard !already else { return }
        let center = NotificationCenter.default
        center.addObserver(forName: UIApplication.didEnterBackgroundNotification, object: nil, queue: .main) { [weak self] _ in
            guard let self else { return }
            self.lock.lock(); self.trips.enter(at: ProcessInfo.processInfo.systemUptime); self.lock.unlock()
            FileViewerOpen.deliver(.background)
        }
        center.addObserver(forName: UIApplication.didBecomeActiveNotification, object: nil, queue: .main) { _ in
            FileViewerOpen.deliver(.active)
        }
        center.addObserver(forName: UIApplication.willResignActiveNotification, object: nil, queue: .main) { _ in
            FileViewerOpen.deliver(.inactive)
        }
    }
}

struct FileViewerOpenParams {
    let id: String
    let request: FileViewerRequest
    let fileName: String
    let title: String
    let privacy: Bool
    /// The background count at the tap, when JS read it.
    let epoch: Int?
}

final class FileViewerOpen {
    /// The open that is under way. Main thread only.
    private static var current: FileViewerOpen?

    private let id: String
    private let folder: URL
    private let title: String
    private let privacy: Bool
    private var machine: FileViewerMachine
    private var resolve: (([String: Any]) -> Void)?
    private var download: FileViewerDownload?
    private var file: URL?
    private var queue: [ViewerEvent] = []
    private var running = false

    private init(params: FileViewerOpenParams, folder: URL, epoch: Int, resolve: @escaping ([String: Any]) -> Void) {
        id = params.id
        self.folder = folder
        title = params.title
        privacy = params.privacy
        machine = FileViewerMachine(privacy: params.privacy, epoch: epoch)
        self.resolve = resolve
    }

    // MARK: entry points (main thread)

    static func open(_ params: FileViewerOpenParams, resolve: @escaping ([String: Any]) -> Void) {
        dispatchPrecondition(condition: .onQueue(.main))
        // A viewer that went without a word must not keep every later open busy.
        current?.reconcile()
        if current != nil { return resolve(failed("busy")) }
        guard let (folder, target) = FileViewerFiles.prepare(name: params.fileName) else { return resolve(failed("error")) }
        let epoch = params.epoch ?? FileViewerPresence.shared.counter
        let open = FileViewerOpen(params: params, folder: folder, epoch: epoch, resolve: resolve)
        // The download exists before the open is published, so a cancel always has something to stop.
        open.download = FileViewerDownload(request: params.request, destination: target) { [weak open] result in
            DispatchQueue.main.async { open?.downloaded(result) }
        }
        current = open
        open.start()
    }

    static func cancel(id: String) {
        dispatchPrecondition(condition: .onQueue(.main))
        // A viewer that went without a report must not leave the card on "Opening" until the next activation.
        current?.reconcile()
        guard let open = current, open.id == id else { return }
        open.send(.cancel)
    }

    /// The app's own events: background, active, inactive.
    static func deliver(_ event: ViewerEvent) {
        dispatchPrecondition(condition: .onQueue(.main))
        guard let open = current else { return }
        if event == .active { open.reconcile() }
        open.send(event)
    }

    /// The JS side started again: an open of the old one is cut off. Sent once from the module's creation.
    static func abandon() {
        dispatchPrecondition(condition: .onQueue(.main))
        current?.send(.abandoned)
    }

    /// The session ended: whatever is open, waiting or downloading goes, with the lock on or off.
    static func signedOut() {
        dispatchPrecondition(condition: .onQueue(.main))
        current?.send(.signedOut)
    }

    private static func failed(_ reason: String) -> [String: Any] { ["status": "failed", "reason": reason] }

    // MARK: the loop

    private func start() {
        running = true
        process(machine.begin(FileViewerPresence.shared.env))
        running = false
        drain()
    }

    private func send(_ event: ViewerEvent) {
        queue.append(event)
        drain()
    }

    /// Events that arrive while one is being handled (a present that answers at once) wait their turn.
    private func drain() {
        guard !running else { return }
        running = true
        defer { running = false }
        while !queue.isEmpty {
            let event = queue.removeFirst()
            process(machine.handle(event, FileViewerPresence.shared.env))
        }
    }

    /// A viewer that is gone without a report is reported, so nothing waits on it for ever.
    private func reconcile() {
        switch machine.phase {
        case .presenting, .shown, .closing:
            if FileViewerPresenter.isGone() { send(.dismissed) }
        default:
            break
        }
    }

    private func downloaded(_ result: Result<URL, FileViewerFailure>) {
        guard machine.phase == .downloading else { return }
        switch result {
        case .failure(let reason):
            send(.downloadFailed(reason.rawValue))
        case .success(let url):
            file = url
            var problem = FileViewerSniff.problem(file: url)?.rawValue
            if problem == nil && !FileViewerPresenter.canPreview(url) { problem = FileViewerFailure.unsupported.rawValue }
            send(.downloadArrived(problem: problem))
        }
    }

    private func process(_ effects: [ViewerEffect]) {
        for effect in effects { perform(effect) }
    }

    private func perform(_ effect: ViewerEffect) {
        switch effect {
        case .startDownload:
            download?.start()
        case .cancelDownload:
            download?.cancel()
        case .present:
            guard let file else { return send(.presentRefused) }
            FileViewerPresenter.present(file, title: title, privacy: privacy) { [weak self] in self?.send($0) }
        case .waitTransition:
            FileViewerPresenter.waitTransition { [weak self] in self?.send(.transitionEnded) }
        case .dismiss:
            FileViewerPresenter.dismiss { [weak self] in self?.send($0) }
        case .finishClosed:
            finish(["status": "closed"])
        case .finishFailed(let reason):
            finish(Self.failed(reason))
        }
    }

    /// The answer, once: the viewer and its cover are gone by now, the folder goes, the open is no longer busy.
    private func finish(_ answer: [String: Any]) {
        guard let reply = resolve else { return }
        resolve = nil
        FileViewerPresenter.release()
        download = nil
        FileViewerFiles.remove(folder)
        if Self.current === self { Self.current = nil }
        reply(answer)
    }
}
