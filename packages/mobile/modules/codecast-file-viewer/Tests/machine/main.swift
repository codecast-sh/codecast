// Explorer for FileViewerMachine: walks every order of the events an open can meet,
// against a small model of the world (the viewer, its cover, the app's state, UIKit's answers).
// Properties checked in every state reached:
//   I1 nothing is presented while the count moved (lock on) or the app is inactive (lock on)
//   I2 exactly one answer, and nothing is delivered after it
//   I3 at the answer the viewer is gone and so is its cover
//   I4 a viewer that is up while the count moved is being closed
//   I5 whatever UIKit does (even always busy, always refusing) the open is answered in the end
//   I6 an open that is still waiting to show anything is not left waiting once the count moved
// A present that was asked for (presentOut) can take a second to show anything (iOS 26 loads Quick Look first), so
// every event of the app can come while it is out. A dismiss asked for in that time waits for the viewer to arrive.
//   I7 after the JS side restarted (abandoned): nothing downloading or waiting is left, and with the lock
//      on nothing is presented or left up. After the session ended (signedOut): the same, lock or not,
//      and nothing is ever presented again
// Plus scripted cases for what the properties do not state (a refused present is retried).
// Run by swift.test.ts. Exits nonzero and prints FAIL lines on a violation.
import Foundation


enum V: Hashable { case none, presenting, up }

struct World: Hashable {
    var m: FileViewerMachine
    var counter: Int
    var active: Bool
    var viewer: V = .none
    var cover = false
    var downloadRunning = false
    var presentOut = false
    var waitOut = false
    var dismissReq = false
    var finishes = 0
    var abandoned = false
    var signedOut = false
    var answer = ""
    var bad: String? = nil
    var env: ViewerEnv { ViewerEnv(counter: counter, active: active) }
}
extension FileViewerMachine: Hashable {
    static func == (a: Self, b: Self) -> Bool { a.privacy == b.privacy && a.epoch == b.epoch && a.phase == b.phase }
    func hash(into h: inout Hasher) { h.combine(privacy); h.combine(epoch); h.combine(phase) }
}

func apply(_ fx: [ViewerEffect], _ w: inout World, _ q: inout [ViewerEvent]) {
    for e in fx {
        switch e {
        case .startDownload: w.downloadRunning = true
        case .cancelDownload: break
        case .present:
            if w.m.privacy && (w.counter != w.m.epoch || !w.active) { w.bad = "I1 present while moved or inactive with the lock on" }
            if w.viewer != .none { w.bad = "present with a viewer already up" }
            if w.signedOut || (w.abandoned && w.m.privacy) { w.bad = "I7 present after the session ended or the JS restarted (lock on)" }
            w.presentOut = true
        case .waitTransition: w.waitOut = true
        case .dismiss:
            if w.viewer == .none && !w.presentOut { w.cover = false; q.append(.dismissed) } else { w.dismissReq = true }
        case .finishClosed, .finishFailed:
            w.finishes += 1
            if case .finishFailed(let r) = e { w.answer = r } else { w.answer = "closed" }
            if w.finishes > 1 { w.bad = "I2 two answers" }
            if w.viewer != .none { w.bad = "I3 answered with the viewer still there" }
            if w.presentOut { w.bad = "I3 answered with a viewer still on its way" }
            if w.cover { w.bad = "I3 answered with the cover still on" }
        }
    }
}

func send(_ ev: ViewerEvent, _ w: inout World) {
    var q = [ev]
    while !q.isEmpty {
        let e = q.removeFirst()
        if w.m.phase == .done && w.finishes > 0 { continue } // the driver is gone: nothing is delivered
        let fx = w.m.handle(e, w.env)
        apply(fx, &w, &q)
    }
}

func reconcile(_ w: inout World) {
    // The driver asks the presenter at each activation: a viewer that is gone without a report is reported.
    if w.viewer == .none && !w.presentOut {
        switch w.m.phase { case .presenting, .shown, .closing: send(.dismissed, &w); default: break }
    }
}

struct Act { let name: String; let enabled: (World) -> Bool; let run: (inout World) -> Void }

