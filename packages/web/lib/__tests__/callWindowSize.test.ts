import { describe, expect, it } from "bun:test";
import {
  callWindowLeaveGesture,
  callWindowReport,
  callWindowSizeOnFailedJoin,
  isDuplicateIdentityDisconnect,
  shouldRejoinAfterDisconnect,
  callTakenOverBy,
  type CallWindowPhase,
} from "../calls/callHandoff";
import type { CallWindowSize } from "../desktop";

// In its two circle sizes the call window has no title bar, no close box and no
// dock entry: it is a few circles and a transparent rectangle that lets the
// mouse through. Everything a person can do with it is drawn on the circles, so
// if the circles never arrive there is nothing on screen to act on. These rules
// are what keeps that from happening, and both failure directions are
// expensive: a window that never comes back is invisible over somebody's work,
// and a window that says the call ended takes a live call with it.

const fallback = (
  size: CallWindowSize,
  phase: CallWindowPhase,
  held: boolean,
  deadlinePassed = false,
) => callWindowSizeOnFailedJoin({ size, phase, held, deadlinePassed });

describe("callWindowSizeOnFailedJoin", () => {
  it("stays in the circles while the call is held", () => {
    expect(fallback("speaker", "connected", true)).toBe(null);
    expect(fallback("circles", "connected", true)).toBe(null);
  });

  it("stays while the join is still on its way", () => {
    expect(fallback("speaker", "connecting", false)).toBe(null);
  });

  it("does nothing on the idle moment before the join starts", () => {
    // Every window begins idle. Falling back here would mean the window gave up
    // before it ever tried.
    expect(fallback("circles", "idle", false)).toBe(null);
  });

  it("falls back to the stage on a failed join, from every circle size", () => {
    // The invisible-window case: a microphone this window was not allowed to
    // open. No faces arrive, so the circle sizes have nothing to click — the
    // stage has a surface, a close button and an account of what went wrong.
    // Tiny most of all: 40px of nothing is the hardest of them to find.
    expect(fallback("speaker", "error", false)).toBe("panel");
    expect(fallback("circles", "error", false)).toBe("panel");
    expect(fallback("tiny", "error", false)).toBe("panel");
  });

  it("falls back on a join that neither connects nor fails", () => {
    expect(fallback("circles", "connecting", false, true)).toBe("panel");
  });

  it("ignores the deadline once the call is actually held", () => {
    // A long call is not a failed join.
    expect(fallback("speaker", "connected", true, true)).toBe(null);
  });

  it("does not read an error AFTER holding the call as a failed join", () => {
    // A window that had the call and hit an error still owns it. Resizing it
    // out from under a live room would be the shape changing for no reason.
    expect(fallback("circles", "error", true)).toBe(null);
  });

  it("never fires in the stage, which is where it would fall back to", () => {
    for (const phase of ["error", "idle", "connecting"] as CallWindowPhase[]) {
      expect(fallback("panel", phase, false, true)).toBe(null);
    }
  });
});

describe("callWindowLeaveGesture", () => {
  it("hangs up when the window holds the call", () => {
    expect(callWindowLeaveGesture(true)).toEqual({ close: true, ended: true, hangUp: true });
  });

  it("never hangs up from a window that failed to join", () => {
    // `leaveCall` would delete the `call_members` seat — one row per (user,
    // room), shared with whichever window DOES hold the call. This window must
    // close and touch nothing.
    expect(callWindowLeaveGesture(false)).toEqual({ close: true, ended: false, hangUp: false });
  });

  it("always closes, whichever state the window is in", () => {
    for (const held of [true, false]) expect(callWindowLeaveGesture(held).close).toBe(true);
  });
});

