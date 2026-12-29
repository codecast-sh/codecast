import { replaceGlobals } from "../../test-helpers/globals";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { useInboxStore, type AppTab } from "../../store/inboxStore";
import { leavesOf, seedLeafId } from "../../store/stageSplit";
import { nextInPinnedStage, openBeside, startPaneUseRecorder, openBrowserPane, openInPinnedStage, openSessionInPinnedStage, paneSessionId, performStageDrop, pinnedStageTarget, requestStagePlacement, sessionPanePath, stageFocus, stageLeafSession, stageNavigateLeaf, stageClose, stageRenderLayout } from "../stage";
import { navigateHere, openIn } from "../openIntent";
import { parseBrowserRoute } from "../browserPane";

// performStageDrop is the one entry point every drag source funnels into;
// these pin the branch behaviors that silently corrupt the arrangement when
// they regress (see the center-move ordering trap fixed alongside these).

const tab = (over?: Partial<AppTab>): AppTab => ({
  id: "t1",
  title: "A",
  path: "/tasks",
  createdAt: 0,
  ...over,
});

const state = () => useInboxStore.getState();
const activeTab = () => state().tabs.find((t) => t.id === state().activeTabId)!;

// syncUrl and the width gate read window; bun has no DOM.
let restoreWindow: () => void;
beforeAll(() => {
  restoreWindow = replaceGlobals({ window: { innerWidth: 1400 } });
});
afterAll(() => {
  restoreWindow();
});

beforeEach(() => {
  useInboxStore.setState({ tabs: [tab()], activeTabId: "t1" } as any);
});

describe("performStageDrop — center", () => {
  it("a center MOVE re-points the target before the source dissolves (2 panes collapse onto the moved content)", () => {
    state().stageInsertLeaf("root", "right", "/docs");
    const [a, b] = leavesOf(activeTab().layout!); // a=/tasks, b=/docs
    const ok = performStageDrop(
      { kind: "center", leafId: a.id },
      { path: "/docs", from: { kind: "leaf", leafId: b.id } },
    );
    expect(ok).toBe(true);
    const t = activeTab();
    // Two panes merged into one showing the moved content — not the stale target.
    expect(t.layout).toBeUndefined();
    expect(t.path).toBe("/docs");
  });

  it("dropping a pane on its own center is a no-op", () => {
    state().stageInsertLeaf("root", "right", "/docs");
    const before = activeTab().layout;
    const [a] = leavesOf(before!);
    const ok = performStageDrop(
      { kind: "center", leafId: a.id },
      { path: "/tasks", from: { kind: "leaf", leafId: a.id } },
    );
    expect(ok).toBe(false);
    expect(activeTab().layout).toBe(before);
  });
});

describe("performStageDrop — dragged-in tabs", () => {
  it("a background tab dissolves into the pane it becomes", () => {
    useInboxStore.setState({
      tabs: [tab(), tab({ id: "t2", path: "/docs", title: "B" })],
      activeTabId: "t1",
    } as any);
    const seed = performStageDrop(
      { kind: "edge", leafId: "anything", edge: "right" },
      { path: "/docs", from: { kind: "tab", tabId: "t2" } },
    );
    expect(seed).toBe(true);
    const s = state();
    expect(s.tabs.map((t) => t.id)).toEqual(["t1"]);
    expect(leavesOf(s.tabs[0].layout!).map((l) => l.path)).toEqual(["/tasks", "/docs"]);
  });

  it("dragging the ACTIVE tab into its own stage duplicates the view and keeps the tab", () => {
    const ok = performStageDrop(
      { kind: "edge", leafId: "anything", edge: "right" },
      { path: "/tasks", from: { kind: "tab", tabId: "t1" } },
    );
    expect(ok).toBe(true);
    const s = state();
    expect(s.tabs.map((t) => t.id)).toEqual(["t1"]);
    expect(leavesOf(s.tabs[0].layout!).map((l) => l.path)).toEqual(["/tasks", "/tasks"]);
  });
});

