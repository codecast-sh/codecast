// FileViewerTrips: the count of background entries as it was at a touch time. Run by swift.test.ts.
import Foundation

var failures = 0
var checks = 0
func eq(_ label: String, _ got: Int, _ want: Int) {
    checks += 1
    if got != want { failures += 1; print("FAIL \(label): got \(got), want \(want)") }
}

var t = FileViewerTrips()
eq("none yet", t.count(at: 50), 0)
t.enter(at: 100)
t.enter(at: 200)
eq("now", t.count, 2)
eq("before the first entry", t.count(at: 99.9), 0)
eq("at the first entry", t.count(at: 100), 1)
eq("between", t.count(at: 150), 1)
eq("after the second", t.count(at: 250), 2)
// a press that has no usable time is read as of now
eq("no time", t.count(at: nil), 2)
eq("zero", t.count(at: 0), 2)
eq("negative", t.count(at: -5), 2)
eq("later than now", t.count(at: 400), 2)
eq("exactly now", t.count(at: 300), 2)

// only the last few entries are kept: an older time reads as the count before the oldest kept
var many = FileViewerTrips()
for i in 1...20 { many.enter(at: Double(i * 10)) }
eq("total", many.count, 20)
eq("inside the kept entries", many.count(at: 195), 19)
eq("just after the oldest kept", many.count(at: 125), 12)
eq("older than all kept", many.count(at: 20), 12)

if failures > 0 { print("FAIL trips: \(failures) of \(checks)"); exit(1) }
print("ok trips: \(checks) cases")
