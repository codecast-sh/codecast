import { afterEach, describe, expect, test } from "bun:test";
import { RoomEvent } from "livekit-client";
import {
  CALL_REACTION_BADGE_MS,
  CALL_REACTION_RATE_MAX,
  CALL_REACTION_TOPIC,
  decodeCallReaction,
  encodeCallReaction,
} from "@codecast/shared/contracts/callReactions";
import { drawCallReaction } from "../callReactionStore";
import {
  applyRelayedAsk,
  applyRelayedReaction,
  applyRelayedRoomGone,
  bindCallReactions,
  getCallReactionBadge,
  getCallReactions,
  getCallReactionsOf,
  resetCallReactions,
  sendCallReaction,
  trayShift,
  unbindCallReactions,
} from "../callReactions";

// A room that knows only what the reactions module asks of one: its events,
// who I am, and where my data goes.
function fakeRoom(identity = "u-me", name = "Me") {
  const handlers = new Map<string, Array<(...a: any[]) => void>>();
  const published: Array<{ payload: Uint8Array; opts: any }> = [];
  const room = {
    on(ev: string, fn: (...a: any[]) => void) {
      handlers.set(ev, [...(handlers.get(ev) ?? []), fn]);
      return room;
    },
    localParticipant: {
      identity,
      name,
      publishData: async (payload: Uint8Array, opts: any) => {
        published.push({ payload, opts });
      },
    },
  };
  const emit = (ev: string, ...a: any[]) => (handlers.get(ev) ?? []).forEach((fn) => fn(...a));
  const hear = (from: { identity: string; name?: string }, emoji: string, id: string, topic = CALL_REACTION_TOPIC) =>
    emit(RoomEvent.DataReceived, encodeCallReaction({ t: "reaction", e: emoji as any, id }), from, undefined, topic);
  return { room: room as any, emit, hear, published };
}

let live: ReturnType<typeof fakeRoom> | null = null;
function join(identity?: string, name?: string) {
  live = fakeRoom(identity, name);
  bindCallReactions(live.room);
  return live;
}
afterEach(() => {
  live?.emit(RoomEvent.Disconnected);
  live = null;
  resetCallReactions();
});