describe("performStageDrop — rearrange (edge/root moves)", () => {
  it("a 2-pane edge move swaps positions without respelling or remounting the stationary pane", () => {
    state().stageInsertLeaf("root", "right", "/conversation/bbb");
    useInboxStore.setState({
      tabs: [{ ...activeTab(), layout: undefined, focusedLeafId: undefined, path: "/x" }],
    } as any);
    // Rebuild as two conversation panes to hit the collapse-respell trap.
    useInboxStore.setState({ tabs: [tab({ path: "/conversation/aaa" })], activeTabId: "t1" } as any);
    state().stageInsertLeaf("root", "right", "/conversation/bbb");
    const [a, b] = leavesOf(activeTab().layout!);
    const ok = performStageDrop(
      { kind: "edge", leafId: a.id, edge: "left" },
      { path: "/conversation/bbb", from: { kind: "leaf", leafId: b.id } },
    );
    expect(ok).toBe(true);
    const t = activeTab();
    // Both panes survive with their spellings intact; the stationary pane
    // keeps its IDENTITY (no sl_seed_* remount), the moved pane keeps its id.
    expect(leavesOf(t.layout!).map((l) => l.path)).toEqual(["/conversation/bbb", "/conversation/aaa"]);
    expect(leavesOf(t.layout!).map((l) => l.id)).toEqual([b.id, a.id]);
    expect(t.focusedLeafId).toBe(b.id);
  });

  it("a move at the 4-pane cap rearranges instead of being refused", () => {
    state().stageInsertLeaf("root", "right", "/docs");
    let t = activeTab();
    state().stageInsertLeaf({ leafId: leavesOf(t.layout!)[0].id }, "bottom", "/plans");
    t = activeTab();
    state().stageInsertLeaf({ leafId: leavesOf(t.layout!)[2].id }, "bottom", "/feed");
    t = activeTab();
    expect(leavesOf(t.layout!)).toHaveLength(4);
    const [first, , , last] = leavesOf(t.layout!);
    const ok = performStageDrop(
      { kind: "edge", leafId: first.id, edge: "top" },
      { path: last.path, from: { kind: "leaf", leafId: last.id } },
    );
    expect(ok).toBe(true);
    // Still four panes, all four routes still present — nothing was discarded.
    const paths = leavesOf(activeTab().layout!).map((l) => l.path).sort();
    expect(paths).toEqual(["/docs", "/feed", "/plans", "/tasks"]);
    expect(leavesOf(activeTab().layout!)).toHaveLength(4);
  });

  it("dropping a pane on its own edge is a no-op", () => {
    state().stageInsertLeaf("root", "right", "/docs");
    const before = activeTab().layout;
    const [a] = leavesOf(before!);
    const ok = performStageDrop(
      { kind: "edge", leafId: a.id, edge: "left" },
      { path: "/tasks", from: { kind: "leaf", leafId: a.id } },
    );
    expect(ok).toBe(false);
    expect(activeTab().layout).toBe(before);
  });
});

describe("split-tab path invariants under shell writers", () => {
  it("closeTab's promoted-survivor rewrite skips split tabs (their focused conversation leaf is legitimate)", () => {
    useInboxStore.setState({
      tabs: [tab({ id: "t9", path: "/feed", title: "F" }), tab()],
      activeTabId: "t9",
    } as any);
    state().switchTab("t1");
    state().stageInsertLeaf("root", "right", "/conversation/abc");
    useInboxStore.setState({ activeTabId: "t9" } as any);
    state().closeTab("t9");
    const t = state().tabs[0];
    // The promoted split tab keeps /conversation/<id> mirrored with its
    // focused leaf; the plain-tab heal must not have respelled it.
    expect(t.path).toBe("/conversation/abc");
    expect(leavesOf(t.layout!).map((l) => l.path)).toContain("/conversation/abc");
  });

  it("openTab never seats a tab on the /conversation redirect route", () => {
    const id = state().openTab({ path: "/conversation/jx7xyz00nvbf8jnk1234567890abcdef", title: "S", makeActive: false });
    const opened = state().tabs.find((t) => t.id === id)!;
    expect(opened.path).toBe("/inbox?s=jx7xyz00nvbf8jnk1234567890abcdef");
  });

  it("a tab opened on a short id stays on the route until its resolver redirects", () => {
    const id = state().openTab({ path: "/conversation/jx7etg8", title: "S", makeActive: false });
    expect(state().tabs.find((t) => t.id === id)!.path).toBe("/conversation/jx7etg8");
  });
});

describe("performStageDrop — dedupe", () => {
  it("an edge drop of a path already on stage focuses the existing pane instead of doubling it", () => {
    state().stageInsertLeaf("root", "right", "/docs");
    const layoutBefore = activeTab().layout;
    const [a] = leavesOf(layoutBefore!);
    const ok = performStageDrop({ kind: "edge", leafId: a.id, edge: "bottom" }, { path: "/docs" });
    expect(ok).toBe(true);
    const t = activeTab();
    expect(leavesOf(t.layout!)).toHaveLength(2);
    expect(t.path).toBe("/docs");
    expect(t.focusedLeafId).toBe(leavesOf(t.layout!)[1].id);
  });
});

