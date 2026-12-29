// The recap's feed and ask, mounted for real, with the session and not with
// the tile (hooks/useRecapSession): it subscribes when the visit is due, asks
// for a note once the session has been open for RECAP_DWELL_MS wherever the
// tile is (or is not), never for a folded tile, never twice for a visit, and
// reads a refused ask as a failed note (hooks/useRecap). Only the transport is
// faked: the feeder's answer and the request mutation.
// Run: bun test hooks/useRecapSession.mount.test.tsx
import { afterAll, afterEach, beforeEach, describe, expect, jest, mock, test } from "bun:test";
import { realInboxStore, restoreInboxStoreAfterAll } from "../components/__tests__/mockInboxStore";
import { closeDomWindow } from "../test-helpers/domGlobals";
restoreInboxStoreAfterAll();

const { JSDOM } = await import("jsdom");
const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "https://local.codecast.sh", pretendToBeVisual: true });
for (const key of ["window", "document", "navigator", "HTMLElement", "Element", "Node", "Event"]) {
  Object.defineProperty(globalThis, key, { value: (dom.window as any)[key], configurable: true, writable: true });
}
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
afterAll(() => closeDomWindow(dom));

const React = await import("react");
const { create } = await import("zustand");
const dropped: Array<[string, string[]]> = [];
const store = create<any>((set) => ({
  sessionRecaps: {},
  clientState: { ui: {} },
  teams: [],
  conversations: {},
  updateClientUI: (partial: Record<string, unknown>) => set((s: any) => ({ clientState: { ...s.clientState, ui: { ...s.clientState.ui, ...partial } } })),
  // The store's own dropRows, as far as the hook can tell: the rows leave the collection.
  dropRows: (key: string, ids: string[]) => {
    dropped.push([key, ids]);
    set((s: any) => ({ [key]: Object.fromEntries(Object.entries(s[key]).filter(([id]) => !ids.includes(id))) }));
  },
}));
mock.module("../store/inboxStore", () => ({ ...realInboxStore, useInboxStore: store }));

type Feed = { data: any; error?: Error };
let feed: Feed = { data: undefined };
const feeds: any[] = [];
let select: ((answer: any) => any) | undefined;
const realSync = { ...(await import("./useSyncCollection")) };
mock.module("./useSyncCollection", () => ({
  ...realSync,
  useSyncCollection: (key: string, _query: unknown, args: any, opts?: { select?: (answer: any) => any }) => {
    feeds.push({ key, args });
    select = opts?.select;
    const live = args !== "skip";
    return { ready: live && feed.data !== undefined, error: live ? feed.error : undefined, refused: live && feed.data === null, retry: () => {}, data: live ? feed.data : undefined };
  },
}));
const asks: any[] = [];
let askResult: () => Promise<any> = async () => ({ ok: true });
const realConvex = await import("convex/react");
mock.module("convex/react", () => ({ ...realConvex, useMutation: () => (args: any) => { asks.push(args); return askResult(); } }));
const { useRecap, RECAP_DWELL_MS } = await import("./useRecap");
const { useRecapSession } = await import("./useRecapSession");
const { recapVisitKey, resetRecapAsks, getRecapAsk } = await import("../lib/recapAsk");
const { createRoot } = await import("react-dom/client");

