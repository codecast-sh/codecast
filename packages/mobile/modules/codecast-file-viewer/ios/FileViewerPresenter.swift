// Quick Look for one local file.
//
// The system viewer renders on the device, in its own process, and brings its
// own share button. Editing (markup) is off. The controller reports once when
// it is gone, whether the person pressed Done, swiped it down, or it was
// dismissed some other way.
//
// With the app lock on (privacy), the viewer must not outlive the app being
// put away: the lock screen is drawn under a presented screen, so the viewer
// would stay readable in the app switcher and over the lock. It is covered the
// moment the app stops being active (the switcher's picture is taken then) and
// the whole stack it sits in (a share or print sheet on top of it included) is
// closed when the app reaches the background. Once the app has been in the
// background the cover stays until the viewer is gone. A plain inactive and
// active again (Control Center, a system alert) lifts the cover.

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
    private var onClose: (() -> Void)?
    private let privacy: Bool
    private var cover: UIView?
    private var wasInBackground = false

    init(item: ViewerItem, privacy: Bool, onClose: @escaping () -> Void) {
        self.item = item
        self.privacy = privacy
        self.onClose = onClose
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

    func numberOfPreviewItems(in controller: QLPreviewController) -> Int { 1 }
    func previewController(_ controller: QLPreviewController, previewItemAt index: Int) -> QLPreviewItem { item }
    func previewController(_ controller: QLPreviewController, editingModeFor previewItem: QLPreviewItem) -> QLPreviewItemEditingMode { .disabled }

    override func viewDidDisappear(_ animated: Bool) {
        super.viewDidDisappear(animated)
        if isBeingDismissed || presentingViewController == nil { closed() }
    }

    deinit { NotificationCenter.default.removeObserver(self) }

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
        takeAway()
    }

    @objc private func appActive() {
        // Away in the background: the cover stays until the viewer is gone.
        guard !wasInBackground else { return }
        cover?.removeFromSuperview()
        cover = nil
    }

    /// Closes the viewer and everything presented over it. Dismissing the viewer itself
    /// would only take away a sheet on top of it, so the controller below it does the work.
    func takeAway() {
        let done: () -> Void = { [weak self] in self?.closed() }
        if let below = presentingViewController {
            below.dismiss(animated: false, completion: done)
        } else {
            dismiss(animated: false, completion: done)
        }
    }

    /// Gone without ever having been shown: no answer to give.
    func abandon() {
        onClose = nil
        cover?.removeFromSuperview()
        cover = nil
    }

    func closed() {
        cover?.removeFromSuperview()
        cover = nil
        let callback = onClose
        onClose = nil
        callback?()
    }
}

enum FileViewerPresenter {
    private static var current: ViewerController?

    /// Whether Quick Look can show the file at `url`.
    static func canPreview(_ url: URL) -> Bool {
        QLPreviewController.canPreview(url as NSURL)
    }

    /// Presents the viewer over the app's top screen. `onClose` runs once when it is gone, `onFailure`
    /// once when it never got on screen. If the top screen is still coming or going (a sheet that is
    /// closing) it waits for the end of that once, and gives up if the screen is still busy.
    @MainActor
    static func present(_ url: URL, title: String, privacy: Bool, onClose: @escaping () -> Void, onFailure: @escaping () -> Void) {
        guard current == nil else { return onFailure() }
        attempt(url, title: title, privacy: privacy, onClose: onClose, onFailure: onFailure, waited: false)
    }

    @MainActor
    private static func attempt(_ url: URL, title: String, privacy: Bool, onClose: @escaping () -> Void, onFailure: @escaping () -> Void, waited: Bool) {
        guard let top = topController() else { return onFailure() }
        if top.isBeingDismissed || top.isBeingPresented {
            guard !waited else { return onFailure() }
            let again: () -> Void = {
                DispatchQueue.main.async { attempt(url, title: title, privacy: privacy, onClose: onClose, onFailure: onFailure, waited: true) }
            }
            if let coordinator = top.transitionCoordinator {
                coordinator.animate(alongsideTransition: nil) { _ in again() }
            } else {
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.5, execute: again)
            }
            return
        }
        let controller = ViewerController(item: ViewerItem(url: url, title: title), privacy: privacy) {
            current = nil
            onClose()
        }
        current = controller
        let refuse: () -> Void = {
            guard current === controller else { return }
            current = nil
            controller.abandon()
            onFailure()
        }
        top.present(controller, animated: true) {
            // Done presenting: it has to be on screen, or nothing will ever close it.
            if controller.presentingViewController == nil || controller.view.window == nil { refuse() }
        }
        // UIKit declines a presentation it cannot make without calling the completion.
        if controller.presentingViewController == nil && !controller.isBeingPresented { refuse() }
    }

    /// The screen that is on top, whether or not it is still moving.
    @MainActor
    private static func topController() -> UIViewController? {
        let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
        let scene = scenes.first { $0.activationState == .foregroundActive } ?? scenes.first
        var top = scene?.windows.first { $0.isKeyWindow }?.rootViewController
        while let next = top?.presentedViewController { top = next }
        return top
    }
}
