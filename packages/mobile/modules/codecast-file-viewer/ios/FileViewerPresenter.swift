// Quick Look for one local file.
//
// The system viewer renders on the device, in its own process, and brings its
// own share button. Editing (markup) is off. The controller reports once when
// it is gone, whether the person pressed Done, swiped it down, or it was
// dismissed some other way.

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

    init(item: ViewerItem, onClose: @escaping () -> Void) {
        self.item = item
        self.onClose = onClose
        super.init(nibName: nil, bundle: nil)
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

    func closed() {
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
    static func present(_ url: URL, title: String, onClose: @escaping () -> Void) -> Bool {
        guard current == nil, let top = topController() else { return false }
        let controller = ViewerController(item: ViewerItem(url: url, title: title)) {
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