const CONV = "k97cxdv2nqef5wfm26jvrxf6fd84a30y";
const POINT = 1_000;
const visitAt = (until: number) => ({ until, surface: "web", new_count: 34, more: false });
const ready = { status: "ready", mode: "messages", bullets: [{ group: "did", text: "Raised the cap", message_id: "m1", at: 5 }], point: POINT, stale: false };
let root: ReturnType<typeof createRoot>;
let seen: any;
let active = true;
let visit: ReturnType<typeof visitAt> | null = visitAt(POINT);
let tile = false;
/** What the tile reads, mounted or not. */
function Tile() {
  seen = useRecap(CONV, POINT);
  return null;
}
/** The session: where the feed and the ask live. */
function Session() {
  useRecapSession(CONV, visit, active);
  return React.createElement(React.Fragment, null, tile ? React.createElement(Tile) : null);
}
const render = () => React.act(async () => root.render(React.createElement(Session)));
/** The server answers: the live answer and, as the feeder's select shapes it, the store row. */
const answer = async (data: any) => {
  feed = { data };
  const rows = select?.(data);
  await React.act(async () => store.setState({ sessionRecaps: rows ? Object.fromEntries(rows.map((r: any) => [r._id, r])) : {} }));
  await render();
};
const fold = (folded: boolean) => React.act(async () => store.setState({ clientState: { ui: folded ? { recap_folded: { [CONV]: true } } : {} } }));
const mountTile = async (on: boolean) => { tile = on; await render(); };
// The ask settles on microtasks after its timer fires: flush them inside act.
const tick = (ms: number) => React.act(async () => { jest.advanceTimersByTime(ms); for (let i = 0; i < 20; i++) await Promise.resolve(); });
const fresh = async () => {
  await React.act(async () => root.unmount());
  root = createRoot(document.getElementById("root")!);
};

beforeEach(() => {
  jest.useFakeTimers();
  feed = { data: undefined };
  feeds.length = 0;
  asks.length = 0;
  dropped.length = 0;
  askResult = async () => ({ ok: true });
  active = true;
  visit = visitAt(POINT);
  tile = false;
  seen = undefined;
  resetRecapAsks();
  store.setState({ sessionRecaps: {}, clientState: { ui: {} }, teams: [{ _id: "t1", features: { session_recap: true } }], conversations: { [CONV]: { _id: CONV, team_id: "t1" } } });
  root = createRoot(document.getElementById("root")!);
});
afterEach(async () => {
  await React.act(async () => root.unmount());
  jest.useRealTimers();
});

describe("the tile reads the store and nothing else", () => {
  test("it paints the store's row at once, before the feeder has answered, and asks for nothing", async () => {
    store.setState({ sessionRecaps: { [CONV]: { _id: CONV, conversation_id: CONV, ...ready } } });
    await mountTile(true);
    expect(seen).toMatchObject({ status: "ready", bullets: [{ text: "Raised the cap" }] });
    await tick(RECAP_DWELL_MS * 2);
    expect(asks).toEqual([]);
  });

  test("a row kept for an earlier point is not this visit's note", async () => {
    store.setState({ sessionRecaps: { [CONV]: { _id: CONV, conversation_id: CONV, ...ready, point: POINT - 500 } } });
    await mountTile(true);
    expect(seen).toBeUndefined();
  });

  test("a failed rewrite keeps its old bullets in view, and a note being rewritten shows them too", async () => {
    await mountTile(true);
    await answer({ ...ready, status: "pending" });
    expect(seen).toMatchObject({ status: "pending", bullets: [{ text: "Raised the cap" }] });
    await answer({ ...ready, status: "failed" });
    expect(seen).toMatchObject({ status: "failed", bullets: [{ text: "Raised the cap" }] });
    expect(dropped).toEqual([]);
  });
});

