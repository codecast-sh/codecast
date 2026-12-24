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

    override func viewDidDisappear(_ animated: Bool) {
        super.viewDidDisappear(animated)
        if isBeingDismissed || presentingViewController == nil { onDisappear?() }
    }

    @objc private func appResigned() {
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
        guard !wasInBackground else { return }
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

    /// Whether Quick Look can show the file at `url`.
    static func canPreview(_ url: URL) -> Bool {
        QLPreviewController.canPreview(url as NSURL)
    }

    /// No viewer, or one that is no longer part of the app's screens.
    static func isGone() -> Bool {
        guard let current else { return true }
        return !current.isInHierarchy
    }

    /// Presents the viewer over the app's top screen. Answers at once with `presentBusy` (the top screen
    /// is coming or going) or `presentRefused` (UIKit declined, or there is no screen), else later with
    /// `presentCompleted`. The machine retries both of the first two after a wait.
    static func present(_ url: URL, title: String, privacy: Bool, report answer: @escaping (ViewerEvent) -> Void) {
        if let stale = current, !stale.isInHierarchy { forget(stale) }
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
        top(of: root).present(controller, animated: true) {
            // A viewer that was already reported gone has nothing more to say.
            guard current === controller else { return }
            let onScreen = controller.isInHierarchy && controller.view.window != nil
            if !onScreen { forget(controller) }
            answer(.presentCompleted(onScreen: onScreen))
        }
        // UIKit declines a presentation it cannot make without calling the completion.
        if !controller.isInHierarchy {
            forget(controller)
            answer(.presentRefused)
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
        if !controller.isInHierarchy {
            forget(controller)
            return answer(.dismissed)
        }
        guard !dismissing else { return }
        dismissing = true
        step(controller, tries: 0)
    }

    /// The open is over: no cover, no viewer to keep track of.
    static func release() {
        if let current { forget(current) }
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
