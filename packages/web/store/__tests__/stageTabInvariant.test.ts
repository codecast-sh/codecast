import { beforeEach, describe, expect, it } from "bun:test";
import { useInboxStore, type AppTab } from "../inboxStore";
import { leavesOf, findLeaf, followSessionPane } from "../stageSplit";
import { healTabPaths } from "../../lib/tabRoutes";
import { declareViewNav } from "../viewNav";

// The stage-split contract at the STORE level: `tab.path` always mirrors the
// focused leaf's path (the invariant every consumer of a tab's path stands
// on), and a collapsing layout never leaves a tab sitting on the
// /conversation/<id> redirect route.

const tab = (over?: Partial<AppTab>): AppTab => ({
  id: "t1",
  title: "Tasks",
  path: "/tasks",
  createdAt: 0,
  ...over,
});

const state = () => useInboxStore.getState();
const activeTab = () => state().tabs.find((t) => t.id === state().activeTabId)!;
const leafPaths = () => leavesOf(activeTab().layout!).map((l) => l.path);

beforeEach(() => {
  useInboxStore.setState({ tabs: [tab()], activeTabId: "t1" } as any);
});

describe("stageInsertLeaf", () => {
  it("seeds a plain tab's first leaf from its path and focuses the newcomer", () => {
    const id = state().stageInsertLeaf("root", "right", "/docs");
    expect(id).toBeTruthy();
    expect(leafPaths()).toEqual(["/tasks", "/docs"]);
    expect(activeTab().focusedLeafId).toBe(id);
    expect(activeTab().path).toBe("/docs");
  });

  it("refuses a non-shell path", () => {
    expect(state().stageInsertLeaf("root", "right", "/login")).toBeNull();
    expect(activeTab().layout).toBeUndefined();
  });
});

describe("the tab.path / focused-leaf invariant", () => {
  it("updateTab({path}) flows into the focused leaf", () => {
    state().stageInsertLeaf("root", "right", "/docs");
    state().updateTab("t1", { path: "/plans" });
    const t = activeTab();
    expect(t.path).toBe("/plans");
    expect(findLeaf(t.layout!, t.focusedLeafId!)!.path).toBe("/plans");
    // The unfocused leaf is untouched.
    expect(leafPaths()).toEqual(["/tasks", "/plans"]);
  });

  it("stageFocusLeaf moves tab.path to the newly focused leaf", () => {
    state().stageInsertLeaf("root", "right", "/docs");
    const first = leavesOf(activeTab().layout!)[0];
    state().stageFocusLeaf(first.id);
    expect(activeTab().path).toBe("/tasks");
  });

  it("stageSetLeafPath on the focused leaf updates tab.path; on another leaf it does not", () => {
    state().stageInsertLeaf("root", "right", "/docs");
    const [first, second] = leavesOf(activeTab().layout!);
    state().stageSetLeafPath(first.id, "/plans");
    expect(activeTab().path).toBe("/docs");
    state().stageSetLeafPath(second.id, "/feed");
    expect(activeTab().path).toBe("/feed");
  });
});