describe("the session asks, wherever the tile is", () => {
  test("a session read at the bottom asks after the dwell time, with the tile row never mounted", async () => {
    await render();
    await answer(null);
    await tick(RECAP_DWELL_MS - 1);
    expect(asks).toEqual([]);
    await tick(1);
    expect(asks).toEqual([{ conversation_id: CONV, point: POINT }]);
    // Answered null again, and a long time on: still the one ask.
    await answer(null);
    await tick(RECAP_DWELL_MS * 5);
    expect(asks).toHaveLength(1);
  });

  test("the row scrolling out and in during the wait neither stops nor restarts it", async () => {
    await mountTile(true);
    await answer(null);
    await tick(RECAP_DWELL_MS - 1000);
    await mountTile(false);
    await tick(500);
    await mountTile(true);
    await tick(499);
    expect(asks).toEqual([]);
    await tick(1);
    expect(asks).toHaveLength(1);
  });

  test("the row scrolling out and in while the note is written asks nothing more and loses nothing", async () => {
    await mountTile(true);
    await answer(null);
    await tick(RECAP_DWELL_MS);
    expect(asks).toHaveLength(1);
    await answer({ ...ready, status: "pending", bullets: [] });
    expect(seen).toMatchObject({ status: "pending" });
    await mountTile(false);
    await tick(RECAP_DWELL_MS * 3);
    await mountTile(true);
    expect(seen).toMatchObject({ status: "pending" });
    await answer(ready);
    expect(seen).toMatchObject({ status: "ready" });
    expect(asks).toHaveLength(1);
  });

  test("a session closed before the dwell time asks for nothing", async () => {
    await render();
    await answer(null);
    await tick(RECAP_DWELL_MS - 500);
    await fresh();
    await tick(RECAP_DWELL_MS * 2);
    expect(asks).toEqual([]);
  });

  test("a session that is out of sight (a hidden tab) starts the wait over when it is back", async () => {
    active = false;
    await render();
    await answer(null);
    await tick(RECAP_DWELL_MS * 2);
    expect(asks).toEqual([]);
    active = true;
    await render();
    await tick(RECAP_DWELL_MS - 1);
    expect(asks).toEqual([]);
    await tick(1);
    expect(asks).toHaveLength(1);
  });

  test("a visit the settings do not make due subscribes to nothing and asks for nothing", async () => {
    store.setState({ clientState: { ui: { recap_mode: "off" } } });
    await render();
    expect(feeds.at(-1)).toMatchObject({ key: "sessionRecaps", args: "skip" });
    await tick(RECAP_DWELL_MS * 3);
    expect(asks).toEqual([]);
    visit = null;
    store.setState({ clientState: { ui: {} } });
    await render();
    expect(feeds.at(-1).args).toBe("skip");
  });

  test("with the feature off for the session's workspace nothing is read and nothing is asked, whatever the settings say, and turning it on starts both", async () => {
    store.setState({ teams: [{ _id: "t1", features: {} }, { _id: "t2", features: { session_recap: true } }], clientState: { ui: { recap_mode: "always" } } });
    await render();
    expect(feeds.at(-1)).toMatchObject({ key: "sessionRecaps", args: "skip" });
    await tick(RECAP_DWELL_MS * 3);
    expect(asks).toEqual([]);
    await React.act(async () => store.setState({ teams: [{ _id: "t1", features: { session_recap: true } }] }));
    expect(feeds.at(-1).args).toMatchObject({ point: POINT });
    await answer(null);
    await tick(RECAP_DWELL_MS);
    expect(asks).toHaveLength(1);
  });

  test("a second visit's point starts over: its own ask, its own wait", async () => {
    await render();
    await answer(null);
    await tick(RECAP_DWELL_MS);
    expect(asks).toHaveLength(1);
    visit = visitAt(POINT + 9000);
    feed = { data: null };
    await render();
    await tick(RECAP_DWELL_MS - 1);
    expect(asks).toHaveLength(1);
    await tick(1);
    expect(asks.map((a) => a.point)).toEqual([POINT, POINT + 9000]);
  });
});

describe("a folded tile", () => {
  test("subscribes but asks for nothing, and folding again never unsubscribes", async () => {
    await fold(true);
    await render();
    expect(feeds.at(-1).args).toEqual({ conversation_id: CONV, point: POINT });
    await answer(null);
    await tick(RECAP_DWELL_MS * 3);
    expect(asks).toEqual([]);
    expect(feeds.every((f) => f.args !== "skip")).toBe(true);
  });

  test("unfolding after the wait asks at once", async () => {
    await fold(true);
    await render();
    await answer(null);
    await tick(RECAP_DWELL_MS * 3);
    await fold(false);
    expect(asks).toHaveLength(1);
  });

  test("unfolding before the wait is over asks when it is", async () => {
    await fold(true);
    await render();
    await answer(null);
    await tick(RECAP_DWELL_MS - 1000);
    await fold(false);
    expect(asks).toEqual([]);
    await tick(999);
    expect(asks).toEqual([]);
    await tick(1);
    expect(asks).toHaveLength(1);
  });

  test("fold and open keep the feed and the note: the args never go to skip and the row never goes", async () => {
    await mountTile(true);
    await answer(ready);
    for (const folded of [true, false, true, false]) {
      await fold(folded);
      expect(seen).toMatchObject({ status: "ready", bullets: [{ text: "Raised the cap" }] });
    }
    expect(feeds.some((f) => f.args === "skip")).toBe(false);
    expect(dropped).toEqual([]);
    await tick(RECAP_DWELL_MS * 2);
    expect(asks).toEqual([]);
  });

  test("folding while an ask is on its way takes nothing back", async () => {
    let settle: (r: any) => void = () => {};
    askResult = () => new Promise((resolve) => { settle = resolve; });
    await mountTile(true);
    await answer(null);
    await tick(RECAP_DWELL_MS);
    expect(asks).toHaveLength(1);
    await fold(true);
    await React.act(async () => settle({ error: "rate limited" }));
    await fold(false);
    expect(seen).toMatchObject({ status: "failed" });
    expect(asks).toHaveLength(1);
  });
});

