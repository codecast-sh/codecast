// Quick Look for one local file.
//
// The system viewer renders on the device, in its own process, and brings its
// own share button. Editing (markup) is off. The presenter answers the machine
// (FileViewerMachine) with events and keeps no policy of its own: whether to show,
// to wait or to close is the machine's call.
//
// With the app lock on (privacy), the viewer is covered the moment the app stops
// being active (the switcher's picture is taken then). Once the app has been in the
// background the cover stays until the viewer is gone. The cover belongs to the viewer:
// it goes when the viewer goes, however that happens, and never outlives it.
//
// UIKit drops a present or a dismiss it is asked for in the middle of another
// transition, and then never calls the completion. So nothing here trusts a completion
// alone: a dismiss is verified a moment later and asked again, and a wait for a
// transition has a timer behind it.
//
// A present can also start late. iOS 26 loads Quick Look before it shows anything: for about a
// second the viewer is neither presented nor being presented, exactly like one UIKit declined.
// So a viewer that was asked for counts as on its way until it arrives or its time is up. While it
// is on its way it is not gone, no other one is presented, and a dismiss waits for it. One that
// comes after its time shows its cover only and leaves by itself.

import QuickLook
import UIKit

private final class ViewerItem: NSObject, QLPreviewItem {
    let previewItemURL: URL?
    let previewItemTitle: String?
    init(url: URL, title: String) {
        previewItemURL = url
        previewItemTitle = title
    }
}

private final class ViewerController: QLPreviewController, QLPreviewControllerDataSource, QLPreviewControllerDelegate {
    private let item: ViewerItem
    private var cover: UIView?
    private var wasInBackground = false
    /// It has been on its way up at least once.
    var arrived = false
    /// Nobody wants it any more: what still arrives is covered from its first frame.
    private(set) var unwanted = false
    /// Nobody waits for it any more either: it takes itself down when it arrives.
    private(set) var givenUp = false
    private var leaving = false
    /// The person closed it, or it went some other way without us asking.
    var onDisappear: (() -> Void)?

    init(item: ViewerItem, privacy: Bool) {
        self.item = item
        super.init(nibName: nil, bundle: nil)
        if privacy {
            let center = NotificationCenter.default
            center.addObserver(self, selector: #selector(appResigned), name: UIApplication.willResignActiveNotification, object: nil)
            center.addObserver(self, selector: #selector(appBackgrounded), name: UIApplication.didEnterBackgroundNotification, object: nil)
            center.addObserver(self, selector: #selector(appActive), name: UIApplication.didBecomeActiveNotification, object: nil)
        }
        dataSource = self
        delegate = self
        modalPresentationStyle = .fullScreen
    }

    required init?(coder: NSCoder) { fatalError("not used") }

    deinit {
        NotificationCenter.default.removeObserver(self)
        let shade = cover
        if shade != nil { DispatchQueue.main.async { shade?.removeFromSuperview() } }
    }

    /// Presented, or being presented: still part of the app's screens.
    var isInHierarchy: Bool { presentingViewController != nil || isBeingPresented }

    func numberOfPreviewItems(in controller: QLPreviewController) -> Int { 1 }
    func previewController(_ controller: QLPreviewController, previewItemAt index: Int) -> QLPreviewItem { item }
    func previewController(_ controller: QLPreviewController, editingModeFor previewItem: QLPreviewItem) -> QLPreviewItemEditingMode { .disabled }
    /// A tapped link goes to the system only when it is a web page (FileViewerLinks): nothing else may start
    /// another app, a call or a deep link of this app from inside a document.
    func previewController(_ controller: QLPreviewController, shouldOpen url: URL, for item: QLPreviewItem) -> Bool {
        FileViewerLinks.allows(url)
    }

    /// Asked for, and nothing of it seen yet: it may still come.
    var isOnItsWay: Bool { !arrived && !givenUp && !isInHierarchy }

    func hide() {
        unwanted = true
        addCover()
    }

    func giveUp() {
        givenUp = true
        hide()
        leave()
    }

    override func viewWillAppear(_ animated: Bool) {
        super.viewWillAppear(animated)
        arrived = true
        if unwanted || cover != nil { raiseCover() }
    }

    override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        if unwanted || cover != nil { raiseCover() }
        if givenUp { leave() }
    }

    /// Quick Look adds views of its own while it comes up.
    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        if let cover, cover.superview === view, view.subviews.last !== cover { raiseCover() }
    }

    /// UIKit can drop a dismiss, so it is asked again until the viewer is gone.
    private func leave() {
        guard !leaving, presentingViewController != nil else { return }
        leaving = true
        presentingViewController?.dismiss(animated: false)
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.35) { [weak self] in
            self?.leaving = false
            self?.leave()
        }
    }