describe("callWindowReport", () => {
  it("reports the room from the URL before the join has anything to say", () => {
    // The first report fires at phase idle, before the join. A null room there
    // would wipe the room the shell opened the window with, and a close in that
    // instant would hand back nothing.
    expect(
      callWindowReport({
        roomKey: null,
        windowRoom: "dm:a:b",
        muted: true,
        camera: false,
        scribe: false,
      }),
    ).toEqual({ room: "dm:a:b", mic: false, camera: false, scribe: false });
  });

  it("carries the state the person is actually in", () => {
    // Not defaults: handing a call over without them is what mutes somebody
    // mid-sentence or drops a live transcript at a window boundary.
    expect(
      callWindowReport({
        roomKey: "session:x",
        windowRoom: "dm:a:b",
        muted: false,
        camera: true,
        scribe: true,
      }),
    ).toEqual({ room: "session:x", mic: true, camera: true, scribe: true });
  });
});

describe("callTakenOverBy", () => {
  const hang = { elsewhere: false, outlivesWindow: false };

  it("recognizes DUPLICATE_IDENTITY however LiveKit spells it", () => {
    expect(isDuplicateIdentityDisconnect(2)).toBe(true);
    expect(isDuplicateIdentityDisconnect("DUPLICATE_IDENTITY")).toBe(true);
    expect(isDuplicateIdentityDisconnect("duplicate-identity")).toBe(true);
  });

  it("a duplicate identity this machine started is a window handoff", () => {
    // Popping out (the source outlives its window) or the panel taking over
    // (a panel exists elsewhere): hanging up here would delete the seat the
    // other window now sits in.
    expect(callTakenOverBy(2, { elsewhere: false, outlivesWindow: true })).toBe("window");
    expect(callTakenOverBy("DUPLICATE_IDENTITY", { elsewhere: true, outlivesWindow: false })).toBe("window");
  });

  // ct-108512: Alex was in the huddle on two computers. Each join evicted the
  // other under the one identity, and the evicted client went quiet as if a
  // window of its own had the call, while still drawing the seat as its call.
  it("a duplicate identity nobody here started is another device", () => {
    expect(callTakenOverBy(2, hang)).toBe("device");
    expect(callTakenOverBy("DUPLICATE_IDENTITY", hang)).toBe("device");
    expect(callTakenOverBy("duplicate-identity", hang)).toBe("device");
  });

  it("any disconnect once the call panel exists elsewhere is the panel's", () => {
    expect(callTakenOverBy(1, { elsewhere: true, outlivesWindow: false })).toBe("window");
    expect(callTakenOverBy(undefined, { elsewhere: true, outlivesWindow: false })).toBe("window");
  });

  it("PARTICIPANT_REMOVED from a window that was going to leave is a handoff", () => {
    // Some livekit-client versions report the eviction as a removal, not 2.
    expect(callTakenOverBy(4, { elsewhere: false, outlivesWindow: true })).toBe("window");
    expect(callTakenOverBy("PARTICIPANT_REMOVED", { elsewhere: false, outlivesWindow: true })).toBe("window");
  });

  it("a real kick, a network drop, a room that closed: nobody took it", () => {
    expect(callTakenOverBy(1, hang)).toBeNull();
    expect(callTakenOverBy(3, hang)).toBeNull();
    expect(callTakenOverBy(4, hang)).toBeNull();
    expect(callTakenOverBy(9, hang)).toBeNull();
    expect(callTakenOverBy(undefined, hang)).toBeNull();
  });
});

describe("shouldRejoinAfterDisconnect", () => {
  it("rejoins a drop nobody chose: the network, a server, a refused resume", () => {
    for (const reason of [undefined, 0, 3, 5, 6, 7, 8, 9, 10, "SIGNAL_CLOSE", "ROOM_CLOSED"]) {
      expect(shouldRejoinAfterDisconnect(reason)).toBe(true);
    }
  });

  it("rejoins livekit's own disconnect: a frozen page, not a hang-up", () => {
    // Our own disconnects never reach the handler (listeners come off first),
    // and an unloading window answers before asking.
    for (const reason of [1, "CLIENT_INITIATED"]) {
      expect(shouldRejoinAfterDisconnect(reason)).toBe(true);
    }
  });

  it("lets a removal end the call", () => {
    for (const reason of [4, "PARTICIPANT_REMOVED", "participant-removed"]) {
      expect(shouldRejoinAfterDisconnect(reason)).toBe(false);
    }
  });
});
