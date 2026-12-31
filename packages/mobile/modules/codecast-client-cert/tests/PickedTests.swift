// What the launch sweep deletes. The tmp and Caches folders are stand-ins under
// the test's own TMPDIR, so nothing of the real ones is looked at.

import Foundation

func runPickedTests() {
    let fm = FileManager.default
    let root = URL(fileURLWithPath: NSTemporaryDirectory(), isDirectory: true).appendingPathComponent("picked-\(UUID().uuidString)", isDirectory: true)
    let tmp = root.appendingPathComponent("tmp", isDirectory: true)
    let caches = root.appendingPathComponent("Caches", isDirectory: true)
    ClientCertPicked.tmpRoot = { tmp }
    ClientCertPicked.cachesRoot = { caches }
    defer { try? fm.removeItem(at: root) }

    func write(_ url: URL, _ text: String = "key") {
        try? fm.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
        fm.createFile(atPath: url.path, contents: Data(text.utf8))
    }
    func exists(_ url: URL) -> Bool { fm.fileExists(atPath: url.path) }

    let inbox = tmp.appendingPathComponent("sh.codecast.test-Inbox", isDirectory: true)
    let names = ["me.p12", "me.PFX", "me", "me.pem", "me.p12.txt", "me.p12 2", ".me.p12", ".hidden", "Me (1).p12"]
    for name in names { write(inbox.appendingPathComponent(name)) }
    // The picker can put a pick in a folder of its own, and a hidden folder too.
    write(inbox.appendingPathComponent("sub/deep"))
    write(inbox.appendingPathComponent(".cache/me.key"))

    // What is not the picker's: another folder of tmp, a file in tmp itself, the chat picker's copy in Caches.
    let other = tmp.appendingPathComponent("other-folder/me.p12")
    write(other)
    let loose = tmp.appendingPathComponent("loose.p12")
    write(loose)
    let attachment = caches.appendingPathComponent("DocumentPicker/UUID-1/photo.png")
    write(attachment)
    let pickedCopy = caches.appendingPathComponent("DocumentPicker/UUID-2/me.p12")
    write(pickedCopy)

    // A link to a file outside the inbox: the link goes, the file does not.
    let outside = root.appendingPathComponent("outside.txt")
    write(outside)
    try? fm.createSymbolicLink(at: inbox.appendingPathComponent("link"), withDestinationURL: outside)

    let removed = ClientCertPicked.clean()
    for name in names { check(!exists(inbox.appendingPathComponent(name)), "the sweep removes \(name)") }
    check(!exists(inbox.appendingPathComponent("sub/deep")) && !exists(inbox.appendingPathComponent(".cache/me.key")), "the sweep removes files in folders, hidden ones too")
    check((try? fm.contentsOfDirectory(atPath: inbox.path))?.isEmpty == true, "nothing at all is left in the inbox")
    check(!exists(inbox.appendingPathComponent("link")), "a link is removed")
    check(exists(outside), "what a link pointed at is not")
    check(removed == names.count + 3, "it counts the files removed (\(removed))")
    check(exists(other) && exists(loose), "a folder that is not an inbox is left alone")
    check(exists(attachment) && exists(pickedCopy), "the sweep never touches Caches/DocumentPicker, where a chat attachment is uploaded from")

    // The one-file discard still takes only the picker's own folders.
    ClientCertPicked.discard(pickedCopy)
    check(!exists(pickedCopy) && !exists(pickedCopy.deletingLastPathComponent()), "a picked copy and its emptied folder are discarded")
    ClientCertPicked.discard(attachment.deletingLastPathComponent().appendingPathComponent("../../../outside.txt"))
    check(exists(outside), "a path that leaves the picker's folders is not discarded")
    ClientCertPicked.discard(loose)
    check(exists(loose), "a file outside the picker's folders is not discarded")
}