describe("reactions from the room", () => {
  test("a teammate's reaction is drawn on them, a guest's marked as a guest's", () => {
    const { hear } = join();
    hear({ identity: "u-maya", name: "Maya Chen" }, "👏", "a");
    hear({ identity: "guest:g1", name: "Sam" }, "🔥", "b");
    expect(getCallReactions().map((r) => [r.identity, r.name, r.emoji])).toEqual([
      ["u-maya", "Maya Chen", "👏"],
      ["guest:g1", "Sam (guest)", "🔥"],
    ]);
  });

  test("only the reaction topic is read, and only an emoji from the set", () => {
    const { hear, emit } = join();
    hear({ identity: "u-maya" }, "👍", "a", "cursor");
    emit(RoomEvent.DataReceived, new TextEncoder().encode('{"t":"reaction","e":"<img>","id":"x"}'), { identity: "u-maya" }, undefined, CALL_REACTION_TOPIC);
    // The server's own data has no participant.
    emit(RoomEvent.DataReceived, encodeCallReaction({ t: "reaction", e: "👍", id: "s" }), undefined, undefined, CALL_REACTION_TOPIC);
    expect(getCallReactions()).toHaveLength(0);
  });

  test("one participant cannot bury the stage", () => {
    const { hear } = join();
    for (let i = 0; i < CALL_REACTION_RATE_MAX + 20; i++) hear({ identity: "u-loud" }, "🎉", `l${i}`);
    hear({ identity: "u-maya" }, "👍", "m");
    expect(getCallReactionsOf("u-loud")).toHaveLength(CALL_REACTION_RATE_MAX);
    expect(getCallReactionsOf("u-maya")).toHaveLength(1);
  });

  test("a teardown that says the room is gone lets go of it at once", () => {
    const { hear, room, published } = join();
    hear({ identity: "u-maya" }, "👍", "a");
    // The guest page and the phone say so themselves as they leave.
    unbindCallReactions(room);
    expect(getCallReactions()).toHaveLength(0);
    expect(sendCallReaction("👍")).toBe(false);
    expect(published).toHaveLength(0);
    // A room that is not the bound one changes nothing.
    const next = join();
    next.hear({ identity: "u-maya" }, "👍", "b");
    unbindCallReactions(room);
    expect(getCallReactions()).toHaveLength(1);
  });

  test("a repeat of one already drawn costs its sender nothing", () => {
    const { hear } = join();
    for (let i = 0; i < 30; i++) hear({ identity: "u-maya" }, "👏", "same");
    for (let i = 0; i < CALL_REACTION_RATE_MAX - 1; i++) hear({ identity: "u-maya" }, "👏", `next${i}`);
    expect(getCallReactionsOf("u-maya")).toHaveLength(CALL_REACTION_RATE_MAX);
  });

  test("a clap long after the last one starts a new run, even when the timer that clears the old one is late", () => {
    drawCallReaction({ id: "old", identity: "u-maya", name: "Maya", emoji: "👏", at: 1_000 });
    // Same tick: no timer has run. A background tab holds them back for a minute.
    drawCallReaction({ id: "new", identity: "u-maya", name: "Maya", emoji: "👏", at: 1_000 + CALL_REACTION_BADGE_MS + 1 });
    expect(getCallReactionBadge("u-maya")).toMatchObject({ id: "new", count: 1 });
    expect(getCallReactions().map((r) => r.id)).toEqual(["new"]);
  });

  test("a room that was up and has ended is let go of without anyone saying so", () => {
    // callManager.teardownMedia strips the listeners and disconnects; it never
    // calls the store. The room's own state is what tells it.
    const { hear, room, emit, published } = join();
    (room as any).state = "connecting";
    emit(RoomEvent.ConnectionStateChanged, "connecting");
    (room as any).state = "connected";
    hear({ identity: "u-maya" }, "👍", "a");
    expect(sendCallReaction("👍")).toBe(true);
    (room as any).state = "disconnected";
    expect(sendCallReaction("👍")).toBe(false);
    expect(published).toHaveLength(1);
    expect(getCallReactions()).toHaveLength(0);
  });

  test("a room that has not connected yet is not mistaken for one that ended", () => {
    const { room, hear } = join();
    (room as any).state = "disconnected";
    hear({ identity: "u-maya" }, "👍", "a");
    expect(getCallReactions()).toHaveLength(1);
    expect(sendCallReaction("👍")).toBe(true);
  });

  test("the next room starts clean", () => {
    join().hear({ identity: "u-maya" }, "👍", "a");
    join();
    expect(getCallReactions()).toHaveLength(0);
  });

  test("leaving the room clears what was on screen", () => {
    const { hear, emit } = join();
    hear({ identity: "u-maya" }, "👍", "a");
    emit(RoomEvent.Disconnected);
    expect(getCallReactions()).toHaveLength(0);
    // And with no room there is nobody to say one to.
    expect(sendCallReaction("👍")).toBe(false);
  });
});

describe("my own reactions", () => {
  test("drawn on me at once, and said to the room reliably under the topic", () => {
    const { published } = join("u-me", "Alex");
    expect(sendCallReaction("❤️")).toBe(true);
    const mine = getCallReactionsOf("u-me");
    expect(mine.map((r) => [r.name, r.emoji])).toEqual([["Alex", "❤️"]]);
    expect(published).toHaveLength(1);
    expect(published[0]!.opts).toEqual({ reliable: true, topic: CALL_REACTION_TOPIC });
    expect(decodeCallReaction(published[0]!.payload)).toEqual({ t: "reaction", e: "❤️", id: mine[0]!.id });
  });

  test("my own pace gate holds a flood back before it is sent", () => {
    const { published } = join();
    const sent = Array.from({ length: CALL_REACTION_RATE_MAX + 5 }, () => sendCallReaction("👏", 1000));
    expect(sent.filter(Boolean)).toHaveLength(CALL_REACTION_RATE_MAX);
    expect(published).toHaveLength(CALL_REACTION_RATE_MAX);
    // The window reopens.
    expect(sendCallReaction("👏", 1000 + 60_000)).toBe(true);
  });

  test("nothing but the set is sent", () => {
    const { published } = join();
    expect(sendCallReaction("💩" as any)).toBe(false);
    expect(published).toHaveLength(0);
  });
});

describe("the tray stays on screen", () => {
  test("centred on its button when there is room", () => {
    expect(trayShift(600, 320, 1200)).toBe(0);
  });
  test("slides in from either edge, and hugs the left of a page narrower than it", () => {
    // Button near the right edge of a phone: the tray's right side comes in.
    expect(trayShift(340, 320, 375)).toBe(375 - 8 - 160 - 340);
    expect(trayShift(30, 320, 375)).toBe(8 + 160 - 30);
    expect(trayShift(150, 320, 300)).toBe(8 + 160 - 150);
  });
});

