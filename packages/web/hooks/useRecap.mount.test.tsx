// The recap hook itself, mounted for real: it paints from the store row the
// feeder wrote, asks the server for a note only after the session has been
// open a few seconds, once per reason, never while the tile is folded, and
// maps a refused ask to the failed note the tile draws waiting-only. Only the
// transport is faked: the feeder's answer and the request mutation.
// Run: bun test hooks/useRecap.mount.test.tsx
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
const { createRoot } = await import("react-dom/client");

const CONV = "k97cxdv2nqef5wfm26jvrxf6fd84a30y";
const POINT = 1_000;
const ready = { status: "ready", mode: "messages", bullets: [{ group: "did", text: "Raised the cap", message_id: "m1", at: 5 }], point: POINT, stale: false };
let root: ReturnType<typeof createRoot>;
let seen: any;
let enabled = true;
function Probe({ id = CONV, point = POINT }: { id?: string; point?: number }) {
  seen = useRecap(id, point, enabled);
  return null;
}
const render = (props: { id?: string; point?: number } = {}) => React.act(async () => root.render(React.createElement(Probe, props)));
/** The server answers: the live answer and, as the feeder's select shapes it, the store row. */
const answer = async (data: any) => {
  feed = { data };
  const rows = select?.(data);
  await React.act(async () => store.setState({ sessionRecaps: rows ? Object.fromEntries(rows.map((r: any) => [r._id, r])) : {} }));
  await render();
};
// The ask settles on microtasks after its timer fires: flush them inside act.
const tick = (ms: number) => React.act(async () => { jest.advanceTimersByTime(ms); for (let i = 0; i < 20; i++) await Promise.resolve(); });

beforeEach(() => {
  jest.useFakeTimers();
  feed = { data: undefined };
  feeds.length = 0;
  asks.length = 0;
  dropped.length = 0;
  askResult = async () => ({ ok: true });
  enabled = true;
  seen = undefined;
  store.setState({ sessionRecaps: {} });
  root = createRoot(document.getElementById("root")!);
});
afterEach(async () => {
  await React.act(async () => root.unmount());
  jest.useRealTimers();
});