describe("one ask for each visit", () => {
  test("a first ask that comes back failed sends no second one", async () => {
    await mountTile(true);
    await answer(null);
    await tick(RECAP_DWELL_MS);
    expect(asks).toHaveLength(1);
    await answer({ ...ready, status: "pending", bullets: [] });
    await answer({ ...ready, status: "failed", bullets: [] });
    expect(seen).toMatchObject({ status: "failed" });
    await tick(RECAP_DWELL_MS * 5);
    expect(asks).toHaveLength(1);
    // Nor when the tile row comes back, or the session is folded and opened.
    await mountTile(false);
    await mountTile(true);
    await fold(true);
    await fold(false);
    await tick(RECAP_DWELL_MS * 5);
    expect(asks).toHaveLength(1);
    expect(getRecapAsk(recapVisitKey(CONV, POINT)).asked).toBe(true);
  });

  test("a failed note from an earlier visit is asked for again once, and a note that goes stale after is left for the next visit", async () => {
    await mountTile(true);
    await answer({ ...ready, status: "failed", bullets: [] });
    expect(seen).toMatchObject({ status: "failed" });
    await tick(RECAP_DWELL_MS);
    expect(asks).toHaveLength(1);
    await answer({ ...ready, stale: true });
    await tick(RECAP_DWELL_MS * 3);
    expect(asks).toHaveLength(1);
  });

  test("a stale note is asked for again once", async () => {
    await mountTile(true);
    await answer({ ...ready, stale: true });
    expect(seen).toMatchObject({ status: "ready", bullets: [{ text: "Raised the cap" }] });
    await tick(RECAP_DWELL_MS);
    expect(asks).toHaveLength(1);
    await tick(RECAP_DWELL_MS * 3);
    expect(asks).toHaveLength(1);
  });

  test("a fresh note asks for nothing", async () => {
    await mountTile(true);
    await answer(ready);
    await tick(RECAP_DWELL_MS * 3);
    expect(asks).toEqual([]);
  });
});

describe("what a refused ask reads as", () => {
  test("a refused ask, an ask with nothing to write, and a failed request all read as a failed note, and survive the row", async () => {
    for (const result of [async () => ({ error: "rate limited" }), async () => ({ error: "no access" }), async () => ({ error: "bad point" }), async () => ({ ok: true, empty: true }), async () => { throw new Error("offline"); }]) {
      asks.length = 0;
      askResult = result;
      store.setState({ sessionRecaps: {} });
      feed = { data: undefined };
      resetRecapAsks();
      await fresh();
      await mountTile(true);
      await answer(null);
      expect(seen).toBeUndefined();
      await tick(RECAP_DWELL_MS);
      expect(asks).toHaveLength(1);
      expect(seen).toMatchObject({ status: "failed", bullets: [], point: POINT });
      // The row goes and comes back: what the visit knows stays.
      await mountTile(false);
      await mountTile(true);
      expect(seen).toMatchObject({ status: "failed" });
    }
  });

  test("an ask on its way leaves the note unwritten until the server's row arrives, and the ask comes back after it", async () => {
    let finish: (v: any) => void = () => {};
    askResult = () => new Promise((resolve) => { finish = resolve; });
    await mountTile(true);
    await answer(null);
    await tick(RECAP_DWELL_MS);
    expect(seen).toBeUndefined();
    await answer({ ...ready, status: "pending", bullets: [] });
    await React.act(async () => { finish({ ok: true }); for (let i = 0; i < 10; i++) await Promise.resolve(); });
    expect(seen).toMatchObject({ status: "pending" });
    await answer(ready);
    expect(seen).toMatchObject({ status: "ready" });
  });

  test("a refused ask leaves an old note's bullets in view", async () => {
    askResult = async () => ({ error: "rate limited" });
    await mountTile(true);
    await answer({ ...ready, status: "failed" });
    await tick(RECAP_DWELL_MS);
    expect(asks).toHaveLength(1);
    expect(seen).toMatchObject({ status: "failed", bullets: [{ text: "Raised the cap" }] });
  });

  test("a feeder that failed (a backend without the function) reads as a failed note and asks nothing", async () => {
    await mountTile(true);
    feed = { data: undefined, error: new Error("Could not find public function") };
    await render();
    expect(seen).toMatchObject({ status: "failed", bullets: [] });
    await tick(RECAP_DWELL_MS * 2);
    expect(asks).toEqual([]);
  });
});