    override func viewDidDisappear(_ animated: Bool) {
        super.viewDidDisappear(animated)
        guard isBeingDismissed || presentingViewController == nil else { return }
        // Nobody else takes the cover off one that was given up on, and it lies over the whole app.
        if givenUp { removeCover() }
        onDisappear?()
    }

    @objc private func appResigned() { addCover() }

    /// The cover on top of everything, also of what came up since it was made.
    private func raiseCover() {
        guard let cover else { return addCover() }
        let host: UIView = view.window ?? view
        cover.frame = host.bounds
        cover.subviews.first?.center = CGPoint(x: cover.bounds.midX, y: cover.bounds.midY)
        host.addSubview(cover)
    }

    private func addCover() {
        guard cover == nil else { return }
        let host: UIView = view.window ?? view
        let shade = UIView(frame: host.bounds)
        shade.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        shade.backgroundColor = .systemBackground
        shade.isUserInteractionEnabled = true
        let lock = UIImageView(image: UIImage(systemName: "lock.fill"))
        lock.tintColor = .secondaryLabel
        lock.contentMode = .scaleAspectFit
        lock.frame = CGRect(x: 0, y: 0, width: 36, height: 36)
        lock.center = CGPoint(x: shade.bounds.midX, y: shade.bounds.midY)
        lock.autoresizingMask = [.flexibleLeftMargin, .flexibleRightMargin, .flexibleTopMargin, .flexibleBottomMargin]
        shade.addSubview(lock)
        host.addSubview(shade)
        cover = shade
    }

    @objc private func appBackgrounded() {
        wasInBackground = true
    }

    @objc private func appActive() {
        // Away in the background: the cover stays until the viewer is gone.
        guard !wasInBackground, !unwanted else { return }
        removeCover()
    }

    func removeCover() {
        cover?.removeFromSuperview()
        cover = nil
    }
}

/// Fires its action once, from whichever of several triggers comes first.
private final class Once {
    private var fired = false
    private let action: () -> Void
    init(_ action: @escaping () -> Void) { self.action = action }
    func fire() {
        guard !fired else { return }
        fired = true
        action()
    }
}

enum FileViewerPresenter {
    private static var current: ViewerController?
    /// Where the viewer's own closing is reported: the latest asker.
    private static var report: ((ViewerEvent) -> Void)?
    private static var dismissing = false
    private static var attempt = 0
    /// How long a viewer may take to arrive, counted in looks and not by the clock: a suspended app makes none.
    /// One that iOS keeps running in the background (a call, a recording) goes on looking, and at worst the open fails.
    private static let look = 0.1
    private static let looks = 50

    /// Whether Quick Look can show the file at `url`.
    static func canPreview(_ url: URL) -> Bool {
        QLPreviewController.canPreview(url as NSURL)
    }

    /// No viewer, or one that is no longer part of the app's screens.
    static func isGone() -> Bool {
        guard let current else { return true }
        return !current.isInHierarchy && !current.isOnItsWay
    }

    /// Presents the viewer over the app's top screen. Answers at once with `presentBusy` (the top screen
    /// is coming or going) or `presentRefused` (there is no screen), else later with `presentCompleted`, or
    /// `presentRefused` when the viewer never came. The machine retries both of the first two after a wait.
    static func present(_ url: URL, title: String, privacy: Bool, report answer: @escaping (ViewerEvent) -> Void) {
        if let stale = current, isGone() { forget(stale) }
        guard current == nil else { return answer(.presentRefused) }
        guard let root = rootController() else { return answer(.presentRefused) }
        if transitioning(root) != nil { return answer(.presentBusy) }
        let controller = ViewerController(item: ViewerItem(url: url, title: title), privacy: privacy)
        current = controller
        report = answer
        controller.onDisappear = { [weak controller] in
            guard let controller else { return }
            gone(controller)
        }
        let host = top(of: root)
        host.present(controller, animated: true) {
            // A viewer that was already reported gone has nothing more to say.
            guard current === controller else { return }
            let onScreen = controller.isInHierarchy && controller.view.window != nil
            if !onScreen { drop(controller) }
            answer(.presentCompleted(onScreen: onScreen))
        }
        if controller.isInHierarchy { controller.arrived = true } else { awaitArrival(controller, over: host, looks: looks) }
    }

    /// Looks for a viewer that has not shown up yet until it arrives. Over when its time is up, or when another
    /// screen came up in its place: UIKit declined it, which it does without calling the completion.
    private static func awaitArrival(_ controller: ViewerController, over host: UIViewController, looks left: Int) {
        DispatchQueue.main.asyncAfter(deadline: .now() + look) {
            guard current === controller else { return }
            if !controller.isOnItsWay {
                controller.arrived = true
                // Asked to go before it came: now there is something to take down. One that came and went is over too.
                if controller.unwanted { startDismiss(controller) }
                return
            }
            let taken = host.presentedViewController.map { $0 !== controller } ?? false
            if left > 0 && !taken { return awaitArrival(controller, over: host, looks: left - 1) }
            let answer = report
            let event: ViewerEvent = controller.unwanted ? .dismissed : .presentRefused
            abandon(controller)
            answer?(event)
        }
    }

