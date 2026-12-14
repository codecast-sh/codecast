import { describe, expect, test } from "bun:test";
import { memberHuddleGesture } from "../useMemberHuddle";

const HUDDLE = "channel:hx7huddle";
const DM = "dm:alex:armen";

const base = {
  elsewhere: false,
  callHere: null as string | null,
  callKnown: false,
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
    const g = memberHuddleGesture({ ...base, elsewhere: true, callHere: DM, callKnown: true, inRoomKey: HUDDLE });
    expect(g.label).toBe("Join huddle");
    // And the voice host must move, not raise the DM call this press leaves.
    expect(g.act).toEqual({ kind: "join", roomKey: HUDDLE, switchRoom: true });
  });

  test("already in their room in this window: the card says so instead of offering Join", () => {
    const g = memberHuddleGesture({ ...base, callHere: HUDDLE, callKnown: true, myCall: HUDDLE, inRoomKey: HUDDLE });
    expect(g.label).toBe("In huddle");
    expect(g.waiting).toBe(true);
    expect(g.act).toEqual({ kind: "none" });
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
});