describe("a read that failed and then recovers", () => {
  test("the failed mark goes with the error, and the note reads as it did", async () => {
    await mountTile(true);
    feed = { data: undefined, error: new Error("Could not find public function") };
    await render();
    expect(seen).toMatchObject({ status: "failed", bullets: [] });
    expect(getRecapAsk(recapVisitKey(CONV, POINT))).toMatchObject({ failed: false, readFailed: true });
    await answer({ ...ready, status: "pending", bullets: [] });
    expect(seen).toMatchObject({ status: "pending" });
    await answer(ready);
    expect(seen).toMatchObject({ status: "ready", bullets: [{ text: "Raised the cap" }] });
    expect(getRecapAsk(recapVisitKey(CONV, POINT))).toMatchObject({ failed: false, readFailed: false });
  });

  test("a mark the read set is cleared by the read, and one a refused ask set is not", async () => {
    askResult = async () => ({ error: "rate limited" });
    await mountTile(true);
    await answer(null);
    await tick(RECAP_DWELL_MS);
    expect(asks).toHaveLength(1);
    expect(seen).toMatchObject({ status: "failed" });
    feed = { data: null, error: new Error("socket closed") };
    await render();
    feed = { data: null };
    await render();
    // The read is well again, but the ask was refused for this visit: still no note.
    expect(getRecapAsk(recapVisitKey(CONV, POINT))).toMatchObject({ failed: true, readFailed: false });
    expect(seen).toMatchObject({ status: "failed" });
  });
});

describe("a deleted session", () => {
  test("a null answer drops the session's cached note and never paints it", async () => {
    store.setState({ sessionRecaps: { [CONV]: { _id: CONV, conversation_id: CONV, ...ready } } });
    await mountTile(true);
    expect(seen).toMatchObject({ status: "ready" });
    feed = { data: null };
    await render();
    expect(seen).toBeUndefined();
    expect(dropped).toEqual([["sessionRecaps", [CONV]]]);
    expect(store.getState().sessionRecaps).toEqual({});
    // Nothing cached, nothing to drop: a second null answer drops nothing more.
    await render();
    expect(dropped).toHaveLength(1);
  });
});