    /// Calls `then` once the transition that is running ends, and never later than a timer. When none is
    /// visibly running (UIKit declined a present for a presentation it has not started to show), after a
    /// short pause, so that a retry does not come before the cause has had a chance to show itself.
    static func waitTransition(_ then: @escaping () -> Void) {
        let once = Once(then)
        let busy = rootController().flatMap { transitioning($0) }
        guard let busy else {
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.25) { once.fire() }
            return
        }
        // UIKit tracks the transition and calls back when it ends. The timer below is for a callback that never comes.
        _ = busy.transitionCoordinator?.animate(alongsideTransition: nil, completion: { _ in DispatchQueue.main.async { once.fire() } })
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.8) { once.fire() }
    }

    /// Brings the viewer down, with a share or print sheet over it, and reports `dismissed` once it is gone.
    /// Asking while one is running is harmless.
    static func dismiss(report answer: @escaping (ViewerEvent) -> Void) {
        guard let controller = current else { return answer(.dismissed) }
        report = answer
        // Not there yet: `awaitArrival` takes it down when it comes, and nothing of the document shows until then.
        if controller.isOnItsWay { return controller.hide() }
        if !controller.isInHierarchy {
            forget(controller)
            return answer(.dismissed)
        }
        startDismiss(controller)
    }

    private static func startDismiss(_ controller: ViewerController) {
        guard !dismissing else { return }
        dismissing = true
        step(controller, tries: 0)
    }

    /// The open is over: no cover, no viewer to keep track of.
    static func release() {
        if let current { drop(current) }
        dismissing = false
    }

    // MARK: inside

    private static func step(_ controller: ViewerController, tries: Int) {
        guard current === controller else { dismissing = false; return }
        if !controller.isInHierarchy { return finishDismiss(controller) }
        if tries >= 20 { dismissing = false; return }
        if let root = rootController(), transitioning(root) != nil {
            waitTransition { step(controller, tries: tries + 1) }
            return
        }
        // Dismissing the viewer itself would only take away a sheet on top of it:
        // the screen below it takes the whole stack with it.
        let below = controller.presentingViewController ?? controller
        attempt += 1
        let mine = attempt
        below.dismiss(animated: false) { DispatchQueue.main.async { verify(controller, mine, tries) } }
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.35) { verify(controller, mine, tries) }
    }

    private static func verify(_ controller: ViewerController, _ mine: Int, _ tries: Int) {
        guard attempt == mine else { return }
        guard current === controller else { dismissing = false; return }
        if !controller.isInHierarchy { return finishDismiss(controller) }
        step(controller, tries: tries + 1)
    }

    private static func finishDismiss(_ controller: ViewerController) {
        let answer = report
        forget(controller)
        dismissing = false
        answer?(.dismissed)
    }

    /// The viewer went without us asking (Done, a swipe down).
    private static func gone(_ controller: ViewerController) {
        guard current === controller else { return }
        let answer = report
        forget(controller)
        dismissing = false
        answer?(.dismissed)
    }

    /// Lets go of a viewer, whatever state it is in: one that is there or may still come leaves by itself.
    private static func drop(_ controller: ViewerController) {
        if controller.isInHierarchy || controller.isOnItsWay { abandon(controller) } else { forget(controller) }
    }

    /// Nobody waits for this viewer any more. It keeps its cover and leaves by itself, now or when it comes.
    private static func abandon(_ controller: ViewerController) {
        controller.giveUp()
        controller.onDisappear = nil
        if current === controller {
            current = nil
            report = nil
        }
    }

    private static func forget(_ controller: ViewerController) {
        controller.onDisappear = nil
        controller.removeCover()
        if current === controller {
            current = nil
            report = nil
        }
    }

    private static func rootController() -> UIViewController? {
        let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
        let scene = scenes.first { $0.activationState == .foregroundActive } ?? scenes.first
        return scene?.windows.first { $0.isKeyWindow }?.rootViewController
    }

    private static func top(of root: UIViewController) -> UIViewController {
        var top = root
        while let next = top.presentedViewController { top = next }
        return top
    }

    /// The first screen of the stack that is coming or going.
    private static func transitioning(_ root: UIViewController) -> UIViewController? {
        var screen: UIViewController? = root
        while let current = screen {
            if current.isBeingPresented || current.isBeingDismissed { return current }
            screen = current.presentedViewController
        }
        return nil
    }
}
