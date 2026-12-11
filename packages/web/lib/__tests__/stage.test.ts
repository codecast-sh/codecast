import { replaceGlobals } from "../../test-helpers/globals";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { useInboxStore, type AppTab } from "../../store/inboxStore";
import { besideLeafId, leavesOf, seedLeafId } from "../../store/stageSplit";
import { besideLabel, nextFromSessionPane, openBeside, openLinkInSessionPane, openBrowserPane, openSessionInSessionPane, paneSessionId, performStageDrop, sessionPaneLeaf, sessionPanePath, stageLeafSession, stageNavigateLeaf, stageRenderLayout } from "../stage";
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

// Option-click ("open beside", reused): one stable target pane per tab, and
// the pane the click happened in does not move — no focus change, no path
// change, no URL rewrite.
describe("openBeside — the reused Option-click target", () => {
  it("opens one target pane, unfocused, and leaves the origin's focus and path alone", () => {
    expect(openBeside("/docs", { reuse: true })).toBe(true);
    const t = activeTab();
    expect(leavesOf(t.layout).map((l) => [l.id, l.path])).toEqual([
      [seedLeafId("t1"), "/tasks"],
      [besideLeafId("t1"), "/docs"],
    ]);
    expect(t.focusedLeafId).toBe(seedLeafId("t1"));
    expect(t.path).toBe("/tasks");
  });

  it("re-points the same pane on every later click instead of opening another", () => {
    openBeside("/docs", { reuse: true });
    openBeside("/plans", { reuse: true });
    openBeside("/feed", { reuse: true });
    const t = activeTab();
    expect(leavesOf(t.layout).map((l) => [l.id, l.path])).toEqual([
      [seedLeafId("t1"), "/tasks"],
      [besideLeafId("t1"), "/feed"],
    ]);
    expect(t.focusedLeafId).toBe(seedLeafId("t1"));
    expect(t.path).toBe("/tasks");
  });

  it("a conversation already beside moves to the message instead of opening twice", () => {
    const id = "jx78ksdh85pw088a1d2ce6ndgx83z42a";
    expect(openBeside(sessionPanePath(id))).toBe(true);
    expect(openBeside(sessionPanePath(id, "m9"))).toBe(true);
    const paths = leavesOf(activeTab().layout!).map((l) => l.path);
    expect(paths).toEqual(["/tasks", `/conversation/${id}#msg-m9`]);
  });

  it("a path already on stage opens nothing and moves nothing", () => {
    state().stageInsertLeaf("root", "right", "/docs");
    const before = activeTab();
    expect(openBeside("/docs", { reuse: true })).toBe(true);
    expect(activeTab()).toBe(before);
    expect(openBeside("/tasks", { reuse: true })).toBe(true);
    expect(activeTab()).toBe(before);
  });

  it("on a two-pane stage re-points the other pane, focus staying where the click was", () => {
    // Priorities beside a session: a task Option-clicked in priorities
    // replaces the session rather than opening a third pane.
    state().stageInsertLeaf("root", "right", "/conversation/jx78fqbv9gb9kkj14ehq4fhcx98hqhjf");
    const [left] = leavesOf(activeTab().layout!);
    state().stageFocusLeaf(left.id);
    expect(besideLabel()).toBe("Open in other pane");
    expect(openBeside("/tasks/ct-1", { reuse: true })).toBe(true);
    const t = activeTab();
    expect(leavesOf(t.layout).map((l) => l.path)).toEqual(["/tasks", "/tasks/ct-1"]);
    expect(t.focusedLeafId).toBe(left.id);
    expect(t.path).toBe("/tasks");
  });

  it("targets whichever pane the click was not in, the beside pane included", () => {
    openBeside("/docs", { reuse: true });
    state().stageFocusLeaf(besideLeafId("t1"));
    expect(openBeside("/plans", { reuse: true })).toBe(true);
    expect(leavesOf(activeTab().layout).map((l) => l.path)).toEqual(["/plans", "/docs"]);
    expect(activeTab().focusedLeafId).toBe(besideLeafId("t1"));
  });

  it("from a codecast page framed in a browser pane, replaces the pane beside the frame", () => {
    // The frame focuses its own leaf before it splits (FrameBackend): a click
    // inside an iframe never reaches the cell's pointer-down focus.
    const browser = "/browser?u=http%3A%2F%2Flocalhost%3A3200%2Ftasks";
    useInboxStore.setState({ tabs: [tab({ path: "/priorities" })], activeTabId: "t1" } as any);
    state().stageInsertLeaf("root", "right", browser);
    expect(openBeside("/tasks/ct-1", { reuse: true })).toBe(true);
    expect(leavesOf(activeTab().layout).map((l) => l.path)).toEqual(["/tasks/ct-1", browser]);
  });

  it("is called Open beside when it would add a pane", () => {
    expect(besideLabel()).toBe("Open beside");
    state().stageInsertLeaf("root", "right", "/docs");
    state().stageInsertLeaf("root", "right", "/plans");
    expect(besideLabel()).toBe("Open beside");
  });

  it("the ordinary open beside still adds and focuses a fresh pane", () => {
    openBeside("/docs");
    openBeside("/plans");
    const t = activeTab();
    expect(leavesOf(t.layout).map((l) => l.path)).toEqual(["/tasks", "/docs", "/plans"]);
    expect(t.path).toBe("/plans");
  });
});

