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
// closed when the app reaches the background.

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
        dismiss(animated: false)
    }

    @objc private func appActive() {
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

    /// Presents the viewer over the app's top screen; `onClose` runs once when it is gone. False when nothing could present it.
    @MainActor
    static func present(_ url: URL, title: String, privacy: Bool, onClose: @escaping () -> Void) -> Bool {
        guard current == nil, let top = topController() else { return false }
        let controller = ViewerController(item: ViewerItem(url: url, title: title), privacy: privacy) {
            current = nil
            onClose()
        }
        current = controller
        top.present(controller, animated: true)
        return true
    }

    /// Takes the viewer off the screen, as when the app is asked to cancel.
    @MainActor
    static func dismiss() {
        current?.dismiss(animated: false) { current?.closed() }
    }

    @MainActor
    private static func topController() -> UIViewController? {
        let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
        let scene = scenes.first { $0.activationState == .foregroundActive } ?? scenes.first
        var top = scene?.windows.first { $0.isKeyWindow }?.rootViewController
        while let next = top?.presentedViewController, !next.isBeingDismissed { top = next }
        return top
    }
}