describe("what a face reads", () => {
  test("a person's badge and list keep their identity while someone else reacts", () => {
    const { hear } = join();
    hear({ identity: "u-maya" }, "👏", "a");
    hear({ identity: "u-maya" }, "👏", "b");
    const badge = getCallReactionBadge("u-maya");
    const list = getCallReactionsOf("u-maya");
    expect(badge).toMatchObject({ emoji: "👏", count: 2 });
    hear({ identity: "u-jon" }, "😂", "c");
    // The same objects: Maya's tile does not re-render for Jon's laugh.
    expect(getCallReactionBadge("u-maya")).toBe(badge);
    expect(getCallReactionsOf("u-maya")).toBe(list);
    expect(getCallReactionBadge("u-jon")).toMatchObject({ emoji: "😂", count: 1 });
    expect(getCallReactionBadge("u-nobody")).toBeNull();
    hear({ identity: "u-maya" }, "👏", "d");
    expect(getCallReactionBadge("u-maya")).toMatchObject({ count: 3 });
    expect(getCallReactionBadge("u-maya")).not.toBe(badge);
  });
});

describe("a window with no room of its own", () => {
  const relayed = { id: "r1", identity: "u-maya", name: "Maya", emoji: "🎉", at: 1 };

  test("a remote beside a voice host draws what the host relays", () => {
    applyRelayedReaction(relayed, { hasRoom: false, remote: true });
    expect(getCallReactions().map((r) => [r.identity, r.emoji])).toEqual([["u-maya", "🎉"]]);
    // Twice is once.
    applyRelayedReaction(relayed, { hasRoom: false, remote: true });
    expect(getCallReactions()).toHaveLength(1);
  });

  test("the host's own reaction stays this person's own across the relay, and nobody else's becomes it", () => {
    applyRelayedReaction({ ...relayed, id: "mine", mine: true }, { hasRoom: false, remote: true });
    applyRelayedReaction({ ...relayed, id: "theirs", mine: "yes" }, { hasRoom: false, remote: true });
    expect(getCallReactions().map((r) => [r.id, !!r.mine])).toEqual([["mine", true], ["theirs", false]]);
  });

  test("what I send is marked mine, and what I hear never is", () => {
    const { hear } = join("u-me", "Alex");
    sendCallReaction("👍");
    hear({ identity: "u-maya" }, "👍", "a");
    expect(getCallReactions().map((r) => [r.identity, !!r.mine])).toEqual([["u-me", true], ["u-maya", false]]);
  });

  test("a second browser tab, and the window holding the room, take nothing from the relay", () => {
    applyRelayedReaction(relayed, { hasRoom: false, remote: false });
    applyRelayedReaction(relayed, { hasRoom: true, remote: true });
    expect(getCallReactions()).toHaveLength(0);
  });

  test("the host leaving its call clears what a remote drew of it, and nothing in a window with a room", () => {
    applyRelayedReaction(relayed, { hasRoom: false, remote: true });
    applyRelayedRoomGone(true);
    expect(getCallReactions()).toHaveLength(1);
    applyRelayedRoomGone(false);
    expect(getCallReactions()).toHaveLength(0);
  });

  test("a remote's tap is said to the room by the window that holds it, and by no other", () => {
    expect(applyRelayedAsk("🎉", false)).toBe(false);
    const { published } = join("u-me", "Alex");
    expect(applyRelayedAsk("🎉")).toBe(true);
    expect(published).toHaveLength(1);
    expect(getCallReactionsOf("u-me").map((r) => r.emoji)).toEqual(["🎉"]);
    // Only the set, as off the wire.
    expect(applyRelayedAsk("<b>")).toBe(false);
    expect(applyRelayedAsk({ e: "🎉" })).toBe(false);
    expect(published).toHaveLength(1);
  });

  test("a relayed message is checked like one off the wire", () => {
    for (const bad of [null, "x", { ...relayed, emoji: "<b>" }, { ...relayed, id: "" }, { ...relayed, identity: 5 }]) {
      applyRelayedReaction(bad, { hasRoom: false, remote: true });
    }
    expect(getCallReactions()).toHaveLength(0);
  });
});