describe("openBrowserPane", () => {
  const source = { kind: "url", url: "http://localhost:8765/" } as const;

  // This is the one gesture that can fall back to moving the TAB, and
  // tabNavigate reads the live URL — the shared fake window has none.
  let restoreLocation: () => void;
  beforeAll(() => {
    restoreLocation = replaceGlobals({
      window: {
        innerWidth: 1400,
        location: { pathname: "/tasks", search: "" },
        history: { pushState: () => {}, replaceState: () => {} },
      },
    });
  });
  afterAll(() => restoreLocation());

  it("opens the page beside what is already on stage", () => {
    expect(openBrowserPane(source)).toBe(true);
    const leaves = leavesOf(activeTab().layout!);
    expect(leaves.map((l) => l.path.split("?")[0])).toEqual(["/tasks", "/browser"]);
    // The URL rides the path, which is what makes the pane survive a reload.
    expect(parseBrowserRoute(leaves[1].path)).toEqual({ kind: "url", url: source.url });
  });

  it("beside:false navigates the tab to the page instead", () => {
    expect(openBrowserPane(source, { beside: false })).toBe(false);
    const t = activeTab();
    expect(t.layout).toBeUndefined();
    expect(parseBrowserRoute(t.path)).toEqual({ kind: "url", url: source.url });
  });

  it("carries the native choice into the path", () => {
    openBrowserPane(source, { beside: false, native: true });
    expect(activeTab().path).toContain("native=1");
  });

  it("at the four-pane cap the tab navigates, and it says it did not open beside", () => {
    state().stageInsertLeaf("root", "right", "/docs");
    state().stageInsertLeaf("root", "right", "/plans");
    state().stageInsertLeaf("root", "right", "/feed");
    expect(leavesOf(activeTab().layout!)).toHaveLength(4);
    expect(openBrowserPane(source)).toBe(false);
    // Still four panes — and the tab moved to the page, so nothing is lost.
    expect(leavesOf(activeTab().layout!)).toHaveLength(4);
    expect(parseBrowserRoute(activeTab().path)).toEqual({ kind: "url", url: source.url });
  });
});

describe("openBeside", () => {
  it("a conversation already beside moves to the message instead of opening twice", () => {
    const id = "jx78ksdh85pw088a1d2ce6ndgx83z42a";
    expect(openBeside(sessionPanePath(id))).toBe(true);
    expect(openBeside(sessionPanePath(id, "m9"))).toBe(true);
    const paths = leavesOf(activeTab().layout!).map((l) => l.path);
    expect(paths).toEqual(["/tasks", `/conversation/${id}#msg-m9`]);
  });

  it("adds and focuses a fresh pane each time", () => {
    openBeside("/docs");
    openBeside("/plans");
    const t = activeTab();
    expect(leavesOf(t.layout).map((l) => l.path)).toEqual(["/tasks", "/docs", "/plans"]);
    expect(t.path).toBe("/plans");
  });
});

