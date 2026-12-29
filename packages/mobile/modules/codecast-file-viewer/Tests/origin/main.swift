// FileViewerOrigin: which addresses count as the same origin, and when the access headers may stay on a request.
// Run by swift.test.ts.
import Foundation

var failures = 0
var checks = 0
func eq(_ label: String, _ got: String?, _ want: String?) {
    checks += 1
    if got != want { failures += 1; print("FAIL \(label): got \(got ?? "nil"), want \(want ?? "nil")") }
}
func yes(_ label: String, _ got: Bool, _ want: Bool) {
    checks += 1
    if got != want { failures += 1; print("FAIL \(label): got \(got), want \(want)") }
}
func u(_ s: String) -> URL? { URL(string: s) }

eq("https", FileViewerOrigin.of(u("https://files.example.test/a/b?c=1")), "https://files.example.test")
eq("host is lowercased", FileViewerOrigin.of(u("https://Files.Example.TEST/a")), "https://files.example.test")
eq("default port is dropped", FileViewerOrigin.of(u("https://files.example.test:443/a")), "https://files.example.test")
eq("other port is kept", FileViewerOrigin.of(u("https://files.example.test:8443/a")), "https://files.example.test:8443")
eq("http default port", FileViewerOrigin.of(u("http://files.example.test:80/a")), "http://files.example.test")
eq("ipv6", FileViewerOrigin.of(u("https://[::1]:8443/a")), "https://[::1]:8443")
eq("not a web scheme", FileViewerOrigin.of(u("ftp://files.example.test/a")), nil)
eq("no host", FileViewerOrigin.of(u("https:///a")), nil)
eq("nil", FileViewerOrigin.of(nil), nil)

let first = u("https://files.example.test/s/abc")
yes("same origin stays", FileViewerOrigin.keepsHeaders(first: first, current: first, next: u("https://files.example.test/other")), true)
yes("the next hop leaves", FileViewerOrigin.keepsHeaders(first: first, current: first, next: u("https://elsewhere.example.test/x")), false)
yes("the next hop changes port", FileViewerOrigin.keepsHeaders(first: first, current: first, next: u("https://files.example.test:8443/x")), false)
yes("the next hop drops to http", FileViewerOrigin.keepsHeaders(first: first, current: first, next: u("http://files.example.test/x")), false)
yes("a hop that came back from elsewhere", FileViewerOrigin.keepsHeaders(first: first, current: u("https://elsewhere.example.test/x"), next: u("https://files.example.test/y")), false)
yes("a lookalike host", FileViewerOrigin.keepsHeaders(first: first, current: first, next: u("https://files.example.test.evil.test/x")), false)
yes("no first url", FileViewerOrigin.keepsHeaders(first: nil, current: first, next: first), false)

if failures > 0 { print("FAIL origin: \(failures) of \(checks)"); exit(1) }
print("ok origin: \(checks) cases")
