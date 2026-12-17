import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { useInboxStore } from "../inboxStore";
import { applyLiveRoomsPush } from "../../lib/calls/liveRoomsPush";
import { isAgentMuted, withAgentMuted } from "../../lib/calls/agentMute";

// An agent's voice muted for the whole room (cl-240:101-108: nobody could
// turn Clover off). The press paints in the same tick on every surface that
// reads callRooms (the agent's tile, the stage's control bar, the phone),
// a getLiveRooms push computed before the write committed cannot flip it
// back, and once the server agrees its value stands.
const ROOM = "channel:c1";
const CLOVER = "jx71eja0bmwgbdfd0r3k87sspn8jv3gc";
const OTHER = "jx7other";

const push = (agents_muted: string) =>
  applyLiveRoomsPush([{ room_key: ROOM, team_id: "t1", locked: false, transcribe_off: false, transcribe_off_at: null, agents_muted, members: [], guests: [] }]);
const mutedNow = () => (useInboxStore.getState() as any).callRooms[ROOM]?.agents_muted ?? "";

describe("the agent mute list", () => {
  it("adds and removes one agent, sorted, leaving the rest", () => {
    expect(withAgentMuted("", CLOVER, true)).toBe(CLOVER);
    expect(withAgentMuted(CLOVER, OTHER, true)).toBe(`${CLOVER},${OTHER}`);
    expect(withAgentMuted(`${CLOVER},${OTHER}`, CLOVER, false)).toBe(OTHER);
    expect(withAgentMuted(OTHER, CLOVER, false)).toBe(OTHER);
    expect(isAgentMuted(`${CLOVER},${OTHER}`, OTHER)).toBe(true);
    expect(isAgentMuted(`${CLOVER}x`, CLOVER)).toBe(false);
    expect(isAgentMuted(undefined, CLOVER)).toBe(false);
  });
});

describe("setCallAgentMuted", () => {
  const owner = {};
  let calls: Array<{ action: string; args: any[] }>;

  beforeEach(() => {
    calls = [];
    useInboxStore.setState({ callRooms: {}, liveRooms: [], pending: {} } as any);
    useInboxStore.getState()._setDispatch(async (action: string, args: any[]) => {
      calls.push({ action, args });
      return null;
    }, { owner });
    push("");
  });

  afterEach(() => {
    useInboxStore.getState()._clearDispatch(owner);
  });

  it("files the server's list from the live-rooms push, and keeps it off the roster", () => {
    push(CLOVER);
    expect(mutedNow()).toBe(CLOVER);
    expect((useInboxStore.getState() as any).liveRooms[0].agents_muted).toBeUndefined();
  });

  it("mutes in the same tick and rides the same-named dispatch", async () => {
    const done = useInboxStore.getState().setCallAgentMuted(ROOM, CLOVER, true);
    expect(mutedNow()).toBe(CLOVER);
    await done;
    expect(calls).toEqual([{ action: "setCallAgentMuted", args: [ROOM, CLOVER, true] }]);
  });

  it("holds the press against a stale push, then takes the server's word once it agrees", () => {
    void useInboxStore.getState().setCallAgentMuted(ROOM, CLOVER, true);
    push("");
    expect(mutedNow()).toBe(CLOVER);
    push(CLOVER);
    push("");
    expect(mutedNow()).toBe("");
  });

  it("unmutes one agent and leaves another muted", () => {
    push(`${CLOVER},${OTHER}`);
    void useInboxStore.getState().setCallAgentMuted(ROOM, CLOVER, false);
    expect(mutedNow()).toBe(OTHER);
  });

  it("paints a room the feed has not listed yet", () => {
    void useInboxStore.getState().setCallAgentMuted("channel:new", CLOVER, true);
    expect((useInboxStore.getState() as any).callRooms["channel:new"].agents_muted).toBe(CLOVER);
  });
});