// A pinned pane stays put: what is opened goes to the pane you are in, or,
// when that one is pinned, to the unpinned pane used last (a new pane when
// every pane is pinned). Nothing pinned changes nothing.
describe("pinned panes", () => {
  const A = "jx78fqbv9gb9kkj14ehq4fhcx98hqhjf";
  const B = "jx7ct5p3n0j464man0t1fvqtrh8j2hra";
  let restoreLocation: () => void;
  let stopRecorder: () => void;
  beforeAll(() => {
    stopRecorder = startPaneUseRecorder();
    restoreLocation = replaceGlobals({
      window: {
        innerWidth: 1400,
        location: { pathname: `/conversation/${A}`, search: "" },
        history: { pushState: () => {}, replaceState: () => {} },
      },
    });
  });
  afterAll(() => { restoreLocation(); stopRecorder(); });
  beforeEach(() => useInboxStore.setState({ stagePick: null } as any));

  const split = (left: string, right: string, ...more: string[]) => {
    useInboxStore.setState({ tabs: [tab({ path: left })], activeTabId: "t1" } as any);
    state().stageInsertLeaf("root", "right", right);
    for (const p of more) state().stageInsertLeaf("root", "right", p);
  };
  const leaves = () => leavesOf(activeTab().layout!);
  const paths = () => leaves().map((l) => l.path);
  const focusPane = (i: number) => stageFocus(leaves()[i].id);
  const pin = (i: number) => state().stageSetLeafPinned(leaves()[i].id, true);
  const focusedIndex = () => leaves().findIndex((l) => l.id === activeTab().focusedLeafId);
  const follow = (i: number, path: string) => stageNavigateLeaf(leaves()[i].id, path, "push");

  describe("with nothing pinned, the stage behaves as it always has", () => {
    it("a link opens in the pane it was clicked in", () => {
      split("/priorities", `/conversation/${A}`);
      focusPane(0);
      expect(pinnedStageTarget()).toBeNull();
      follow(0, "/tasks/ct-1");
      expect(paths()).toEqual(["/tasks/ct-1", `/conversation/${A}`]);
    });

    it("a click from outside the stage asks with the pane picker", () => {
      split("/priorities", `/conversation/${A}`);
      expect(requestStagePlacement(sessionPanePath(B))).toBe(true);
      expect(state().stagePick?.path).toBe(sessionPanePath(B));
      expect(openSessionInPinnedStage(B)).toBe(false);
    });
  });

  it("a link in a pinned pane opens beside it, focus following, the pin kept", () => {
    split("/priorities", `/conversation/${A}`);
    pin(0);
    focusPane(0);
    follow(0, "/tasks/ct-1");
    expect(paths()).toEqual(["/priorities", "/tasks/ct-1"]);
    expect(focusedIndex()).toBe(1);
    expect(activeTab().path).toBe("/tasks/ct-1");
    expect(leaves()[0].pinned).toBe(true);
  });

  it("decisions, sessions and anything else follow the same rule", () => {
    split("/priorities", `/conversation/${A}`);
    pin(0);
    focusPane(0);
    // The rail's links name no pane: they leave from the focused one.
    expect(openInPinnedStage("/decisions/sd-12")).toBe(true);
    expect(paths()).toEqual(["/priorities", "/decisions/sd-12"]);
    focusPane(0);
    follow(0, `/conversation/${B}`);
    expect(paths()).toEqual(["/priorities", `/conversation/${B}`]);
  });

  it("changes within the pinned pane's own page stay there", () => {
    split("/priorities", `/conversation/${A}`);
    pin(0);
    focusPane(0);
    follow(0, "/priorities?hide=team");
    expect(paths()).toEqual(["/priorities?hide=team", `/conversation/${A}`]);
    expect(leaves()[0].pinned).toBe(true);
    stageNavigateLeaf(leaves()[0].id, "/tasks/ct-9", "replace");
    expect(paths()[0]).toBe("/tasks/ct-9");
  });

  it("an unpinned pane navigates itself", () => {
    split("/priorities", "/tasks");
    pin(0);
    focusPane(1);
    expect(openInPinnedStage("/plans/pl-1")).toBe(false);
    follow(1, "/plans/pl-1");
    expect(paths()).toEqual(["/priorities", "/plans/pl-1"]);
  });

  it("with two unpinned panes, the one used last takes it", () => {
    split("/priorities", "/tasks", "/docs");
    pin(0);
    focusPane(2);
    focusPane(0);
    follow(0, "/plans/pl-1");
    expect(paths()).toEqual(["/priorities", "/tasks", "/plans/pl-1"]);
    focusPane(1);
    focusPane(0);
    follow(0, "/plans/pl-2");
    expect(paths()).toEqual(["/priorities", "/plans/pl-2", "/plans/pl-1"]);
  });

  it("a pane that opened by itself counts as used", () => {
    split("/priorities", "/tasks");
    pin(0);
    focusPane(1);
    openBeside("/docs");
    focusPane(0);
    follow(0, "/plans/pl-1");
    expect(paths()).toEqual(["/priorities", "/tasks", "/plans/pl-1"]);
  });

  it("the link menu's Open from a pinned pane goes beside it too", () => {
    split("/priorities", "/tasks");
    pin(0);
    focusPane(0);
    navigateHere("/plans/pl-1");
    expect(paths()).toEqual(["/priorities", "/plans/pl-1"]);
  });

  it("an inbox pane holds no pin: it shows the session every open moves", () => {
    split(`/inbox?s=${A}`, "/tasks");
    pin(0);
    focusPane(0);
    expect(pinnedStageTarget()).toBeNull();
    follow(0, "/plans/pl-1");
    expect(paths()).toEqual(["/plans/pl-1", "/tasks"]);
  });

  it("a session link opened beside a pin lands as the conversation itself", () => {
    split("/priorities", "/tasks");
    pin(0);
    pin(1);
    focusPane(0);
    follow(0, `/inbox?s=${B}`);
    expect(paths()).toEqual(["/priorities", "/tasks", `/conversation/${B}`]);
  });

  it("with every pane pinned, a new pane opens", () => {
    split("/priorities", "/tasks");
    pin(0);
    pin(1);
    focusPane(0);
    expect(pinnedStageTarget()).toBe("new");
    follow(0, "/plans/pl-1");
    expect(paths()).toEqual(["/priorities", "/tasks", "/plans/pl-1"]);
    expect(focusedIndex()).toBe(2);
  });

  it("a click from outside the stage goes beside the pin, no picker", () => {
    split("/priorities", `/conversation/${A}`);
    pin(0);
    focusPane(0);
    expect(requestStagePlacement("/tasks")).toBe(true);
    expect(state().stagePick).toBeNull();
    expect(paths()).toEqual(["/priorities", "/tasks"]);
  });

  describe("sessions", () => {
    it("re-point the pane beside the pin and focus it", () => {
      split("/priorities", `/conversation/${A}`);
      pin(0);
      focusPane(0);
      expect(openSessionInPinnedStage(B)).toBe(true);
      expect(paths()).toEqual(["/priorities", `/conversation/${B}`]);
      expect(focusedIndex()).toBe(1);
    });

    it("focus a pane already showing the session instead of doubling it", () => {
      split("/priorities", "/tasks", `/conversation/${B}`);
      pin(0);
      focusPane(1);
      focusPane(0);
      expect(openSessionInPinnedStage(B)).toBe(true);
      expect(paths()).toEqual(["/priorities", "/tasks", `/conversation/${B}`]);
      expect(focusedIndex()).toBe(2);
    });

    it("name the new session on an inbox pane before it gains focus", () => {
      // The inbox re-asserts its ?s= on the store when it gains focus: a stale
      // one snapped the view back to the session it showed before.
      split("/priorities", `/inbox?s=${A}`);
      pin(0);
      focusPane(0);
      expect(openSessionInPinnedStage(B)).toBe(true);
      expect(paths()).toEqual(["/priorities", `/inbox?s=${B}`]);
      expect(focusedIndex()).toBe(1);
    });
  });

  describe("nextInPinnedStage", () => {
    const C = "jx7ccccccccccccccccccccccccccccc";
    const realOrder = state().visualOrder;
    const order = (ids: string[]) => useInboxStore.setState({ visualOrder: () => ids.map((_id) => ({ _id })) } as any);
    afterAll(() => useInboxStore.setState({ visualOrder: realOrder } as any));

    it("steps from the session the pane beside the pin shows, not the store's pointer", () => {
      split("/priorities", `/conversation/${B}`);
      pin(0);
      focusPane(0);
      useInboxStore.setState({ currentSessionId: C } as any);
      order([A, B, C]);
      expect(nextInPinnedStage(1)).toBe(C);
      expect(nextInPinnedStage(-1)).toBe(A);
      split("/priorities", `/conversation/${C}`);
      pin(0);
      expect(nextInPinnedStage(1)).toBeNull();
    });

    it("leaves nothing pinned, or a pane showing no conversation, to the pointer", () => {
      order([A, B, C]);
      split("/priorities", `/conversation/${B}`);
      expect(nextInPinnedStage(1)).toBeUndefined();
      split("/priorities", "/tasks");
      pin(0);
      expect(nextInPinnedStage(1)).toBeUndefined();
    });
  });

  it("a Shift-click on a full stage acts as a plain click: beside the pin", async () => {
    split("/priorities", "/tasks", "/docs", "/plans");
    pin(0);
    focusPane(2);
    focusPane(0);
    openIn("split", "/plans/pl-7");
    await Promise.resolve();
    expect(paths()).toEqual(["/priorities", "/tasks", "/plans/pl-7", "/plans"]);
  });
});

