// The tile and the session's recap hook mounted together, over a faked
// transport (the feeder's answer and the request mutation): the whole path a
// person takes through a folded tile. A folded tile whose note was never asked
// has no pulse and a header that unfolds it, and that press is what asks.
// Run: bun test components/conversation/RecapTile.session.mount.test.tsx
import { afterAll, afterEach, beforeEach, describe, expect, jest, mock, test } from "bun:test";
import { realInboxStore, restoreInboxStoreAfterAll } from "../__tests__/mockInboxStore";
import { closeDomWindow } from "../../test-helpers/domGlobals";
restoreInboxStoreAfterAll();

const { JSDOM } = await import("jsdom");
const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "https://local.codecast.sh", pretendToBeVisual: true });
for (const key of ["window", "document", "navigator", "HTMLElement", "HTMLButtonElement", "Element", "Node", "Event", "MouseEvent", "getComputedStyle"]) {
  Object.defineProperty(globalThis, key, { value: (dom.window as any)[key], configurable: true, writable: true });
}
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
afterAll(() => closeDomWindow(dom));

const React = await import("react");
const { create } = await import("zustand");
const store = create<any>((set) => ({
  sessionRecaps: {},
  clientState: { ui: {} },
  sessionDecisions: {},
  sessions: {},
  teams: [{ _id: "t1", features: { session_recap: true } }],
  conversations: {},
  questionResolutions: {},
  currentUser: { _id: "me" },
  updateClientUI: (partial: Record<string, unknown>) => set((s: any) => ({ clientState: { ...s.clientState, ui: { ...s.clientState.ui, ...partial } } })),
  dropRows: (key: string, ids: string[]) => set((s: any) => ({ [key]: Object.fromEntries(Object.entries(s[key]).filter(([id]) => !ids.includes(id))) })),
}));
mock.module("../../store/inboxStore", () => ({ ...realInboxStore, useInboxStore: store }));

let feed: { data: any } = { data: undefined };
let select: ((answer: any) => any) | undefined;
const realSync = { ...(await import("../../hooks/useSyncCollection")) };
mock.module("../../hooks/useSyncCollection", () => ({
  ...realSync,
  useSyncCollection: (_key: string, _query: unknown, args: any, opts?: { select?: (answer: any) => any }) => {
    select = opts?.select;
    const live = args !== "skip";
    return { ready: live && feed.data !== undefined, error: undefined, refused: live && feed.data === null, retry: () => {}, data: live ? feed.data : undefined };
  },
}));
const asks: any[] = [];
const realConvex = await import("convex/react");
mock.module("convex/react", () => ({ ...realConvex, useMutation: () => (args: any) => { asks.push(args); return Promise.resolve({ ok: true }); } }));
mock.module("../../hooks/useDecisionAnswer", () => ({ useDecisionAnswer: () => ({ question: "", options: [], answer: () => {}, held: () => undefined, isPermissionCard: false, isInfraDialog: false }) }));
mock.module("../../lib/openSessionAtMessage", () => ({ openSessionAtMessage: () => {}, isOnThreadRoute: () => true }));
const { RECAP_DWELL_MS } = await import("../../hooks/useRecap");
const { useRecapSession } = await import("../../hooks/useRecapSession");
const { resetRecapAsks } = await import("../../lib/recapAsk");
const { RecapTile } = await import("./RecapTile");
const { createRoot } = await import("react-dom/client");

const CONV = "k97cxdv2nqef5wfm26jvrxf6fd84a30y";
const POINT = 1_000;
const visit = { until: POINT, surface: "web", new_count: 34, more: false };
const bullets = [{ group: "did", text: "Raised the retry cap to 8", message_id: "m1", at: 5, line: 2 }];
const note = (status: string, extra: Record<string, unknown> = {}) => ({ status, mode: "messages", bullets: [], point: POINT, stale: false, ...extra });

/** What a session screen mounts: the hook that feeds and asks, and the tile row under the stopped-here rule. */
let rerender = () => {};
function Session() {
  // The feeder re-renders its host when the server answers.
  const [, bump] = React.useState(0);
  rerender = () => bump((n) => n + 1);
  useRecapSession(CONV, visit, true);
  return React.createElement(RecapTile, { conversationId: CONV, visit });
}
let root: ReturnType<typeof createRoot>;
const container = () => document.getElementById("root")!;
const mountSession = () => React.act(async () => { root = createRoot(container()); root.render(React.createElement(Session)); });
const unmountSession = () => React.act(async () => root.unmount());
const tick = (ms: number) => React.act(async () => { jest.advanceTimersByTime(ms); for (let i = 0; i < 20; i++) await Promise.resolve(); });
/** The server answers: the live answer, and as the feeder's select shapes it, the store row. */
const answer = (data: any) => React.act(async () => {
  feed = { data };
  const rows = select?.(data);
  store.setState({ sessionRecaps: rows ? Object.fromEntries(rows.map((r: any) => [r._id, r])) : {} });
  rerender();
});
const tile = () => container().querySelector("[data-recap-tile]");
const header = () => tile()!.firstElementChild as HTMLElement;
const status = () => container().querySelector("[data-recap-status]")?.getAttribute("data-recap-status") ?? null;
const click = (el: Element) => React.act(async () => { el.dispatchEvent(new (dom.window as any).MouseEvent("click", { bubbles: true })); });