let acts: [Act] = [
    Act(name: "presentBusy", enabled: { $0.presentOut && !$0.dismissReq }, run: { $0.presentOut = false; send(.presentBusy, &$0) }),
    Act(name: "presentRefused", enabled: { $0.presentOut }, run: { let unwanted = $0.dismissReq; $0.presentOut = false; $0.dismissReq = false; send(unwanted ? .dismissed : .presentRefused, &$0) }),
    Act(name: "presentStarted", enabled: { $0.presentOut }, run: { $0.presentOut = false; $0.viewer = .presenting; $0.cover = $0.m.privacy }),
    Act(name: "presentDone(on)", enabled: { !$0.presentOut && $0.viewer == .presenting }, run: { $0.viewer = .up; send(.presentCompleted(onScreen: true), &$0) }),
    Act(name: "presentDone(off)", enabled: { !$0.presentOut && $0.viewer == .presenting }, run: { $0.viewer = .none; $0.cover = false; send(.presentCompleted(onScreen: false), &$0) }),
    Act(name: "transitionEnds", enabled: { !$0.presentOut && $0.waitOut }, run: { $0.waitOut = false; send(.transitionEnded, &$0) }),
    Act(name: "dismissDone", enabled: { !$0.presentOut && $0.dismissReq && $0.viewer == .up }, run: { $0.viewer = .none; $0.cover = false; $0.dismissReq = false; send(.dismissed, &$0) }),
    Act(name: "dismissDropped", enabled: { !$0.presentOut && $0.dismissReq }, run: { $0.dismissReq = false }),
    Act(name: "userDone", enabled: { !$0.presentOut && $0.viewer == .up }, run: { $0.viewer = .none; $0.cover = false; send(.dismissed, &$0) }),
    Act(name: "vanishes", enabled: { !$0.presentOut && $0.viewer != .none }, run: { $0.viewer = .none; $0.cover = false }),
    Act(name: "background", enabled: { _ in true }, run: { $0.counter += 1; $0.active = false; send(.background, &$0) }),
    Act(name: "active", enabled: { !$0.active }, run: { $0.active = true; reconcile(&$0); send(.active, &$0) }),
    Act(name: "inactive", enabled: { $0.active }, run: { $0.active = false; send(.inactive, &$0) }),
    Act(name: "bytesDone", enabled: { !$0.presentOut && $0.downloadRunning }, run: { $0.downloadRunning = false; send(.downloadArrived(problem: nil), &$0) }),
    Act(name: "bytesDamaged", enabled: { !$0.presentOut && $0.downloadRunning }, run: { $0.downloadRunning = false; send(.downloadArrived(problem: "damaged"), &$0) }),
    Act(name: "bytesFail", enabled: { !$0.presentOut && $0.downloadRunning }, run: { $0.downloadRunning = false; send(.downloadFailed("offline"), &$0) }),
    Act(name: "cancel", enabled: { _ in true }, run: { send(.cancel, &$0) }),
    Act(name: "abandoned", enabled: { _ in true }, run: { $0.abandoned = true; send(.abandoned, &$0) }),
    Act(name: "signedOut", enabled: { _ in true }, run: { $0.signedOut = true; send(.signedOut, &$0) }),
]

// The settle tail: what a fair world does when nothing else happens.
func settle(_ w0: World, hostile: String? = nil) -> (World, [String]) {
    var w = w0
    var path: [String] = []
    func byName(_ n: String) -> Act { acts.first { $0.name == n }! }
    for _ in 0..<60 {
        if w.bad != nil || (w.m.phase == .done) { break }
        var pick: String? = nil
        if w.presentOut { pick = w.dismissReq && hostile != nil ? "presentRefused" : hostile ?? "presentStarted" }
        else if w.viewer == .presenting { pick = "presentDone(on)" }
        else if w.waitOut { pick = "transitionEnds" }
        else if w.dismissReq && w.viewer == .up { pick = "dismissDone" }
        else if w.downloadRunning { pick = "bytesDone" }
        else if !w.active { pick = "active" }
        else if w.viewer == .up && w.m.phase == .shown { pick = "userDone" }
        else if w.m.phase == .closing { pick = "inactive" } // an event that makes the machine ask again
        else if w.viewer == .none { pick = "inactive" }
        guard let p = pick else { break }
        path.append(p)
        byName(p).run(&w)
    }
    return (w, path)
}

