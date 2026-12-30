import { describe, expect, test } from "bun:test";
import { memberHuddleGesture } from "../useMemberHuddle";

const HUDDLE = "channel:hx7huddle";
const DM = "dm:alex:armen";

const base = {
  elsewhere: false,
  callHere: null as string | null,
  callKnown: false,
  ownCall: false,
  ownRoom: null as string | null,
  ownRoomLive: false,
  myCall: null as string | null,
  addTo: null as string | null,
  inRoomKey: undefined as string | undefined,
  lockedRoomKey: undefined as string | undefined,
  knocked: false,
  displayName: "Armen",
};

describe("memberHuddleGesture", () => {
  // ct-108462: Alex's voice host held his DM room with Armen while Armen sat
  // in the team huddle. The card said "Open huddle", which only raised Alex's
  // own DM call, so nothing on the card could take him into the huddle.
  test("a teammate in another room is joined, not my own call window raised", () => {
    const g = memberHuddleGesture({ ...base, elsewhere: true, ownCall: true, callHere: DM, callKnown: true, inRoomKey: HUDDLE });
    expect(g.label).toBe("Switch huddle");
    // The host holds a plain Join to the call I am on; this press leaves it.
    expect(g.act).toEqual({ kind: "join", roomKey: HUDDLE, switchRoom: true });
  });

  test("a voice host holding no call still joins their room", () => {
    // The shell still reports a call window holding a room the engine let go.
    const g = memberHuddleGesture({ ...base, elsewhere: true, callHere: null, callKnown: true, inRoomKey: HUDDLE });
    expect(g.act).toEqual({ kind: "join", roomKey: HUDDLE });
  });

  test("a teammate in the room my call window holds: open that window", () => {
    const g = memberHuddleGesture({ ...base, elsewhere: true, callHere: HUDDLE, callKnown: true, inRoomKey: HUDDLE });
    expect(g.label).toBe("Open huddle");
    expect(g.act).toEqual({ kind: "show-call" });
  });

  test("an older shell that cannot name the panel's room keeps Open huddle", () => {
    const g = memberHuddleGesture({ ...base, elsewhere: true, callHere: null, callKnown: false, inRoomKey: HUDDLE });
    expect(g.act).toEqual({ kind: "show-call" });
  });

  test("a teammate in no room while my call is elsewhere: open my call", () => {
    const g = memberHuddleGesture({ ...base, elsewhere: true, callHere: DM, callKnown: true });
    expect(g.act).toEqual({ kind: "show-call" });
  });

  test("no call anywhere: join their huddle, knock, or ring", () => {
    expect(memberHuddleGesture({ ...base, inRoomKey: HUDDLE }).act).toEqual({ kind: "join", roomKey: HUDDLE });
    expect(memberHuddleGesture({ ...base, lockedRoomKey: HUDDLE }).label).toBe("Knock");
    expect(memberHuddleGesture({ ...base, lockedRoomKey: HUDDLE, knocked: true }).waiting).toBe(true);
    expect(memberHuddleGesture({ ...base }).act).toEqual({ kind: "start-dm" });
  });

  test("in a call in this window, a teammate in no room is rung into it", () => {
    const g = memberHuddleGesture({ ...base, myCall: DM, addTo: DM, callHere: DM, callKnown: true });
    expect(g.act).toEqual({ kind: "ring-into", roomKey: DM });
  });

  test("in a call in this window, a teammate in another room is still joined", () => {
    const g = memberHuddleGesture({ ...base, myCall: DM, ownCall: true, callHere: DM, callKnown: true, inRoomKey: HUDDLE });
    expect(g.act).toEqual({ kind: "join", roomKey: HUDDLE, switchRoom: true });
  });

  test("already in their room in this window: In huddle, nothing to press", () => {
    const g = memberHuddleGesture({ ...base, myCall: HUDDLE, ownCall: true, callHere: HUDDLE, callKnown: true, inRoomKey: HUDDLE });
    expect(g).toMatchObject({ label: "In huddle", waiting: true, act: { kind: "none" } });
  });

  test("hearing their burst, or after a failed join, their room is still one to join", () => {
    const g = memberHuddleGesture({ ...base, ownCall: false, callHere: HUDDLE, callKnown: true, inRoomKey: HUDDLE });
    expect(g).toMatchObject({ label: "Join huddle", waiting: false, act: { kind: "join", roomKey: HUDDLE } });
  });

  // A Join on purpose restores the mic and camera, so no title may promise
  // an arrival on mute (lib/calls/joinPrefs: both start on).
  test("the control says a switch leaves my call, and never promises a muted arrival", () => {
    const leaving = memberHuddleGesture({ ...base, myCall: DM, ownCall: true, callHere: DM, callKnown: true, inRoomKey: HUDDLE });
    expect(leaving.label).toBe("Switch huddle");
    expect(leaving.title).toContain("Leave your call");
    const hearing = memberHuddleGesture({ ...base, callHere: DM, callKnown: true, inRoomKey: HUDDLE });
    expect(hearing.label).toBe("Join huddle");
    expect(hearing.act).toEqual({ kind: "join", roomKey: HUDDLE });
    const speaking = memberHuddleGesture({ ...base, sendingTo: DM, callHere: DM, callKnown: true, inRoomKey: HUDDLE });
    expect(speaking.label).toBe("Switch huddle");
    expect(speaking.act).toEqual({ kind: "join", roomKey: HUDDLE, switchRoom: true });
    const own = memberHuddleGesture({ ...base, ownRoom: DM, ownRoomLive: true });
    for (const g of [leaving, hearing, own]) {
      expect(g.title).toContain("mic and camera");
      expect(g.title).not.toContain("muted");
    }
  });
});