describe("openSessionInSessionPane", () => {
  // A conversation pane is pinned to its own id and never reads the store's
  // current session, so the rail moving that pointer changed nothing on screen.
  // And focus alone was the wrong signal for which pane takes a session: one
  // click into a priorities pane beside a conversation made Ctrl+J/K dead and
  // put the pane picker in front of every session opened from the rail.
  const A = "jx78fqbv9gb9kkj14ehq4fhcx98hqhjf";
  const B = "jx7ct5p3n0j464man0t1fvqtrh8j2hra";
  let restoreLocation: () => void;
  beforeAll(() => {
    restoreLocation = replaceGlobals({
      window: {
        innerWidth: 1400,
        location: { pathname: `/conversation/${A}`, search: "" },
        history: { pushState: () => {}, replaceState: () => {} },
      },
    });
  });
  afterAll(() => restoreLocation());

  const split = (left: string, right: string, ...more: string[]) => {
    useInboxStore.setState({ tabs: [tab({ path: left })], activeTabId: "t1" } as any);
    state().stageInsertLeaf("root", "right", right);
    for (const p of more) state().stageInsertLeaf("root", "right", p);
  };
  const paths = () => leavesOf(activeTab().layout!).map((l) => l.path);
  const focusPane = (i: number) => state().stageFocusLeaf(leavesOf(activeTab().layout!)[i].id);
  const focusedIndex = () => leavesOf(activeTab().layout!).findIndex((l) => l.id === activeTab().focusedLeafId);

  it("re-points the focused conversation pane and leaves the other pane alone", () => {
    split(`/inbox?s=${A}`, `/conversation/${A}`);
    expect(openSessionInSessionPane(B)).toBe(true);
    expect(paths()).toEqual([`/inbox?s=${A}`, `/conversation/${B}`]);
    expect(activeTab().path).toBe(`/conversation/${B}`);
  });

  it("focuses a pane already showing the session instead of doubling it", () => {
    split(`/conversation/${B}`, `/conversation/${A}`);
    expect(openSessionInSessionPane(B)).toBe(true);
    expect(paths()).toEqual([`/conversation/${B}`, `/conversation/${A}`]);
    expect(focusedIndex()).toBe(0);
  });

  it("keeps focus on a focused inbox pane, which follows the store pointer itself", () => {
    split(`/conversation/${A}`, `/inbox?s=${A}`);
    expect(openSessionInSessionPane(B)).toBe(true);
    expect(paths()).toEqual([`/conversation/${A}`, `/inbox?s=${A}`]);
    expect(focusedIndex()).toBe(1);
  });

  it("keeps focus on a focused inbox even onto the session a pinned pane beside it shows", () => {
    // Jumping to the pinned pane handed it the next Ctrl+J, which re-pointed it.
    const X = "jx7aaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    split(`/inbox?s=${X}`, `/conversation/${A}`);
    focusPane(0);
    expect(openSessionInSessionPane(A)).toBe(true);
    expect(paths()).toEqual([`/inbox?s=${X}`, `/conversation/${A}`]);
    expect(focusedIndex()).toBe(0);
    expect(sessionPaneLeaf()?.path).toBe(`/inbox?s=${X}`);
  });

  it("opens in the conversation pane beside a focused priorities pane, and focuses it", () => {
    split("/priorities", `/conversation/${A}`);
    focusPane(0);
    expect(sessionPaneLeaf()?.path).toBe(`/conversation/${A}`);
    expect(openSessionInSessionPane(B)).toBe(true);
    expect(paths()).toEqual(["/priorities", `/conversation/${B}`]);
    expect(focusedIndex()).toBe(1);
    expect(activeTab().path).toBe(`/conversation/${B}`);
  });

  it("focuses the inbox pane beside a focused priorities pane, naming the new session first", () => {
    // The inbox re-asserts its ?s= on the store when it gains focus: a stale
    // one snapped the view back to the session it showed before.
    split("/priorities", `/inbox?s=${A}`);
    focusPane(0);
    expect(openSessionInSessionPane(B)).toBe(true);
    expect(paths()).toEqual(["/priorities", `/inbox?s=${B}`]);
    expect(focusedIndex()).toBe(1);
    expect(activeTab().path).toBe(`/inbox?s=${B}`);
  });

  it("leaves the choice to the person when two panes could take it", () => {
    split("/priorities", `/conversation/${A}`, `/conversation/${B}`);
    focusPane(0);
    expect(sessionPaneLeaf()).toBeNull();
    expect(openSessionInSessionPane("jx7aaaaaaaaaaaaaaaaaaaaaaaaaaaaa")).toBe(false);
    expect(paths()).toEqual(["/priorities", `/conversation/${A}`, `/conversation/${B}`]);
    expect(focusedIndex()).toBe(0);
  });

  it("does nothing on an unsplit tab", () => {
    useInboxStore.setState({ tabs: [tab({ path: `/conversation/${A}` })], activeTabId: "t1" } as any);
    expect(sessionPaneLeaf()).toBeNull();
    expect(openSessionInSessionPane(B)).toBe(false);
    expect(activeTab().path).toBe(`/conversation/${A}`);
  });

  it("a session link in the priorities pane opens in the session pane, keeping priorities in place", () => {
    split("/priorities", `/conversation/${A}`);
    focusPane(0);
    stageNavigateLeaf(leavesOf(activeTab().layout!)[0].id, `/conversation/${B}`, "push");
    expect(paths()).toEqual(["/priorities", `/conversation/${B}`]);
    expect(focusedIndex()).toBe(1);
  });

  it("a page's own replace to a session stays in its pane", () => {
    split("/priorities", `/conversation/${A}`);
    focusPane(0);
    stageNavigateLeaf(leavesOf(activeTab().layout!)[0].id, `/conversation/${B}`, "replace");
    expect(paths()).toEqual([`/conversation/${B}`, `/conversation/${A}`]);
  });

  describe("nextFromSessionPane", () => {
    const C = "jx7ccccccccccccccccccccccccccccc";
    const realOrder = state().visualOrder;
    const order = (ids: string[]) => useInboxStore.setState({ visualOrder: () => ids.map((_id) => ({ _id })) } as any);
    afterAll(() => useInboxStore.setState({ visualOrder: realOrder } as any));

    it("steps from the session the conversation pane shows, not the store's pointer", () => {
      split("/priorities", `/conversation/${B}`);
      focusPane(0);
      useInboxStore.setState({ currentSessionId: C } as any);
      order([A, B, C]);
      expect(nextFromSessionPane(1)).toBe(C);
      expect(nextFromSessionPane(-1)).toBe(A);
    });

    it("is null at either end, so the pane stays put", () => {
      split("/priorities", `/conversation/${C}`);
      order([A, B, C]);
      expect(nextFromSessionPane(1)).toBeNull();
      split("/priorities", `/conversation/${A}`);
      expect(nextFromSessionPane(-1)).toBeNull();
    });

    it("leaves an inbox pane, or a session not in the list, to the pointer", () => {
      order([A, B, C]);
      split("/priorities", `/inbox?s=${B}`);
      focusPane(0);
      expect(nextFromSessionPane(1)).toBeUndefined();
      split("/priorities", "/conversation/jx7aaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
      expect(nextFromSessionPane(1)).toBeUndefined();
    });
  });

  describe("decisions", () => {
    const D = "/decisions/sd-12";

    it("a decision link from priorities opens in the session pane, keeping priorities", () => {
      split("/priorities", `/conversation/${A}`);
      focusPane(0);
      stageNavigateLeaf(leavesOf(activeTab().layout!)[0].id, D, "push");
      expect(paths()).toEqual(["/priorities", D]);
      expect(focusedIndex()).toBe(1);
      expect(activeTab().path).toBe(D);
    });

    it("the rail's decision link (no pane named) takes the same route", () => {
      split("/priorities", `/conversation/${A}`);
      focusPane(0);
      expect(openLinkInSessionPane(D)).toBe(true);
      expect(paths()).toEqual(["/priorities", D]);
    });

    it("a pane showing a decision is the session pane: the next session re-points it", () => {
      split("/priorities", D);
      focusPane(0);
      expect(sessionPaneLeaf()?.path).toBe(D);
      useInboxStore.getState().navigateToSession(B);
      expect(openSessionInSessionPane(B)).toBe(true);
      expect(paths()).toEqual(["/priorities", `/conversation/${B}`]);
      expect(focusedIndex()).toBe(1);
    });

    it("a decision beside a conversation makes two session panes: the person chooses", () => {
      split("/priorities", `/conversation/${A}`, D);
      focusPane(0);
      expect(sessionPaneLeaf()).toBeNull();
      expect(openLinkInSessionPane("/decisions/sd-13")).toBe(false);
    });

    it("the decision queue and stacks are not decisions", () => {
      split("/priorities", `/conversation/${A}`);
      focusPane(0);
      expect(openLinkInSessionPane("/decisions")).toBe(false);
      expect(openLinkInSessionPane("/decisions/stacks/st-3")).toBe(false);
      expect(paths()).toEqual(["/priorities", `/conversation/${A}`]);
    });
  });

  it("a session link with no session pane beside it navigates its own pane", () => {
    split("/priorities", "/tasks");
    focusPane(0);
    stageNavigateLeaf(leavesOf(activeTab().layout!)[0].id, `/conversation/${B}`, "push");
    expect(paths()[0]).toBe(`/conversation/${B}`);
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
    // Rachel opened /conversation/<id>?share=<token> while signed in and saw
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
