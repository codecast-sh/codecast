// Which links in a document may leave the viewer for the system.
//
// Quick Look hands a tapped link (in a pdf, a Word file, a page) to the system, which opens
// whatever app owns the scheme: codecast:// would run a deep link of this very app from a
// document, tel: and sms: would start a call or a message, itms-apps:// the store. Only web
// pages go: http and https. Everything else does nothing when it is tapped.

import Foundation

enum FileViewerLinks {
    static func allows(_ url: URL) -> Bool {
        guard let scheme = url.scheme?.lowercased(), scheme == "http" || scheme == "https" else { return false }
        return !(url.host ?? "").isEmpty
    }
}
