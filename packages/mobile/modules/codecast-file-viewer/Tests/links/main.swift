// FileViewerLinks: only web pages leave the viewer for the system. Run by swift.test.ts.
import Foundation

var failures = 0
var checks = 0
func link(_ text: String, _ want: Bool) {
    checks += 1
    let got = URL(string: text).map { FileViewerLinks.allows($0) } ?? false
    if got != want { failures += 1; print("FAIL \(text): got \(got), want \(want)") }
}

link("https://example.test/page", true)
link("http://example.test/page?x=1#top", true)
link("HTTPS://EXAMPLE.TEST/", true)
link("https://example.test:8443/a", true)
link("codecast://open/thread/abc", false)
link("codecast://", false)
link("tel:+995555000000", false)
link("telprompt://+995555000000", false)
link("sms:+995555000000", false)
link("mailto:someone@example.test", false)
link("facetime://someone@example.test", false)
link("itms-apps://apps.apple.com/app/id1", false)
link("file:///private/var/mobile/x.pdf", false)
link("javascript:alert(1)", false)
link("data:text/html,hi", false)
link("ftp://example.test/a", false)
link("https:///no-host", false)
link("//example.test/a", false)
link("example.test/a", false)
link("shortcuts://run-shortcut?name=x", false)

if failures > 0 { print("FAIL links: \(failures) of \(checks)"); exit(1) }
print("ok links: \(checks) cases")