describe("a null answer after the ask came back", () => {
  const key = () => recapVisitKey(CONV, POINT);
  test("the server holds no note once the ask is accepted: the open tile reads failed, not writing for good, and nothing asks again", async () => {
    await mountTile(true);
    await answer(null);
    await tick(RECAP_DWELL_MS);
    expect(asks).toHaveLength(1);
    // The accepted ask made a row, then the server answers that it holds none (a late earlier message, a pruned row).
    await answer(null);
    expect(getRecapAsk(key())).toMatchObject({ settled: true, missing: true, failed: false });
    expect(seen).toMatchObject({ status: "failed", bullets: [] });
    await tick(RECAP_DWELL_MS * 4);
    expect(asks).toHaveLength(1);
  });

  test("a null answer while the ask is still on its way changes nothing, and the note is still being written", async () => {
    let finish: (v: any) => void = () => {};
    askResult = () => new Promise((resolve) => { finish = resolve; });
    await mountTile(true);
    await answer(null);
    await tick(RECAP_DWELL_MS);
    expect(asks).toHaveLength(1);
    await answer(null);
    expect(getRecapAsk(key())).toMatchObject({ settled: false, missing: false });
    expect(seen).toBeUndefined();
    // The row comes, then the ask comes back: still nothing wrong.
    await answer({ ...ready, status: "pending" });
    await React.act(async () => { finish({ ok: true }); for (let i = 0; i < 10; i++) await Promise.resolve(); });
    expect(getRecapAsk(key())).toMatchObject({ settled: true, missing: false });
    expect(seen).toMatchObject({ status: "pending" });
  });

  test("the answer was null before the ask came back and still is: the ask coming back marks it, so the tile does not wait for ever", async () => {
    let finish: (v: any) => void = () => {};
    askResult = () => new Promise((resolve) => { finish = resolve; });
    await mountTile(true);
    await answer(null);
    await tick(RECAP_DWELL_MS);
    await answer(null);
    await React.act(async () => { finish({ ok: true }); for (let i = 0; i < 10; i++) await Promise.resolve(); });
    expect(getRecapAsk(key())).toMatchObject({ settled: true, missing: true });
    expect(seen).toMatchObject({ status: "failed" });
  });

  test("a row that comes back clears the mark, and the note reads as it is", async () => {
    await mountTile(true);
    await answer(null);
    await tick(RECAP_DWELL_MS);
    await answer(null);
    expect(seen).toMatchObject({ status: "failed" });
    await answer({ ...ready, status: "pending", bullets: [] });
    expect(getRecapAsk(key())).toMatchObject({ missing: false });
    expect(seen).toMatchObject({ status: "pending" });
    await answer(ready);
    expect(seen).toMatchObject({ status: "ready", bullets: [{ text: "Raised the cap" }] });
  });

  test("a refused ask is failed for good and is not the mark of a missing note", async () => {
    askResult = async () => ({ error: "rate limited" });
    await mountTile(true);
    await answer(null);
    await tick(RECAP_DWELL_MS);
    await answer(null);
    expect(getRecapAsk(key())).toMatchObject({ failed: true, settled: false, missing: false });
  });
});

describe("lost access is told apart from no note yet", () => {
  const key = () => recapVisitKey(CONV, POINT);
  const denied = { status: "failed", mode: null, bullets: [], point: POINT, stale: false, denied: true };
  test("a denied answer drops the cached note, marks the visit gone, paints nothing and asks nothing", async () => {
    store.setState({ sessionRecaps: { [CONV]: { _id: CONV, conversation_id: CONV, ...ready } } });
    await mountTile(true);
    expect(seen).toMatchObject({ status: "ready" });
    // As the feeder does for a null answer: the live answer moves, the cached row stays until the hook drops it.
    feed = { data: denied };
    await render();
    expect(getRecapAsk(key())).toMatchObject({ gone: true, missing: false, failed: false });
    expect(seen).toBeUndefined();
    expect(dropped).toEqual([["sessionRecaps", [CONV]]]);
    expect(store.getState().sessionRecaps).toEqual({});
    await tick(RECAP_DWELL_MS * 4);
    expect(asks).toEqual([]);
  });

  test("a null answer is only no note yet: the visit is not gone", async () => {
    await mountTile(true);
    await answer(ready);
    await answer(null);
    expect(getRecapAsk(key()).gone).toBe(false);
  });

  test("an answer that is not denied gives the visit back, a note or none", async () => {
    await mountTile(true);
    await answer(denied);
    expect(getRecapAsk(key()).gone).toBe(true);
    await answer(null);
    expect(getRecapAsk(key()).gone).toBe(false);
    await answer(denied);
    expect(getRecapAsk(key()).gone).toBe(true);
    await answer(ready);
    expect(getRecapAsk(key()).gone).toBe(false);
    expect(seen).toMatchObject({ status: "ready" });
  });
});