describe("stageRenderLayout", () => {
  it("renders a plain tab as the leaf its first split will keep", () => {
    const plain = stageRenderLayout(activeTab(), false);
    expect(plain).toEqual({ type: "leaf", id: seedLeafId("t1"), path: "/tasks" });
    state().stageInsertLeaf("root", "right", "/docs", { focus: false });
    const split = stageRenderLayout(activeTab(), false);
    expect(leavesOf(split)[0]).toEqual(plain);
    expect(leavesOf(split)[1].path).toBe("/docs");
  });

  it("a narrow stage renders the focused leaf alone, under its own id", () => {
    state().stageInsertLeaf("root", "right", "/docs");
    const t = activeTab();
    expect(stageRenderLayout(t, true)).toEqual(leavesOf(t.layout)[1]);
    expect(stageRenderLayout(t, true).path).toBe("/docs");
  });
});

describe("paneSessionId", () => {
  const id = "jx78ksdh85pw088a1d2ce6ndgx83z42a";
  it("a bare /conversation/<id> is the pane spelling", () => {
    expect(paneSessionId(`/conversation/${id}`)).toBe(id);
  });
  it("a share link carries its token in the query: the conversation page must present and redeem it, not a bare pane", () => {
    // A person opened /conversation/<id>?share=<token> while signed in and saw
    // "This session is no longer available": the stage rendered a SessionPane
    // for the id, dropping the token, and getConversation denied the id-only
    // read (no redemption was ever recorded because ConversationPageClient
    // never mounted).
    expect(paneSessionId(`/conversation/${id}?share=d20fc511-7b8d-4efc-b482-c62d2f32b76e`)).toBeNull();
    expect(paneSessionId(`/conversation/${id}?highlight=foo`)).toBeNull();
  });
  it("a message hash is the reveal band's business, not a pane match", () => {
    expect(paneSessionId(`/conversation/${id}#msg-abc`)).toBeNull();
  });
  it("a short id or a session UUID is a page entry: only the route's resolver can find the row", () => {
    // SessionPane reads its id as a Convex id; handed a short id it showed
    // "no longer available" for a session the viewer could open.
    expect(paneSessionId("/conversation/jx7etg8")).toBeNull();
    expect(paneSessionId("/conversation/3f2c9a1e-7b1d-4c55-9a0e-1c2d3e4f5a6b")).toBeNull();
  });
});

