import { replaceGlobals } from "../../test-helpers/globals";
// A join on a bad connection (ct-116786): asked again until it lands, said in
// words while it waits, and repeated whole when the person presses Try again.
import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { getFunctionName } from "convex/server";
import { RoomEvent } from "livekit-client";
import { useInboxStore } from "../../store/inboxStore";
import { CALL_OVER } from "../calls/joinRetry";
import { JOIN_STALLED_MS } from "../calls/joinStall";
import { FakeRoom } from "./fixtures/fakeRoom";

const realLivekit = { ...await import("livekit-client") };
afterAll(() => { mock.module("livekit-client", () => realLivekit); });
mock.module("livekit-client", () => ({ ...realLivekit, Room: FakeRoom }));

const callManager = await import("../calls/callManager");
const { ENGINE_CARD_ACTIONS } = await import("../faces/cardActions");
const { pendingHuddleStart, registerHuddleStartHost } = await import("../calls/huddleStart");

afterAll(replaceGlobals({ document: {
  createElement: () => ({ style: {}, dataset: {} as any, appendChild() {}, remove() {} }),
  body: { appendChild() {} },
} }));

let mutations: Array<{ name: string; args: any }> = [];
const convex = {
  mutation: async (fn: any, args: any) => {
    const name = getFunctionName(fn);
    mutations.push({ name, args });
    if (name.endsWith("heartbeat")) return { ok: true };
    if (name.endsWith("invite")) return { results: [] };
    return { room_key: args?.room_key };
  },
  action: async () => ({ url: "wss://sfu.example", token: "tok" }),
  query: async () => ({}),
};
const named = (suffix: string) => mutations.filter((c) => c.name.endsWith(suffix));
const ROOM = "dm:me:them";
const S = () => useInboxStore.getState();
const settle = async () => {
  for (let i = 0; i < 12; i++) await Promise.resolve();
};

beforeEach(() => {
  mutations = [];
  S().setCallState({ phase: "idle", roomKey: null, muted: true, error: null, speaking: [] });
  callManager.bindConvex(convex as any);
});
afterEach(() => callManager.leaveCall());

// ── a join on a bad connection (ct-116786) ──────────────────────────────────

describe("a join whose connection drops is asked again", () => {
  const lostInFlight = () => new Error("[CONVEX A(calls:mintAccessToken)] Connection lost while action was in flight");
  const until = async (ok: () => boolean, ms = 4_000) => {
    for (const end = Date.now() + ms; !ok() && Date.now() < end; ) await new Promise((r) => setTimeout(r, 20));
    expect(ok()).toBe(true);
  };

  test("a token request lost with the socket is sent again, and the join lands", async () => {
    let asks = 0;
    callManager.bindConvex({
      ...convex,
      action: async () => {
        if (++asks < 3) throw lostInFlight();
        return { url: "wss://sfu.example", token: "tok" };
      },
    } as any);
    await callManager.joinCall(ROOM, { intent: "deliberate" });
    expect(S().call).toMatchObject({ phase: "connected", roomKey: ROOM });
    expect(asks).toBe(3);
    // One seat, asked for once.
    expect(named("joinRoom")).toHaveLength(1);
    expect(named("leaveRoom")).toHaveLength(0);
  });

  test("a handshake that fails is tried again, though LiveKit reports it as a disconnect", async () => {
    const real = FakeRoom.prototype.connect;
    let tries = 0;
    FakeRoom.prototype.connect = async function (this: FakeRoom) {
      if (++tries === 1) {
        this.emit(RoomEvent.Disconnected, undefined);
        throw realLivekit.ConnectionError.serverUnreachable("could not establish signal connection");
      }
      return real.call(this);
    };
    try {
      await callManager.joinCall(ROOM, { intent: "deliberate" });
      expect(tries).toBe(2);
      expect(S().call).toMatchObject({ phase: "connected", roomKey: ROOM });
      expect(S().call.reconnecting).toBeFalsy();
    } finally {
      FakeRoom.prototype.connect = real;
    }
  });

  test("a refusal is an answer: asked once, and the seat is freed", async () => {
    let asks = 0;
    callManager.bindConvex({ ...convex, action: async () => { asks++; throw new Error("Not authorized for this room"); } } as any);
    await callManager.joinCall(ROOM, { intent: "deliberate" });
    expect(asks).toBe(1);
    expect(S().call.phase).toBe("error");
    expect(named("leaveRoom")).toHaveLength(1);
  });

  test("leaving stops the retries", async () => {
    let asks = 0;
    callManager.bindConvex({ ...convex, action: async () => { asks++; throw lostInFlight(); } } as any);
    const joining = callManager.joinCall(ROOM, { intent: "deliberate" });
    await settle();
    await callManager.leaveCall();
    await joining;
    const after = asks;
    await new Promise((r) => setTimeout(r, 700));
    expect(asks).toBe(after);
    expect(S().call.phase).toBe("idle");
  });

  test("a join that waits on a dead connection says so after a few seconds, and stops saying so when it lands", async () => {
    let answer!: (v: unknown) => void;
    callManager.bindConvex({ ...convex, action: () => new Promise((r) => (answer = r)) } as any);
    const joining = callManager.joinCall(ROOM, { intent: "deliberate" });
    await settle();
    expect(S().call.stalled).toBeFalsy();
    await until(() => !!S().call.stalled, JOIN_STALLED_MS + 1_500);
    expect(S().call.phase).toBe("connecting");
    answer({ url: "wss://sfu.example", token: "tok" });
    await joining;
    expect(S().call).toMatchObject({ phase: "connected", stalled: false });
  }, 10_000);
});