describe("stageCloseLeaf", () => {
  it("closing the focused leaf drops focus to a survivor and re-syncs tab.path", () => {
    state().stageInsertLeaf("root", "right", "/docs");
    const focused = activeTab().focusedLeafId!;
    state().stageCloseLeaf(focused);
    const t = activeTab();
    expect(t.layout).toBeUndefined();
    expect(t.path).toBe("/tasks");
  });

  // ct-112453 (replay rp-39569): with /priorities and a conversation split,
  // the person opened Files from the conversation, then closed it. Focus and
  // the address went to /priorities, the first pane, instead of back to the
  // conversation they came from.
  it("closing the focused leaf returns focus to the pane the person came from, not the first", () => {
    useInboxStore.setState({ tabs: [tab({ path: "/priorities" })], activeTabId: "t1" } as any);
    const conv = state().stageInsertLeaf("root", "right", "/conversation/jx7abc00nvbf8jnk1234567890abcdef")!;
    const files = state().stageInsertLeaf({ leafId: conv }, "right", "/files")!;
    expect(activeTab().focusedLeafId).toBe(files);
    state().stageCloseLeaf(files);
    const t = activeTab();
    expect(leavesOf(t.layout!).length).toBe(2);
    expect(t.focusedLeafId).toBe(conv);
    expect(t.path).toBe("/conversation/jx7abc00nvbf8jnk1234567890abcdef");
  });

  it("focus A, B, C: closing C returns to B, then closing B returns to A", () => {
    useInboxStore.setState({ tabs: [tab({ path: "/priorities" })], activeTabId: "t1" } as any);
    const b = state().stageInsertLeaf("root", "right", "/docs")!;
    const c = state().stageInsertLeaf({ leafId: b }, "right", "/files")!;
    state().stageCloseLeaf(c);
    expect(activeTab().focusedLeafId).toBe(b);
    expect(activeTab().path).toBe("/docs");
    state().stageCloseLeaf(b);
    expect(activeTab().layout).toBeUndefined();
    expect(activeTab().path).toBe("/priorities");
  });

  it("four panes: focus walks back two steps, skipping the first pane in the tree", () => {
    const b = state().stageInsertLeaf("root", "right", "/docs")!;
    const c = state().stageInsertLeaf({ leafId: b }, "right", "/plans")!;
    const d = state().stageInsertLeaf({ leafId: c }, "bottom", "/files")!;
    state().stageCloseLeaf(d);
    expect(activeTab().focusedLeafId).toBe(c);
    state().stageCloseLeaf(c);
    expect(activeTab().focusedLeafId).toBe(b);
    expect(activeTab().path).toBe("/docs");
  });

  it("closing a pane you are not on leaves focus and the address where they are", () => {
    useInboxStore.setState({ tabs: [tab({ path: "/priorities" })], activeTabId: "t1" } as any);
    const b = state().stageInsertLeaf("root", "right", "/docs")!;
    const c = state().stageInsertLeaf({ leafId: b }, "right", "/files")!;
    const d = state().stageInsertLeaf({ leafId: c }, "bottom", "/plans")!;
    state().stageCloseLeaf(b);
    expect(activeTab().focusedLeafId).toBe(d);
    expect(activeTab().path).toBe("/plans");
    // B is gone, so closing D goes back past it to C.
    state().stageCloseLeaf(d);
    expect(activeTab().focusedLeafId).toBe(c);
    expect(activeTab().path).toBe("/files");
  });

  it("with no remembered pane on the stage, focus falls to the first pane", () => {
    const b = state().stageInsertLeaf("root", "right", "/docs")!;
    const c = state().stageInsertLeaf({ leafId: b }, "right", "/files")!;
    // A tab restored from before focus was remembered has no trail.
    useInboxStore.setState({ tabs: state().tabs.map((t) => ({ ...t, focusTrail: undefined })) } as any);
    state().stageCloseLeaf(c);
    const first = leavesOf(activeTab().layout!)[0];
    expect(activeTab().focusedLeafId).toBe(first.id);
    expect(activeTab().path).toBe("/tasks");
  });

  it("when every remembered pane has closed, focus falls to the first pane", () => {
    const b = state().stageInsertLeaf("root", "right", "/docs")!;
    const c = state().stageInsertLeaf({ leafId: b }, "right", "/files")!;
    // Trail names panes no longer on the stage (closed elsewhere, a layout swap).
    useInboxStore.setState({ tabs: state().tabs.map((t) => ({ ...t, focusTrail: ["gone1", "gone2"] })) } as any);
    state().stageCloseLeaf(c);
    const first = leavesOf(activeTab().layout!)[0];
    expect(activeTab().focusedLeafId).toBe(first.id);
    expect(activeTab().path).toBe("/tasks");
    expect(activeTab().focusTrail).toEqual([]);
  });

  it("a session picked from the inbox pane remembers the session pane it left", () => {
    const A = "jx7aaaa0nvbf8jnk1234567890abcdef";
    const Z = "jx7zzzz0nvbf8jnk1234567890abcdef";
    const inbox = state().stageInsertLeaf("root", "right", `/inbox?s=${A}`)!;
    const conv = state().stageInsertLeaf({ leafId: inbox }, "right", "/conversation/jx7bbbb0nvbf8jnk1234567890abcdef")!;
    // The inbox pane takes the newly picked session and the focus with it.
    useInboxStore.setState({ tabs: followSessionPane(state().tabs, "t1", Z, true) } as any);
    expect(activeTab().focusedLeafId).toBe(inbox);
    state().stageCloseLeaf(inbox);
    expect(activeTab().focusedLeafId).toBe(conv);
  });

  it("a tab collapsing onto a conversation leaf lands on the /inbox?s= spelling, never the redirect route", () => {
    state().stageInsertLeaf("root", "right", "/conversation/jx7abc00nvbf8jnk1234567890abcdef");
    const first = leavesOf(activeTab().layout!)[0];
    state().stageCloseLeaf(first.id);
    const t = activeTab();
    expect(t.layout).toBeUndefined();
    expect(t.path).toBe("/inbox?s=jx7abc00nvbf8jnk1234567890abcdef");
  });

  it("stageExpandLeaf applies the same spelling rule", () => {
    const id = state().stageInsertLeaf("root", "right", "/conversation/jx7abc00nvbf8jnk1234567890abcdef")!;
    state().stageExpandLeaf(id);
    expect(activeTab().path).toBe("/inbox?s=jx7abc00nvbf8jnk1234567890abcdef");
    expect(activeTab().layout).toBeUndefined();
  });

  // A desktop deep link or notification pushes /conversation/<id> into a plain
  // tab. Held verbatim, the stage renders it as a bare session pane, which only
  // reads rows already in the store: a teammate's session showed "This session
  // is no longer available" instead of loading through the inbox.
  it("a plain tab navigated to a conversation takes the /inbox?s= spelling", () => {
    state().updateTab("t1", { path: "/conversation/jx7abc00nvbf8jnk1234567890abcdef" });
    expect(activeTab().path).toBe("/inbox?s=jx7abc00nvbf8jnk1234567890abcdef");
    expect(activeTab().layout).toBeUndefined();
  });

  it("a split tab's focused leaf keeps the pane spelling", () => {
    state().stageInsertLeaf("root", "right", "/docs");
    state().updateTab("t1", { path: "/conversation/jx7abc00nvbf8jnk1234567890abcdef" });
    const t = activeTab();
    expect(findLeaf(t.layout!, t.focusedLeafId!)!.path).toBe("/conversation/jx7abc00nvbf8jnk1234567890abcdef");
  });
});

