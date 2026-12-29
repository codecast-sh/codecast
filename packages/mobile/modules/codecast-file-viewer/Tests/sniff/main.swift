// FileViewerSniff: what is refused before Quick Look sees the file, and what is not.
// Files are made here, at run time. Run by swift.test.ts.
import Foundation

let tmp = FileManager.default.temporaryDirectory.appendingPathComponent("sniff-\(UUID().uuidString)")
try! FileManager.default.createDirectory(at: tmp, withIntermediateDirectories: true)
defer { try? FileManager.default.removeItem(at: tmp) }
var failures = 0
var checks = 0

func make(_ name: String, _ data: Data) -> URL {
    let url = tmp.appendingPathComponent(name)
    try! data.write(to: url)
    return url
}
func expect(_ label: String, _ name: String, _ data: Data, _ want: FileViewerFailure?) {
    checks += 1
    let got = FileViewerSniff.problem(file: make(name, data))
    if got != want { failures += 1; print("FAIL \(label): got \(got?.rawValue ?? "ok"), want \(want?.rawValue ?? "ok")") }
}
func bytes(_ s: String) -> Data { Data(s.utf8) }
let blanks = { (n: Int) in Data(repeating: 0x20, count: n) }
let bom = Data([0xef, 0xbb, 0xbf])
let compound = Data([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]) + Data(count: 600)
let zip = Data([0x50, 0x4b, 0x03, 0x04]) + Data(count: 100) + Data([0x50, 0x4b, 0x05, 0x06]) + Data(count: 18)
let cutZip = Data([0x50, 0x4b, 0x03, 0x04]) + Data(count: 100)
let html = bytes("<html><head><link rel=stylesheet href=https://x.test/a.css></head><body><img src=https://x.test/a.png></body></html>")
let xml = bytes("<?xml version=\"1.0\"?><Workbook/>")
let rtf = bytes("{\\rtf1\\ansi Hello}")
var utf16 = Data([0xff, 0xfe]); for c in "<html><img src=x></html>".utf16 { utf16.append(UInt8(c & 0xff)); utf16.append(UInt8(c >> 8)) }

// no bytes
expect("empty pdf", "a.pdf", Data(), .empty)
expect("empty rtf", "a.rtf", Data(), .empty)
// pdf
expect("pdf", "a.pdf", bytes("%PDF-1.4\n..."), nil)
expect("pdf header after a few bytes", "b.pdf", bytes("\n\n%PDF-1.7"), nil)
expect("pdf without header", "c.pdf", bytes("not a pdf"), .damaged)
// OOXML
expect("docx", "a.docx", zip, nil)
expect("xlsx", "a.xlsx", zip, nil)
expect("pptx", "a.pptx", zip, nil)
expect("cut docx", "b.docx", cutZip, .damaged)
expect("docx that is text", "c.docx", bytes("hello"), .damaged)
expect("password-protected docx is a compound file", "d.docx", compound, nil)
expect("password-protected xlsx", "d.xlsx", compound, nil)
// doc, xls, ppt: a compound file, a zip, or rich text, and nothing else
for ext in ["doc", "xls", "ppt"] {
    expect("\(ext): compound file", "a.\(ext)", compound, nil)
    expect("\(ext): zip", "b.\(ext)", zip, nil)
    expect("\(ext): rich text", "c.\(ext)", rtf, nil)
    expect("\(ext): rich text after blanks and a byte order mark", "d.\(ext)", blanks(3000) + bom + rtf, nil)
    expect("\(ext): html", "e.\(ext)", html, .unsupported)
    expect("\(ext): html after 3000 blanks", "f.\(ext)", blanks(3000) + html, .unsupported)
    expect("\(ext): html after 60000 blanks", "g.\(ext)", blanks(60000) + html, .unsupported)
    expect("\(ext): xml", "h.\(ext)", xml, .unsupported)
    expect("\(ext): utf-16 html", "i.\(ext)", utf16, .unsupported)
    expect("\(ext): plain text", "j.\(ext)", bytes("just some words"), .unsupported)
    expect("\(ext): text, then markup far down", "k.\(ext)", bytes(String(repeating: "word ", count: 2000)) + bytes("<img src=x>"), .unsupported)
    expect("\(ext): only blanks, longer than the head", "l.\(ext)", blanks(FileViewerSniff.headBytes + 5000), .unsupported)
    expect("\(ext): rich text after more blanks than the head", "m.\(ext)", blanks(FileViewerSniff.headBytes + 10) + rtf, .unsupported)
}
// rtf: rich text only
expect("rtf", "a.rtf", rtf, nil)
expect("rtf with a html group", "b.rtf", bytes("{\\rtf1\\ansi{\\*\\htmltag <html>}Hello}"), nil)
expect("rtf after blanks and a byte order mark", "c.rtf", bom + blanks(3000) + rtf, nil)
expect("rtf: html", "d.rtf", html, .unsupported)
expect("rtf: html after a byte order mark", "e.rtf", bom + html, .unsupported)
expect("rtf: a compound file", "f.rtf", compound, .unsupported)
expect("rtf: a zip", "g.rtf", zip, .unsupported)
expect("rtf: plain text", "h.rtf", bytes("just some words"), .unsupported)
// other names are not looked at
expect("csv", "a.csv", bytes("a,b\n1,2"), nil)
expect("txt with markup", "a.txt", html, nil)

if failures > 0 { print("FAIL sniff: \(failures) of \(checks)"); exit(1) }
print("ok sniff: \(checks) cases")