func check(_ w: World) -> String? {
    if let b = w.bad { return b }
    let moved = w.m.privacy && w.counter != w.m.epoch
    if moved && w.viewer != .none && w.m.phase != .closing && w.m.phase != .done { return "I4 viewer up while moved and not closing (\(w.m.phase))" }
    if moved && (w.m.phase == .downloading || w.m.phase == .waitingActive || { if case .waitingTransition = w.m.phase { return true }; return false }()) { return "I6 still waiting for something to show while moved (\(w.m.phase))" }
    if w.abandoned || w.signedOut {
        let waiting = w.m.phase == .downloading || w.m.phase == .waitingActive
        if waiting { return "I7 still downloading or waiting after the JS restarted or the session ended (\(w.m.phase))" }
        if w.signedOut || w.m.privacy {
            switch w.m.phase {
            case .presenting, .shown: return "I7 viewer presented or up after the session ended or the JS restarted (lock on) (\(w.m.phase))"
            case .waitingTransition: return "I7 waiting to present after the session ended or the JS restarted (lock on)"
            default: break
            }
        }
    }
    if w.m.phase == .done && w.finishes != 1 { return "I2 done without exactly one answer (\(w.finishes))" }
    if w.finishes > 0 && w.m.phase != .done { return "I2 answered but not done" }
    for answer in ["presentBusy", "presentRefused"] {
        let (h, hp) = settle(w, hostile: answer)
        if h.m.phase != .done || h.finishes != 1 { return "I5 hostile world (\(answer)): never answered, stuck in \(h.m.phase) after \(hp.prefix(12).joined(separator: ","))" }
        if h.viewer != .none || h.cover { return "I3 hostile world (\(answer)): viewer or cover left" }
    }
    let (s, path) = settle(w)
    if let b = s.bad { return b + " (in settle: \(path.joined(separator: ",")))" }
    if s.m.phase != .done || s.finishes != 1 { return "I5 never answered, stuck in \(s.m.phase) after \(path.joined(separator: ","))" }
    if s.viewer != .none || s.cover { return "I3 viewer or cover left after the answer" }
    return nil
}

// Scripted scenarios the invariants do not state: a refused or busy present is retried, a few times, then it is an error.
func scenario() -> String? {
    let env = ViewerEnv(counter: 0, active: true)
    var m = FileViewerMachine(privacy: false, epoch: 0)
    _ = m.begin(env)
    guard m.handle(.downloadArrived(problem: nil), env) == [.present] else { return "arrival does not present" }
    guard m.handle(.presentRefused, env) == [.waitTransition] else { return "a refused present is not waited on" }
    guard m.handle(.transitionEnded, env) == [.present] else { return "no retry after the wait" }
    guard m.handle(.presentCompleted(onScreen: true), env) == [] , m.phase == .shown else { return "completion does not show" }
    var n = FileViewerMachine(privacy: false, epoch: 0)
    _ = n.begin(env); _ = n.handle(.downloadArrived(problem: nil), env)
    for round in 0..<FileViewerMachine.maxWaits {
        guard n.handle(round % 2 == 0 ? .presentRefused : .presentBusy, env) == [.waitTransition] else { return "wait \(round) missing" }
        guard n.handle(.transitionEnded, env) == [.present] else { return "retry \(round) missing" }
    }
    guard n.handle(.presentRefused, env) == [FileViewerMachine.error] else { return "no error after the last wait" }
    return leaving()
}