describe("the inbox tab's ?s= sync on a split stage", () => {
  it("selecting a session moves the focused inbox LEAF with tab.path, not tab.path alone", () => {
    declareViewNav("gesture");
    useInboxStore.setState({
      sessions: {
        sX: { _id: "sX", session_id: "s-x", updated_at: Date.now(), agent_type: "claude_code", message_count: 1, is_idle: true, has_pending: false },
      },
      currentSessionId: null,
      viewingDismissedId: null,
      tabs: [tab({ path: "/inbox", title: "Inbox" })],
      activeTabId: "t1",
    } as any);
    state().stageInsertLeaf("root", "right", "/docs");
    const inboxLeaf = leavesOf(activeTab().layout!)[0];
    state().stageFocusLeaf(inboxLeaf.id);
    state().setCurrentSession("sX");
    const t = activeTab();
    expect(t.path).toBe("/inbox?s=sX");
    // The chokepoint (withTabPath) must have carried the write into the leaf —
    // a raw tab.path write left the pane snapping back to the stale session.
    expect(findLeaf(t.layout!, inboxLeaf.id)!.path).toBe("/inbox?s=sX");
  });

  it("a peek at a stashed session (a fork chip's switch to a stashed branch) moves the focused inbox leaf too", () => {
    declareViewNav("gesture");
    const row = (id: string, extra: object = {}) => ({ _id: id, session_id: `s-${id}`, updated_at: Date.now(), agent_type: "codex", message_count: 1, is_idle: true, has_pending: false, ...extra });
    useInboxStore.setState({
      sessions: { root: row("root"), branch: row("branch", { forked_from: "root", inbox_stashed_at: Date.now() }) },
      currentSessionId: null,
      viewingDismissedId: null,
      tabs: [tab({ path: "/inbox", title: "Inbox" })],
      activeTabId: "t1",
    } as any);
    state().stageInsertLeaf("root", "right", "/docs");
    const inboxLeaf = leavesOf(activeTab().layout!)[0];
    state().stageFocusLeaf(inboxLeaf.id);
    state().setCurrentSession("root");
    state().navigateToSession("branch");
    expect(state().viewingDismissedId).toBe("branch");
    expect(state().currentSessionId).toBe("root");
    // The pane renders its leaf's ?s= once it loses focus: it must name the branch shown,
    // or the pane falls back to the origin and stops following the branch.
    expect(findLeaf(activeTab().layout!, inboxLeaf.id)!.path).toBe("/inbox?s=branch");
    // Leaving the peek hands the leaf back to the current session.
    state().clearSelection();
    expect(findLeaf(activeTab().layout!, inboxLeaf.id)!.path).toBe("/inbox?s=root");
  });
});