describe("stageLeafSession", () => {
  const id = "jx78ksdh85pw088a1d2ce6ndgx83z42a";
  it("a leaf at a message is that conversation, opened at the message", () => {
    expect(sessionPanePath(id, "m1")).toBe(`/conversation/${id}#msg-m1`);
    expect(stageLeafSession(sessionPanePath(id, "m1"))).toEqual({ sessionId: id, messageId: "m1" });
    expect(stageLeafSession(sessionPanePath(id))).toEqual({ sessionId: id, messageId: undefined });
  });
  it("keeps share links and short ids page entries", () => {
    expect(stageLeafSession(`/conversation/${id}?share=t#msg-m1`)).toBeNull();
    expect(stageLeafSession("/conversation/jx7etg8#msg-m1")).toBeNull();
  });
});

// ct-97961 (replay rp-15795, 2:22): closing the Files pane beside an inbox on
// a conversation took the address bar /files → /inbox?s=<id> → /conversation/<id>.
// The bar goes straight to the conversation's own URL, in one write.
describe("stageClose — the address bar lands on the surviving conversation", () => {
  const SESSION = "b0000000000000000000000000000000";
  const writes: string[] = [];
  const loc = { pathname: "/files", search: "?path=notes" };
  let restoreLocation: () => void;
  beforeAll(() => {
    const write = (kind: string) => (_s: unknown, _t: string, url: string) => {
      writes.push(`${kind} ${url}`);
      const [pathname, search = ""] = url.split("?");
      loc.pathname = pathname;
      loc.search = search ? `?${search}` : "";
    };
    restoreLocation = replaceGlobals({
      window: { innerWidth: 1400, location: loc, history: { pushState: write("push"), replaceState: write("replace") } },
    });
  });
  afterAll(() => restoreLocation());

  it("writes /conversation/<id> once, never the /inbox?s= spelling", () => {
    useInboxStore.setState({ tabs: [tab({ path: `/inbox?s=${SESSION}` })], activeTabId: "t1" } as any);
    state().stageInsertLeaf("root", "right", "/files?path=notes");
    const files = leavesOf(activeTab().layout!).find((l) => l.path.startsWith("/files"))!;
    state().stageFocusLeaf(files.id);
    writes.length = 0;
    stageClose(files.id);
    expect(activeTab().path).toBe(`/inbox?s=${SESSION}`);
    expect(writes).toEqual([`replace /conversation/${SESSION}`]);
  });
});
