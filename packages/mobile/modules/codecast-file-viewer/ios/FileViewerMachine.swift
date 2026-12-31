// The life of one open, as a state machine with no UIKit in it.
//
// An open is a download, then a wait for a moment the viewer may be shown, then the
// viewer, then its closing. Everything that can happen to it arrives as an event
// (the download ends, the app goes to the background or comes back, a transition
// ends, UIKit answers a present or a dismiss, the card cancels), and the machine says
// what to do about it. The driver (FileViewerOpen) runs the effects on the main
// thread, one event at a time.
//
// With the app lock on (privacy), an open belongs to the count of background trips
// the app had at the tap (epoch). A different count at any step means the app was
// put away since, and nothing of this open may be on screen: the open ends as
// cancelled, or the viewer that is up is taken down. Closing is a state of its own:
// it asks again at every event until the viewer is really gone.
//
// Two more things end an open from outside. The JS side restarting (an update applied, a
// server switched) does not move the background count, so it has its own event: abandoned.
// An open of the old JS that is still downloading or waiting ends, and with the lock on a
// viewer that is up comes down, because the app starts again locked. And the session
// ending (signedOut) takes down whatever is open, lock or no lock: nothing of one account's
// may stay over the next screen.

import Foundation

struct ViewerEnv: Equatable {
    /// How many times the app has entered the background.
    var counter: Int
    /// The app is in the foreground and active (not inactive, not in the background).
    var active: Bool
}

enum ViewerEvent: Equatable {
    case downloadFailed(String)
    /// The file is here. `problem` is what the checks on it found (nil when it can be shown).
    case downloadArrived(problem: String?)
    case background
    case active
    case inactive
    case transitionEnded
    /// The top screen is still coming or going: the viewer was not presented.
    case presentBusy
    /// UIKit declined, or there is no screen to present on: the viewer was not presented.
    case presentRefused
    /// The present is over. `onScreen` is false when the viewer did not make it into the hierarchy.
    case presentCompleted(onScreen: Bool)
    /// The viewer is gone, however it went.
    case dismissed
    case cancel
    /// The JS side started again while this open was under way (it answers to nobody now).
    case abandoned
    /// The session ended (sign-out, session ended by the server, server removed or switched).
    case signedOut
}

enum ViewerEffect: Equatable {
    case startDownload
    case cancelDownload
    case present
    case waitTransition
    /// Bring the viewer and what is over it down, and report `dismissed` when it is gone.
    /// Asking again while one is running is harmless.
    case dismiss
    case finishClosed
    case finishFailed(String)
}

enum ViewerPhase: Hashable {
    case downloading
    case waitingActive
    case waitingTransition(waits: Int)
    case presenting(waits: Int)
    case shown
    case closing
    case done
}

struct FileViewerMachine {
    /// How many times a present may be put off for a transition before it is given up.
    static let maxWaits = 4
    static let cancelled = ViewerEffect.finishFailed("cancelled")
    static let error = ViewerEffect.finishFailed("error")

    let privacy: Bool
    let epoch: Int
    private(set) var phase: ViewerPhase = .downloading

    init(privacy: Bool, epoch: Int) {
        self.privacy = privacy
        self.epoch = epoch
    }

    /// The app was put away since the tap and the lock is on.
    func moved(_ env: ViewerEnv) -> Bool { privacy && env.counter != epoch }

    /// The first step: nothing starts for an open that is already out of date.
    mutating func begin(_ env: ViewerEnv) -> [ViewerEffect] {
        if moved(env) { return end(Self.cancelled) }
        return [.startDownload]
    }

    mutating func handle(_ event: ViewerEvent, _ env: ViewerEnv) -> [ViewerEffect] {
        let gone = moved(env)
        if event == .abandoned || event == .signedOut {
            return leave(everything: event == .signedOut)
        }
        switch phase {
        case .done:
            return []

        case .downloading:
            switch event {
            case .downloadFailed(let reason):
                return end(.finishFailed(reason))
            case .downloadArrived(let problem):
                if gone { return end(Self.cancelled) }
                if let problem { return end(.finishFailed(problem)) }
                return start(env, waits: 0)
            case .cancel:
                return [.cancelDownload] + end(Self.cancelled)
            default:
                return gone ? [.cancelDownload] + end(Self.cancelled) : []
            }

        case .waitingActive:
            if gone || event == .cancel { return end(Self.cancelled) }
            return env.active ? start(env, waits: 0) : []

        case .waitingTransition(let waits):
            if gone || event == .cancel { return end(Self.cancelled) }
            return event == .transitionEnded ? start(env, waits: waits) : []

        case .presenting(let waits):
            switch event {
            case .presentBusy, .presentRefused:
                // The top screen is coming or going, or UIKit declined because a presentation of
                // someone else's is in progress without showing it yet: wait, then try again.
                if gone { return end(Self.cancelled) }
                if waits >= Self.maxWaits { return end(Self.error) }
                phase = .waitingTransition(waits: waits + 1)
                return [.waitTransition]
            case .presentCompleted(let onScreen):
                if !onScreen { return end(gone ? Self.cancelled : Self.error) }
                if gone { return close() }
                phase = .shown
                return []
            case .dismissed:
                return end(.finishClosed)
            case .cancel:
                // The card still says "Opening", and iOS can take a second or more to bring the viewer up.
                return close()
            default:
                return gone ? close() : []
            }

        case .shown:
            // Not `cancel`: from here on the person closes it, and a card that goes away leaves it open.
            if event == .dismissed { return end(.finishClosed) }
            return gone ? close() : []

        case .closing:
            if event == .dismissed { return end(.finishClosed) }
            // Whatever happens next, ask again: a dismiss that UIKit dropped never reports.
            return [.dismiss]
        }
    }

    /// The open is cut off from outside. What has not been shown ends. A viewer that is up (or on its
    /// way up) comes down when the lock is on or when `everything` is asked (the session ended).
    private mutating func leave(everything: Bool) -> [ViewerEffect] {
        switch phase {
        case .done:
            return []
        case .downloading:
            return [.cancelDownload] + end(Self.cancelled)
        case .waitingActive, .waitingTransition:
            return end(Self.cancelled)
        case .presenting, .shown:
            return privacy || everything ? close() : []
        case .closing:
            return [.dismiss]
        }
    }

    /// Present now, or wait for the app to be active when the lock is on.
    private mutating func start(_ env: ViewerEnv, waits: Int) -> [ViewerEffect] {
        if privacy && !env.active {
            phase = .waitingActive
            return []
        }
        phase = .presenting(waits: waits)
        return [.present]
    }

    private mutating func close() -> [ViewerEffect] {
        phase = .closing
        return [.dismiss]
    }

    private mutating func end(_ effect: ViewerEffect) -> [ViewerEffect] {
        phase = .done
        return [effect]
    }
}
