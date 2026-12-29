// A tiny runner: each test calls `check`, and the exit code says whether any failed.

import Foundation

var failures: [String] = []
var checks = 0

func check(_ condition: Bool, _ name: String, file: StaticString = #file, line: UInt = #line) {
    checks += 1
    if !condition {
        failures.append("\(name) (\(file):\(line))")
    }
}

runStoreTests()
runPickedTests()
runChallengeTests()
runViewerDownloadTests()
runHooksTests()

if failures.isEmpty {
    print("ok: \(checks) checks")
} else {
    for failure in failures { print("FAIL: \(failure)") }
    print("\(failures.count) of \(checks) checks failed")
    exit(1)
}
