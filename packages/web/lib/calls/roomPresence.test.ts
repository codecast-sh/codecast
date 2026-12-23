import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { useInboxStore } from "../../store/inboxStore";
import { flushSyncPublishes } from "../../store/syncTransaction";
import { applyLiveRoomsPush } from "./liveRoomsPush";
import { CALL_FEED_LOST_GRACE_MS, roomPresence, watchCallFeed } from "./roomPresence";

// Whether a room is empty, or only unheard of (ct-116786).

const ROOM = "channel:c1";
const S = () => useInboxStore.getState();
const reset = () => {
  useInboxStore.setState({ callOccupancy: {}, liveRooms: [], callFeed: { answered: false, caughtUp: true } } as any);
};
beforeEach(reset);
afterAll(reset);

function client() {
  let state: any = { isWebSocketConnected: true, connectionRetries: 0 };
  const subs = new Set<(s: any) => void>();
  return {
    connectionState: () => state,
    subscribeToConnectionState: (cb: (s: any) => void) => (subs.add(cb), () => void subs.delete(cb)),
    set(next: any) {
      state = { ...state, ...next };
      for (const cb of subs) cb(state);
    },
  };
}
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("roomPresence", () => {
  test("a room nobody has told this window about is unknown, not empty", () => {
    expect(roomPresence(S(), ROOM)).toBe("unknown");
    applyLiveRoomsPush([]);
    flushSyncPublishes();
    expect(roomPresence(S(), ROOM)).toBe("empty");
  });

  test("the live rooms list alone is enough to call a room live", () => {
    applyLiveRoomsPush([{ room_key: ROOM, team_id: "t", can_join: true, redacted: false, members: [{ user_id: "cam" }] }]);
    flushSyncPublishes();
    expect(roomPresence(S(), ROOM)).toBe("live");
  });

  test("a lost connection makes an empty room unknown, and a live one stays live", async () => {
    applyLiveRoomsPush([]);
    flushSyncPublishes();
    const c = client();
    const stop = watchCallFeed(c as any);
    try {
      // A blip shorter than the grace changes nothing.
      c.set({ isWebSocketConnected: false, connectionRetries: 1 });
      c.set({ isWebSocketConnected: true, connectionRetries: 0 });
      await wait(CALL_FEED_LOST_GRACE_MS + 200);
      expect(roomPresence(S(), ROOM)).toBe("empty");

      c.set({ isWebSocketConnected: false, connectionRetries: 1 });
      await wait(CALL_FEED_LOST_GRACE_MS + 200);
      expect(roomPresence(S(), ROOM)).toBe("unknown");
      // An open socket that has not re-answered is still not an answer.
      c.set({ isWebSocketConnected: true });
      expect(roomPresence(S(), ROOM)).toBe("unknown");
      c.set({ connectionRetries: 0 });
      expect(roomPresence(S(), ROOM)).toBe("empty");
    } finally {
      stop();
    }
    useInboxStore.setState({ callOccupancy: { [ROOM]: [{ user_id: "cam" }] }, callFeed: { answered: true, caughtUp: false } } as any);
    expect(roomPresence(S(), ROOM)).toBe("live");
  }, 15_000);
});