// A notification click opened from a focused pinned pane lands its session
// beside it as a bare session pane (/conversation/<id>). Every later
// navigation (the next notification, a deep link) moved the store and the
// URL but left that pane on its old session, because only an /inbox path
// followed the selection.
describe("a focused session pane follows navigation", () => {
  const A = "jx7aaaa0nvbf8jnk1234567890abcdef";
  const B = "jx7bbbb0nvbf8jnk1234567890abcdef";
  const C = "jx7cccc0nvbf8jnk1234567890abcdef";
  const X = "jx7xxxx0nvbf8jnk1234567890abcdef";
  const row = (id: string) => ({ _id: id, session_id: `s-${id}`, updated_at: Date.now(), agent_type: "claude_code", message_count: 1, is_idle: true, has_pending: false });
  const split = (sessionLeaf: { path: string; pinned?: boolean }, current = A) => {
    declareViewNav("gesture");
    useInboxStore.setState({
      sessions: { [A]: row(A), [B]: row(B), [X]: row(X) },
      currentSessionId: current,
      viewingDismissedId: null,
      pendingNavigateId: null,
      tabs: [tab({
        path: sessionLeaf.path,
        layout: { type: "split", id: "root", dir: "row", sizes: [25, 75], children: [
          { type: "leaf", id: "pri", path: "/priorities", pinned: true },
          { type: "leaf", id: "pane", ...sessionLeaf },
        ] },
        focusedLeafId: "pane",
      })],
      activeTabId: "t1",
    } as any);
  };
  const panePath = () => findLeaf(activeTab().layout!, "pane")!.path;

  it("a deep link to a cached session re-points the pane, keeping its spelling", () => {
    split({ path: `/conversation/${A}` });
    state().navigateToSession(B, "deeplink");
    expect(state().currentSessionId).toBe(B);
    expect(panePath()).toBe(`/conversation/${B}`);
    expect(activeTab().path).toBe(`/conversation/${B}`);
  });

  it("a deep link to a session the store lacks re-points the pane so the inbox loads it", () => {
    split({ path: `/conversation/${A}` });
    state().navigateToSession(C, "deeplink");
    expect(state().pendingNavigateId).toBe(C);
    expect(panePath()).toBe(`/inbox?s=${C}`);
  });

  it("a pinned session pane stays put", () => {
    split({ path: `/conversation/${A}`, pinned: true });
    state().navigateToSession(B, "deeplink");
    expect(panePath()).toBe(`/conversation/${A}`);
  });

  it("a deep link to a session another pane shows focuses that pane instead of doubling it", () => {
    split({ path: `/conversation/${A}` }, A);
    state().stageInsertLeaf({ leafId: "pane" }, "right", `/conversation/${B}`);
    const other = leavesOf(activeTab().layout!).find((l) => l.path === `/conversation/${B}`)!;
    state().stageFocusLeaf("pane");
    state().navigateToSession(B, "deeplink");
    expect(panePath()).toBe(`/conversation/${A}`);
    expect(activeTab().focusedLeafId).toBe(other.id);
    expect(activeTab().path).toBe(`/conversation/${B}`);
  });

  const twoPanes = (left: string, right: string, current: string) => {
    declareViewNav("gesture");
    useInboxStore.setState({
      sessions: { [A]: row(A), [B]: row(B), [X]: row(X) },
      currentSessionId: current,
      viewingDismissedId: null,
      pendingNavigateId: null,
      tabs: [tab({
        path: right,
        layout: { type: "split", id: "root", dir: "row", sizes: [50, 50], children: [
          { type: "leaf", id: "left", path: left },
          { type: "leaf", id: "pane", path: right },
        ] },
        focusedLeafId: "pane",
      })],
      activeTabId: "t1",
    } as any);
  };
  const leftPath = () => findLeaf(activeTab().layout!, "left")!.path;

  // An inbox leaf draws the current session, so it is where a link shows.
  it("beside the inbox, a deep link focuses the inbox and the pane keeps its session", () => {
    for (const target of [A, C]) {
      twoPanes(`/inbox?s=${X}`, `/conversation/${B}`, X);
      state().navigateToSession(target, "deeplink");
      expect(panePath()).toBe(`/conversation/${B}`);
      expect(leftPath()).toBe(`/inbox?s=${target}`);
      expect(activeTab().focusedLeafId).toBe("left");
      expect(activeTab().path).toBe(`/inbox?s=${target}`);
    }
    expect(state().pendingNavigateId).toBe(C);
  });

  it("an anchored pane follows, and an anchored pane showing the target is found", () => {
    twoPanes(`/conversation/${A}`, `/conversation/${B}#msg-m1`, B);
    state().navigateToSession(A, "deeplink");
    expect(activeTab().focusedLeafId).toBe("left");
    expect(panePath()).toBe(`/conversation/${B}#msg-m1`);
    twoPanes(`/conversation/${A}#msg-m1`, `/conversation/${B}`, B);
    state().navigateToSession(A, "deeplink");
    expect(activeTab().focusedLeafId).toBe("left");
    expect(panePath()).toBe(`/conversation/${B}`);
  });

  // A pane usually opens without moving the selection (drag, open beside), so
  // the selection can be another session while the pane shows its own.
  it("closing a session or clearing the selection leaves the pane alone", () => {
    for (const act of [() => state().closeSession(B), () => state().closeSession(A), () => state().clearSelection()]) {
      split({ path: `/conversation/${A}` }, X);
      act();
      expect(panePath()).toBe(`/conversation/${A}`);
    }
  });
});

describe("healTabPaths layouts", () => {
  it("drops a malformed layout but keeps the tab's plain path", () => {
    const healed = healTabPaths([
      tab({ layout: { type: "split", id: "x", dir: "row", children: [], sizes: [] } as any, focusedLeafId: "nope" }),
    ]);
    expect(healed[0].layout).toBeUndefined();
    expect(healed[0].focusedLeafId).toBeUndefined();
    expect(healed[0].path).toBe("/tasks");
  });

  it("re-syncs the focused leaf to tab.path when an old client rewrote path alone", () => {
    state().stageInsertLeaf("root", "right", "/docs");
    const withLayout = activeTab();
    // An older client rewrote path without touching the layout:
    const stale = { ...withLayout, path: "/feed" };
    const healed = healTabPaths([stale]);
    const focused = findLeaf(healed[0].layout as any, healed[0].focusedLeafId as string)!;
    expect(focused.path).toBe("/feed");
  });

  it("is a no-op (same array identity) for healthy tabs", () => {
    state().stageInsertLeaf("root", "right", "/docs");
    const tabs = [activeTab()];
    expect(healTabPaths(tabs)).toBe(tabs);
  });
});