beforeEach(() => {
  jest.useFakeTimers();
  feed = { data: undefined };
  asks.length = 0;
  resetRecapAsks();
  store.setState({ sessionRecaps: {}, conversations: { [CONV]: { _id: CONV, team_id: "t1" } }, clientState: { ui: { recap_folded: { [CONV]: true } } } });
});
afterEach(async () => {
  await unmountSession();
  jest.useRealTimers();
});

describe("a folded tile can be opened again", () => {
  test("fold, a new visit, a press: one ask, the note lands, a press, the body", async () => {
    // A new visit: the person folded the tile earlier, and the server holds no note for this one.
    await mountSession();
    await answer(null);
    await tick(RECAP_DWELL_MS * 2);
    // Folded asks nothing: the tile is a line that says nothing, with no pulse, and its header is a button.
    expect(asks).toEqual([]);
    expect(tile()).not.toBeNull();
    expect(status()).toBeNull();
    expect(container().querySelector("[data-recap-loading]")).toBeNull();
    expect(header().tagName).toBe("BUTTON");
    expect(header().getAttribute("aria-expanded")).toBe("false");

    // The press unfolds it, and that asks, once, at once (the wait has passed).
    await click(header());
    await tick(0);
    expect(store.getState().clientState.ui.recap_folded).toEqual({});
    expect(asks).toEqual([{ conversation_id: CONV, point: POINT }]);
    // The ask is on its way: the open tile says it is writing, with the pulse.
    await answer(note("pending"));
    expect(status()).toBe("writing");
    expect(container().querySelector("[data-recap-loading]")).not.toBeNull();

    // The note lands: the line says so, the body is not drawn under the reader, and a press takes it.
    await answer(note("ready", { bullets }));
    expect(status()).toBe("ready");
    expect(container().textContent).not.toContain("Raised the retry cap to 8");
    expect(container().querySelector("[data-recap-loading]")).toBeNull();
    await click(header());
    expect(container().textContent).toContain("Raised the retry cap to 8");
    expect(header().getAttribute("aria-expanded")).toBe("true");
    expect(asks).toHaveLength(1);
  });

  test("a row that never settles ends on the server's own expiry: the pulse stops and the line says so", async () => {
    store.setState({ clientState: { ui: {} } });
    await mountSession();
    await answer(null);
    await tick(RECAP_DWELL_MS + 1);
    expect(asks).toHaveLength(1);
    await answer(note("pending"));
    expect(status()).toBe("writing");
    await answer(note("failed"));
    expect(status()).toBe("failed");
    expect(container().querySelector("[data-recap-loading]")).toBeNull();
    expect(tile()!.querySelector("button")).toBeNull();
  });

  test("a tile folded again while its note is pending keeps asking nothing more", async () => {
    store.setState({ clientState: { ui: {} } });
    await mountSession();
    await answer(null);
    await tick(RECAP_DWELL_MS + 1);
    await answer(note("pending"));
    await act_fold();
    await tick(RECAP_DWELL_MS * 3);
    expect(asks).toHaveLength(1);
  });
});

const act_fold = () => React.act(async () => store.setState({ clientState: { ui: { recap_folded: { [CONV]: true } } } }));

describe("a reader who loses access to the session", () => {
  const denied = { status: "failed", mode: null, bullets: [], point: POINT, stale: false, denied: true };
  const withNote = (folded: boolean) => {
    const row = { _id: CONV, conversation_id: CONV, ...note("ready", { bullets }) };
    store.setState({ sessionRecaps: { [CONV]: row }, clientState: { ui: folded ? { recap_folded: { [CONV]: true } } : {} } });
  };

  test("an open tile that drew the bullets draws none of them once the server says denied", async () => {
    withNote(false);
    await mountSession();
    await answer(note("ready", { bullets }));
    expect(container().textContent).toContain("Raised the retry cap to 8");
    await answer(denied);
    expect(container().textContent).not.toContain("Raised the retry cap to 8");
    expect(tile()).toBeNull();
    expect(asks).toEqual([]);
  });

  test("a folded tile that drew them opens on nothing: no tile, so no press can show bullets the reader never saw", async () => {
    withNote(true);
    await mountSession();
    await answer(note("ready", { bullets }));
    expect(tile()).not.toBeNull();
    await answer(denied);
    expect(tile()).toBeNull();
    expect(container().textContent).not.toContain("Raised the retry cap to 8");
  });

  test("no note yet for the visit is not lost access: the drawn bullets stay", async () => {
    withNote(false);
    await mountSession();
    await answer(note("ready", { bullets }));
    await answer(null);
    expect(container().textContent).toContain("Raised the retry cap to 8");
  });

  test("access back: the note is announced, and a press draws it", async () => {
    withNote(false);
    await mountSession();
    await answer(note("ready", { bullets }));
    await answer(denied);
    await answer(note("ready", { bullets }));
    expect(status()).toBe("ready");
    expect(container().textContent).not.toContain("Raised the retry cap to 8");
    await click(header());
    expect(container().textContent).toContain("Raised the retry cap to 8");
  });
});