describe("useRecap", () => {
  test("paints the store's row at once, before the feeder has answered", async () => {
    store.setState({ sessionRecaps: { [CONV]: { _id: CONV, conversation_id: CONV, ...ready } } });
    await render();
    expect(seen).toMatchObject({ status: "ready", bullets: [{ text: "Raised the cap" }] });
    await tick(RECAP_DWELL_MS * 2);
    expect(asks).toEqual([]);
  });

  test("a row kept for an earlier point is not this visit's note", async () => {
    store.setState({ sessionRecaps: { [CONV]: { _id: CONV, conversation_id: CONV, ...ready, point: POINT - 500 } } });
    await render();
    expect(seen).toBeUndefined();
  });

  test("asks once, only after the session has been open for the dwell time", async () => {
    await answer(null);
    expect(seen).toBeNull();
    await tick(RECAP_DWELL_MS - 1);
    expect(asks).toEqual([]);
    await tick(1);
    expect(asks).toEqual([{ conversation_id: CONV, point: POINT }]);
    // Re-rendered, answered null again, and a long time on: still the one ask.
    await answer(null);
    await tick(RECAP_DWELL_MS * 5);
    expect(asks).toHaveLength(1);
  });

  test("a session closed before the dwell time asks for nothing", async () => {
    await answer(null);
    await tick(RECAP_DWELL_MS - 500);
    await React.act(async () => root.unmount());
    await tick(RECAP_DWELL_MS * 2);
    expect(asks).toEqual([]);
    root = createRoot(document.getElementById("root")!);
  });

  test("a folded tile feeds nothing and asks for nothing", async () => {
    enabled = false;
    await render();
    expect(feeds.at(-1)).toMatchObject({ key: "sessionRecaps", args: "skip" });
    await tick(RECAP_DWELL_MS * 3);
    expect(asks).toEqual([]);
    // Opened: the dwell time starts then.
    enabled = true;
    await answer(null);
    expect(feeds.at(-1).args).toEqual({ conversation_id: CONV, point: POINT });
    await tick(RECAP_DWELL_MS);
    expect(asks).toHaveLength(1);
  });

  test("a fresh note asks for nothing, a failed one is asked for again, and so is one that is out of date", async () => {
    await answer(ready);
    await tick(RECAP_DWELL_MS * 2);
    expect(asks).toEqual([]);

    await answer({ ...ready, status: "failed", bullets: [] });
    expect(seen).toMatchObject({ status: "failed" });
    await tick(RECAP_DWELL_MS);
    expect(asks).toHaveLength(1);

    // A failure is asked again once per reason, so a note that then goes stale asks too, and shows its old bullets meanwhile.
    await answer({ ...ready, stale: true });
    expect(seen).toMatchObject({ status: "ready", bullets: [{ text: "Raised the cap" }] });
    await tick(RECAP_DWELL_MS);
    expect(asks).toHaveLength(2);
  });

  test("a refused ask, an ask with nothing to write, and a failed request all read as a failed note, not a skeleton for good", async () => {
    for (const result of [async () => ({ error: "rate limited" }), async () => ({ error: "no access" }), async () => ({ error: "bad point" }), async () => ({ ok: true, empty: true }), async () => { throw new Error("offline"); }]) {
      asks.length = 0;
      askResult = result;
      store.setState({ sessionRecaps: {} });
      feed = { data: undefined };
      await React.act(async () => root.unmount());
      root = createRoot(document.getElementById("root")!);
      await answer(null);
      expect(seen).toBeNull();
      await tick(RECAP_DWELL_MS);
      expect(asks).toHaveLength(1);
      expect(seen).toMatchObject({ status: "failed", bullets: [], point: POINT });
    }
  });

  test("an accepted ask leaves the note loading until the server's row arrives", async () => {
    await answer(null);
    await tick(RECAP_DWELL_MS);
    expect(seen).toBeNull();
    await answer({ ...ready, status: "pending", bullets: [] });
    expect(seen).toMatchObject({ status: "pending" });
    await answer(ready);
    expect(seen).toMatchObject({ status: "ready" });
  });

  test("a feeder that failed (a backend without the function) reads as a failed note and asks nothing", async () => {
    feed = { data: undefined, error: new Error("Could not find public function") };
    await render();
    expect(seen).toMatchObject({ status: "failed", bullets: [] });
    await tick(RECAP_DWELL_MS * 2);
    expect(asks).toEqual([]);
  });

  test("a null answer drops the session's cached note and never paints it", async () => {
    store.setState({ sessionRecaps: { [CONV]: { _id: CONV, conversation_id: CONV, ...ready } } });
    await render();
    expect(seen).toMatchObject({ status: "ready" });
    // A null answer syncs nothing (the feeder's select gives no rows), so the cached row is still there until the hook drops it.
    feed = { data: null };
    await render();
    expect(seen).toBeNull();
    expect(dropped).toEqual([["sessionRecaps", [CONV]]]);
    expect(store.getState().sessionRecaps).toEqual({});
    // Nothing cached, nothing to drop: a second null answer drops nothing more.
    await render();
    expect(dropped).toHaveLength(1);
  });

  test("a failed rewrite keeps its old bullets in view, and a note being rewritten shows them too", async () => {
    await answer({ ...ready, status: "pending" });
    expect(seen).toMatchObject({ status: "pending", bullets: [{ text: "Raised the cap" }] });
    await answer({ ...ready, status: "failed" });
    expect(seen).toMatchObject({ status: "failed", bullets: [{ text: "Raised the cap" }] });
    // Still asked again (the server decides when), and nothing was dropped.
    await tick(RECAP_DWELL_MS);
    expect(asks).toHaveLength(1);
    expect(dropped).toEqual([]);
    // The retry refused (rate limited): the old note stays, not the empty failed placeholder.
    askResult = async () => ({ error: "rate limited" });
    store.setState({ sessionRecaps: {} });
    await React.act(async () => root.unmount());
    root = createRoot(document.getElementById("root")!);
    await answer({ ...ready, status: "failed" });
    await tick(RECAP_DWELL_MS);
    expect(asks).toHaveLength(2);
    expect(seen).toMatchObject({ status: "failed", bullets: [{ text: "Raised the cap" }] });
  });

  test("a second visit's point starts over: its own ask, its own wait", async () => {
    await answer(null);
    await tick(RECAP_DWELL_MS);
    expect(asks).toHaveLength(1);
    feed = { data: null };
    await React.act(async () => root.render(React.createElement(Probe, { point: POINT + 9000 })));
    await tick(RECAP_DWELL_MS);
    expect(asks.map((a) => a.point)).toEqual([POINT, POINT + 9000]);
  });
});
