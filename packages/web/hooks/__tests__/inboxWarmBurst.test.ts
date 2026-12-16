// ct-112349: with a conversation open on a busy account, the page froze for
// seconds at a time while the person did nothing. The long frames sat in the
// Convex socket's message handler and React's scheduler, and they came in
// bursts (replay rp-39549): the 90 s after the page loaded, after each of three
// socket drops (32:18, 52:59, 56:11), and at 44:31, when the window was shown
// again after ten hidden minutes (the page poll that runs only in a visible
// window started 0.3 s before the 5.7 s freeze). Between bursts the recording
// holds no long frame at all: a hidden window reports none.
//
// Each burst is the inbox warm loop catching up. One pass starts a fetch for
// every row it plans at once: up to 100 cold `listMessages` of up to 200 rows
// on a fresh load, and a `getNewMessages` walk (pages of up to 2,000 rows) for
// every cached conversation that grew while the socket was down or the window
// was hidden (a hidden window warms nothing and runs the pass it missed when
// shown). Convex hands answers back together in one transition, decodes them
// inside the socket's handler, and resolves each one-shot query there, so every
// conversation's store write lands in that same task. However the fix is built,
// a pass may only have a few fetches out at once, so what can land in one task
// stays the size of what the open path itself fetches.
import { afterEach, describe, expect, it } from "bun:test";
import { useInboxStore } from "../../store/inboxStore";
import { WARM_COALESCE_MS, WARM_DEEP_ROWS, startWarmLoop, warmVisibleSessions } from "../inboxWarm";

/** Message fetches a warm pass may have out at once. */
const MAX_FETCHES_IN_FLIGHT = 4;
/** Message rows those fetches may ask for together: four open-path pages. */
const MAX_ROWS_IN_FLIGHT = 4 * WARM_DEEP_ROWS;
const SESSIONS = 2000;

const now = Date.now();
const convId = (prefix: string, i: number) => `jx7${prefix}${String(i).padStart(28, "0")}`;

function seedInbox(prefix: string, cachedTail: boolean) {
  const sessions: any[] = [];
  const messages: Record<string, any[]> = {};
  const pagination: Record<string, any> = {};
  for (let i = 0; i < SESSIONS; i++) {
    const id = convId(prefix, i);
    sessions.push({
      _id: id, session_id: `s-${prefix}${i}`, title: `Session ${i}`, user_id: "me", agent_type: "claude_code",
      status: "completed", is_idle: true, message_count: 300, updated_at: now - i * 60_000, started_at: now - i * 120_000, last_heartbeat: now - i * 60_000,
    });
    // A tail cached before the socket dropped; the conversation has grown
    // since (message_count 300), so the next pass reads forward from it.
    if (cachedTail) {
      messages[id] = [{ _id: `${id.slice(0, 20)}m0`, conversation_id: id, role: "user", content: "hi", timestamp: now - i * 60_000 - 1000 }];
      pagination[id] = { hasMoreAbove: false, initialized: true };
    }
  }
  useInboxStore.setState({ sessions: {}, messages, pagination, currentUser: { _id: "me" } as any, clientStateInitialized: true } as any);
  useInboxStore.getState().syncTable("sessions", sessions as any);
}

// A Convex client that holds every query until the test answers it, so what a
// pass has out at once is what the server would answer together.
function heldConvex() {
  const pending: Array<{ args: any; resolve: (v: any) => void }> = [];
  return {
    pending,
    convex: { query: (_fn: unknown, args: any) => new Promise((resolve) => pending.push({ args, resolve })) },
    // Answer everything empty, so the module's in-flight set is clear for the next case.
    drain: async () => {
      for (let round = 0; round < 50 && pending.length; round++) {
        for (const p of pending.splice(0)) p.resolve(p.args.paginationOpts ? { page: [], isDone: true } : { messages: [], has_more: false, last_timestamp: null });
        await new Promise((r) => setTimeout(r, 0));
      }
    },
  };
}

const messageFetches = (pending: Array<{ args: any }>) => pending.filter((p) => p.args.conversation_id);
// A forward read (getNewMessages) without a limit asks for the server's page
// of 2,000.
const rowsAsked = (pending: Array<{ args: any }>) => pending.reduce((n, p) => n + (p.args.paginationOpts?.numItems ?? p.args.limit ?? ("after_timestamp" in p.args ? 2000 : 0)), 0);

let drain: (() => Promise<void>) | null = null;
afterEach(async () => {
  await drain?.();
  drain = null;
  useInboxStore.setState({ sessions: {}, messages: {}, pagination: {} } as any);
});

describe("a warm pass on a busy account keeps a few fetches in flight", () => {
  it("on a fresh load over a cold cache", async () => {
    seedInbox("a", false);
    const held = heldConvex();
    drain = held.drain;
    warmVisibleSessions(held.convex);
    // runCold looks in IndexedDB first; let that miss settle.
    await new Promise((r) => setTimeout(r, 50));
    const out = messageFetches(held.pending);
    expect(out.length).toBeLessThanOrEqual(MAX_FETCHES_IN_FLIGHT);
    expect(rowsAsked(out)).toBeLessThanOrEqual(MAX_ROWS_IN_FLIGHT);
  });

  it("after a reconnect, when many cached conversations grew", async () => {
    seedInbox("b", true);
    const held = heldConvex();
    drain = held.drain;
    warmVisibleSessions(held.convex);
    await new Promise((r) => setTimeout(r, 50));
    const out = messageFetches(held.pending);
    expect(out.length).toBeLessThanOrEqual(MAX_FETCHES_IN_FLIGHT);
    expect(rowsAsked(out)).toBeLessThanOrEqual(MAX_ROWS_IN_FLIGHT);
  });

  it("when a window hidden while conversations grew is shown again", async () => {
    const g = globalThis as any;
    const prevDocument = g.document;
    const listeners: Array<() => void> = [];
    g.document = {
      visibilityState: "hidden",
      addEventListener: (type: string, fn: () => void) => { if (type === "visibilitychange") listeners.push(fn); },
      removeEventListener: (type: string, fn: () => void) => { const i = listeners.indexOf(fn); if (i >= 0) listeners.splice(i, 1); },
    };
    const held = heldConvex();
    drain = held.drain;
    const stop = startWarmLoop(held.convex as any);
    try {
      seedInbox("c", true);
      await new Promise((r) => setTimeout(r, WARM_COALESCE_MS + 100));
      expect(messageFetches(held.pending).length).toBe(0);
      g.document.visibilityState = "visible";
      for (const fn of [...listeners]) fn();
      await new Promise((r) => setTimeout(r, WARM_COALESCE_MS + 100));
      const out = messageFetches(held.pending);
      expect(out.length).toBeGreaterThan(0);
      expect(out.length).toBeLessThanOrEqual(MAX_FETCHES_IN_FLIGHT);
      expect(rowsAsked(out)).toBeLessThanOrEqual(MAX_ROWS_IN_FLIGHT);
    } finally {
      stop();
      g.document = prevDocument;
    }
  });
});