describe("Try again repeats the request that failed", () => {
  const refused = async () => { throw new Error("Server Error"); };
  const retry = async (roomKey: string) => {
    mutations = [];
    callManager.bindConvex(convex as any);
    ENGINE_CARD_ACTIONS.retry({ kind: "live", roomKey } as any);
    for (const end = Date.now() + 2_000; S().call.phase !== "connected" && Date.now() < end; ) await new Promise((r) => setTimeout(r, 10));
    await new Promise((r) => setTimeout(r, 20));
    expect(S().call).toMatchObject({ phase: "connected", roomKey });
  };

  test("a start rings the people it was for", async () => {
    callManager.bindConvex({ ...convex, action: refused } as any);
    await callManager.startHuddle({ roomKey: ROOM, toUserIds: ["them"], private: true });
    expect(S().call.phase).toBe("error");
    expect(named("invite")).toHaveLength(0);
    await retry(ROOM);
    expect(named("invite").map((m) => m.args.to_users)).toEqual([["them"]]);
    expect(named("joinRoom")[0].args.private).toBe(true);
  });

  test("a channel start keeps its buzz and its name", async () => {
    callManager.bindConvex({ ...convex, action: refused } as any);
    await callManager.startHuddle({ roomKey: "channel:c1", toUserIds: [], ringChannel: true, anchorTitle: "#team" });
    await retry("channel:c1");
    expect(named("invite")[0].args).toMatchObject({ ring_channel: true, anchor_title: "#team" });
  });

  test("a join is a join, with the room's state unknown and a dialog to hand", async () => {
    const unregister = registerHuddleStartHost();
    S().setCallFeed({ answered: true, caughtUp: false });
    try {
      callManager.bindConvex({ ...convex, action: refused } as any);
      await callManager.joinCall("channel:c1", { intent: "deliberate" });
      await retry("channel:c1");
      expect(pendingHuddleStart()).toBeNull();
      expect(named("invite")).toHaveLength(0);
    } finally {
      unregister();
      S().setCallFeed({ answered: false, caughtUp: true });
    }
  });

  test("an answered ring is joined again while the caller is there, and is over once they have gone", async () => {
    let waiting = true;
    const server = { ...convex, query: async () => (waiting ? { [ROOM]: [{ user_id: "them" }] } : {}) };
    callManager.bindConvex({ ...server, action: refused } as any);
    await callManager.acceptInvite("inv1", ROOM);
    expect(S().call.phase).toBe("error");
    waiting = false;
    mutations = [];
    callManager.bindConvex(server as any);
    await callManager.retryJoin(ROOM);
    expect(S().call).toMatchObject({ phase: "error", error: CALL_OVER });
    expect(named("joinRoom")).toHaveLength(0);
  });
});