// The JS side restarted (abandoned) and the session ended (signedOut), phase by phase.
func leaving() -> String? {
    let env = ViewerEnv(counter: 0, active: true)
    let idle = ViewerEnv(counter: 0, active: false)
    // downloading: both stop the download and end as cancelled
    for ev in [ViewerEvent.abandoned, .signedOut] {
        for privacy in [true, false] {
            var m = FileViewerMachine(privacy: privacy, epoch: 0)
            _ = m.begin(env)
            guard m.handle(ev, env) == [.cancelDownload, FileViewerMachine.cancelled] else { return "\(ev): a download is not stopped (privacy \(privacy))" }
            guard m.handle(.downloadArrived(problem: nil), env) == [] else { return "\(ev): a late arrival is not ignored" }
        }
    }
    // waiting for the app to be active (lock on): ends
    for ev in [ViewerEvent.abandoned, .signedOut] {
        var m = FileViewerMachine(privacy: true, epoch: 0)
        _ = m.begin(env); _ = m.handle(.downloadArrived(problem: nil), idle)
        guard m.phase == .waitingActive else { return "setup: not waiting for active" }
        guard m.handle(ev, idle) == [FileViewerMachine.cancelled] else { return "\(ev): an open waiting for the app is not ended" }
        guard m.handle(.active, env) == [] else { return "\(ev): it presents after the end" }
    }
    // waiting for a transition: ends
    for ev in [ViewerEvent.abandoned, .signedOut] {
        var m = FileViewerMachine(privacy: false, epoch: 0)
        _ = m.begin(env); _ = m.handle(.downloadArrived(problem: nil), env); _ = m.handle(.presentBusy, env)
        guard m.handle(ev, env) == [FileViewerMachine.cancelled] else { return "\(ev): an open waiting for a transition is not ended" }
        guard m.handle(.transitionEnded, env) == [] else { return "\(ev): it presents after the end" }
    }
    // a viewer that is up: the lock decides for abandoned, nothing decides for signedOut
    for privacy in [true, false] {
        for ev in [ViewerEvent.abandoned, .signedOut] {
            var m = FileViewerMachine(privacy: privacy, epoch: 0)
            _ = m.begin(env); _ = m.handle(.downloadArrived(problem: nil), env); _ = m.handle(.presentCompleted(onScreen: true), env)
            guard m.phase == .shown else { return "setup: not shown" }
            let fx = m.handle(ev, env)
            let comesDown = privacy || ev == .signedOut
            guard fx == (comesDown ? [.dismiss] : []) else { return "\(ev): viewer up with lock \(privacy) gives \(fx)" }
            guard m.phase == (comesDown ? .closing : .shown) else { return "\(ev): wrong phase \(m.phase)" }
            if comesDown { guard m.handle(.dismissed, env) == [.finishClosed] else { return "\(ev): no answer once the viewer is gone" } }
        }
    }
    // being presented: the same
    for privacy in [true, false] {
        var m = FileViewerMachine(privacy: privacy, epoch: 0)
        _ = m.begin(env); _ = m.handle(.downloadArrived(problem: nil), env)
        guard m.phase == .presenting(waits: 0) else { return "setup: not presenting" }
        let signed = m.handle(.signedOut, env)
        guard signed == [.dismiss], m.phase == .closing else { return "signedOut while presenting does not close (privacy \(privacy))" }
    }
    // cancel: takes down a viewer that is on its way up, and leaves one that is shown to the person
    for privacy in [true, false] {
        var m = FileViewerMachine(privacy: privacy, epoch: 0)
        _ = m.begin(env); _ = m.handle(.downloadArrived(problem: nil), env)
        guard m.handle(.cancel, env) == [.dismiss], m.phase == .closing else { return "cancel while presenting does not close (privacy \(privacy))" }
        guard m.handle(.presentCompleted(onScreen: true), env) == [.dismiss] else { return "a cancelled viewer that came up is not taken down" }
        guard m.handle(.dismissed, env) == [.finishClosed] else { return "cancel while presenting: no answer once the viewer is gone" }
        var s = FileViewerMachine(privacy: privacy, epoch: 0)
        _ = s.begin(env); _ = s.handle(.downloadArrived(problem: nil), env); _ = s.handle(.presentCompleted(onScreen: true), env)
        guard s.handle(.cancel, env) == [], s.phase == .shown else { return "cancel closes a viewer that is shown (privacy \(privacy))" }
    }
    // an open that is closing is asked again, and one that is done stays done
    var c = FileViewerMachine(privacy: true, epoch: 0)
    _ = c.begin(env); _ = c.handle(.downloadArrived(problem: nil), env); _ = c.handle(.presentCompleted(onScreen: true), env)
    _ = c.handle(.signedOut, env)
    guard c.handle(.abandoned, env) == [.dismiss] else { return "a closing viewer is not asked again" }
    _ = c.handle(.dismissed, env)
    guard c.handle(.signedOut, env) == [] , c.handle(.abandoned, env) == [] else { return "events after the answer do something" }
    return nil
}
if let bad = scenario() { print("FAIL scenario: \(bad)"); exit(1) }
let maxDepth = Int(CommandLine.arguments.dropFirst().first ?? "8") ?? 8
var seen = Set<World>()
var frontier: [(World, [String])] = []
for privacy in [true, false] { for counter in [0, 1] { for active in [true, false] {
    var w = World(m: FileViewerMachine(privacy: privacy, epoch: 0), counter: counter, active: active)
    var q: [ViewerEvent] = []
    let fx = w.m.begin(w.env)
    apply(fx, &w, &q)
    for e in q { send(e, &w) }
    frontier.append((w, ["start(privacy=\(privacy),moved=\(counter != 0),active=\(active))"]))
}}}
var violations: [(String, [String])] = []
var counts: [Int] = []
var total = 0
for depth in 0...maxDepth {
    var next: [(World, [String])] = []
    var n = 0
    for (w, trace) in frontier {
        if seen.contains(w) { continue }
        seen.insert(w); n += 1
        if let v = check(w) { violations.append((v, trace)); if violations.count > 5 { break }; continue }
        if depth == maxDepth { continue }
        for a in acts where a.enabled(w) {
            var nw = w
            a.run(&nw)
            next.append((nw, trace + [a.name]))
        }
    }
    counts.append(n); total += n
    if violations.count > 5 { break }
    frontier = next
}
if violations.isEmpty { print("ok machine: \(seen.count) distinct states to depth \(maxDepth)") }
else {
    for (v, t) in violations.prefix(3) { print("FAIL \(v)\n  trace: \(t.joined(separator: " > "))") }
    exit(1)
}
