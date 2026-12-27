import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  createWorkspace,
  showPane,
  hidePane,
  setPresentation,
  setSize,
  SESSION_LIST_PANE,
  TERMINAL_PANE,
  type Pane,
  type WorkspaceState,
} from "../workspace";
import {
  captureWorkbench,
  applyWorkbench,
  chipFilterOf,
  matchesWorkbench,
  resolveWorkbenchFilter,
  captureViews,
  captureStage,
  WORKBENCH_VIEW_KEYS,
  type WorkbenchFilter,
} from "../workbench";
import { useInboxStore, type BucketItem, type InboxSession } from "../inboxStore";
import { _resetViewNavForTests, declareViewNav } from "../viewNav";
import { switchToWorkbench } from "../../lib/workbenchSwitch";

const convo = (ref: string): Pane => ({ kind: "conversation", ref });
const comments = (ref: string): Pane => ({ kind: "comments", ref });

/** A lived-in arrangement: rail open, companion pinned, terminal up. */
function workedIn(): WorkspaceState {
  let ws = createWorkspace();
  ws = setPresentation(ws, "nav", "collapsed");
  ws = showPane(ws, "context", SESSION_LIST_PANE);
  ws = setSize(ws, "context", 31);
  ws = showPane(ws, "secondary", convo("a"), { presentation: "split" });
  ws = setSize(ws, "secondary", 44);
  ws = showPane(ws, "dock", TERMINAL_PANE);
  ws = setSize(ws, "dock", 260);
  return ws;
}

describe("capture", () => {
  it("records every slot's occupant, presentation and size", () => {
    const snap = captureWorkbench(workedIn(), { zen: false, path: "/tasks" });
    expect(snap.slots.nav).toEqual({ pane: "empty", presentation: "collapsed", size: undefined });
    expect(snap.slots.context).toEqual({ pane: "sessionList", presentation: "split", size: 31 });
    // A conversation is a subject: the snapshot records THAT something subject-
    // shaped sat there, never which one.
    expect(snap.slots.secondary!.pane).toBe("subject");
    expect(snap.slots.secondary!.size).toBe(44);
    expect(snap.slots.dock).toEqual({ pane: "terminal", presentation: "split", size: 260 });
    expect(snap.path).toBe("/tasks");
  });

  it("records comments as restorable, not as a subject", () => {
    let ws = createWorkspace();
    ws = showPane(ws, "context", comments("c1"));
    const snap = captureWorkbench(ws);
    expect(snap.slots.context!.pane).toBe("comments");
  });
});

describe("apply", () => {
  it("restores the whole chrome atomically", () => {
    // Wreck the layout relative to the snapshot, then switch back.
    const snap = captureWorkbench(workedIn());
    let ws = createWorkspace();
    ws = showPane(ws, "context", comments("zzz"));
    ws = setPresentation(ws, "nav", "split");
    ws = applyWorkbench(ws, snap, { conversationId: "zzz" });
    expect(ws.nav.presentation).toBe("collapsed");
    expect(ws.context.pane).toEqual(SESSION_LIST_PANE);
    expect(ws.context.size).toBe(31);
    expect(ws.dock.pane).toEqual(TERMINAL_PANE);
    expect(ws.dock.size).toBe(260);
  });

  it("clears sticky dismissals — applying a workbench outranks any earlier ✕", () => {
    const snap = captureWorkbench(workedIn());
    let ws = createWorkspace();
    ws = showPane(ws, "context", SESSION_LIST_PANE);
    ws = hidePane(ws, "context", { remember: true });
    ws = applyWorkbench(ws, snap);
    expect(ws.context.pane).toEqual(SESSION_LIST_PANE);
    expect(ws.context.userClosed).toBeNull();
  });

  it("leaves the secondary slot alone — its one use (the board's drill-in) is the board's, not an arrangement", () => {
    const snap = captureWorkbench(workedIn()); // old save: secondary subject, split, 44
    let ws = createWorkspace();
    ws = showPane(ws, "secondary", convo("live"), { presentation: "overlay" });
    ws = applyWorkbench(ws, snap);
    // Applying an old snapshot that pinned a companion must not strand a pane
    // in a slot nothing renders any more: the live overlay is untouched.
    expect(ws.secondary.pane).toEqual(convo("live"));
    expect(ws.secondary.presentation).toBe("overlay");
    const bare = applyWorkbench(createWorkspace(), snap);
    expect(bare.secondary.pane).toBeNull();
    expect(bare.secondary.presentation).toBe("overlay");
  });

  it("re-derives comments from the conversation you are on", () => {
    let ws = createWorkspace();
    ws = showPane(ws, "context", comments("old"));
    const snap = captureWorkbench(ws);
    const applied = applyWorkbench(createWorkspace(), snap, { conversationId: "new" });
    expect(applied.context.pane).toEqual(comments("new"));
    // No conversation on screen → nothing to show, slot stays empty.
    const nowhere = applyWorkbench(createWorkspace(), snap, {});
    expect(nowhere.context.pane).toBeNull();
  });

  it("never opens a terminal on a device that cannot host one", () => {
    const snap = captureWorkbench(workedIn());
    const ws = applyWorkbench(createWorkspace(), snap, { allowTerminal: false });
    expect(ws.dock.pane).toBeNull();
  });

  it("keeps the current size when the snapshot has none for a slot", () => {
    let ws = createWorkspace();
    ws = setSize(ws, "dock", 300);
    const snap = captureWorkbench(createWorkspace()); // no dock size recorded
    ws = applyWorkbench(ws, snap);
    expect(ws.dock.size).toBe(300);
  });

  it("primary always keeps the page — the route owns the stage", () => {
    const snap = captureWorkbench(workedIn());
    const ws = applyWorkbench(createWorkspace(), snap);
    expect(ws.primary.pane).toEqual({ kind: "page" });
  });
});

describe("matching (the active highlight)", () => {
  it("a freshly applied workbench matches — save then switch back is stable", () => {
    const snap = captureWorkbench(workedIn());
    const ws = applyWorkbench(createWorkspace(), snap, { conversationId: "c" });
    expect(matchesWorkbench(ws, snap)).toBe(true);
  });

  it("hand-closing a rail the workbench opened deselects it", () => {
    const snap = captureWorkbench(workedIn());
    let ws = applyWorkbench(createWorkspace(), snap);
    ws = hidePane(ws, "context", { remember: true });
    expect(matchesWorkbench(ws, snap)).toBe(false);
  });

  it("a drag-resize or a different subject does not deselect", () => {
    const snap = captureWorkbench(workedIn()); // secondary: subject
    let ws = applyWorkbench(createWorkspace(), snap);
    ws = setSize(ws, "secondary", 55);
    ws = showPane(ws, "secondary", convo("other"), { presentation: "split" });
    expect(matchesWorkbench(ws, snap)).toBe(true);
  });

  it("zen is part of the arrangement", () => {
    const snap = captureWorkbench(workedIn(), { zen: false });
    const ws = applyWorkbench(createWorkspace(), snap);
    expect(matchesWorkbench(ws, snap, { zen: true })).toBe(false);
  });

  it("a workbench that could not materialize its subject still matches", () => {
    let base = createWorkspace();
    base = showPane(base, "context", comments("c1"));
    const snap = captureWorkbench(base);
    const ws = applyWorkbench(createWorkspace(), snap, {}); // no conversation
    expect(ws.context.pane).toBeNull();
    expect(matchesWorkbench(ws, snap)).toBe(true);
  });

  it("hand-closing an excusable pane IS drift — that's what update surfaces", () => {
    const snap = captureWorkbench(workedIn()); // dock: terminal
    let ws = applyWorkbench(createWorkspace(), snap, { conversationId: "c" });
    expect(matchesWorkbench(ws, snap)).toBe(true);
    ws = hidePane(ws, "dock", { remember: true });
    expect(matchesWorkbench(ws, snap)).toBe(false);
  });

  it("capture names every slot — switching must be total", () => {
    const snap = captureWorkbench(createWorkspace());
    for (const id of ["nav", "list", "primary", "secondary", "context", "dock"] as const) {
      expect(snap.slots[id]).toBeDefined();
    }
  });
});

// -- The chip filter ---------------------------------------------------------
// A layout carries the session panel's one filter chip too: triaging a single
// label is a different activity from triaging everything.

const bucketMap = (entries: Record<string, string>) =>
  Object.fromEntries(Object.entries(entries).map(([id, name]) => [id, { name }]));

describe("capturing the chip", () => {
  it("records the live bucket by id AND name — a shared layout resolves either way", () => {
    const filter = chipFilterOf({
      activeBucketFilter: "b1",
      bucketFilterExclude: true,
      buckets: bucketMap({ b1: "triage" }),
    });
    expect(filter).toEqual({ labels: [{ id: "b1", name: "triage", exclude: true }] });
    expect(captureWorkbench(createWorkspace(), { filter }).filter).toEqual(filter);
  });

  it("records a project chip with its path, and nothing at all when no chip is up", () => {
    expect(chipFilterOf({ activeProjectFilter: "web", activeProjectPath: "/x/web" })).toEqual({
      projects: [{ id: "web", path: "/x/web", exclude: false }],
    });
    expect(chipFilterOf({})).toBeUndefined();
    expect(captureWorkbench(createWorkspace()).filter).toBeUndefined();
  });

  it("records every ⇧-added term on both axes, each with its polarity", () => {
    const filter = chipFilterOf({
      activeBucketFilter: "b1",
      extraBucketFilters: [{ id: "b2", exclude: true }],
      activeProjectFilter: "ws:team",
      projectFilterExclude: false,
      extraProjectFilters: [{ id: "mc:laptop", path: null, exclude: true }],
      buckets: bucketMap({ b1: "triage", b2: "parked" }),
    });
    expect(filter).toEqual({
      labels: [{ id: "b1", name: "triage", exclude: false }, { id: "b2", name: "parked", exclude: true }],
      projects: [{ id: "ws:team", path: null, exclude: false }, { id: "mc:laptop", path: null, exclude: true }],
    });
  });
});

describe("resolving a snapshot's chip against the applier's own labels", () => {
  const buckets = bucketMap({ mine: "triage" });

  it("uses the id when this user has that label", () => {
    const f: WorkbenchFilter = { labels: [{ id: "mine", name: "triage", exclude: true }] };
    expect(resolveWorkbenchFilter(f, buckets)).toEqual({ labels: [{ id: "mine", exclude: true }], projects: [] });
  });

  it("falls back to the name when the id belongs to whoever shared the layout", () => {
    const f: WorkbenchFilter = { labels: [{ id: "theirs", name: "triage", exclude: false }] };
    expect(resolveWorkbenchFilter(f, buckets).labels).toEqual([{ id: "mine", exclude: false }]);
  });

  it("drops a label neither key resolves — filtering by one you don't have would empty the panel", () => {
    const f: WorkbenchFilter = { labels: [{ id: "theirs", name: "shipping", exclude: true }, { id: "mine", name: "triage", exclude: false }] };
    expect(resolveWorkbenchFilter(f, buckets)).toEqual({ labels: [{ id: "mine", exclude: false }], projects: [] });
  });

  it("no filter is no filter", () => {
    expect(resolveWorkbenchFilter(undefined, buckets)).toEqual({ labels: [], projects: [] });
  });

  it("reads a save from before the lists: its one head term, the bucket winning", () => {
    expect(resolveWorkbenchFilter({ bucket: { id: "theirs", name: "triage" }, exclude: true }, buckets)).toEqual({ labels: [{ id: "mine", exclude: true }], projects: [] });
    expect(resolveWorkbenchFilter({ project: { name: "web", path: "/x/web" } }, buckets)).toEqual({ labels: [], projects: [{ id: "web", path: "/x/web", exclude: false }] });
  });
});

describe("matching the chip (the active highlight)", () => {
  const buckets = bucketMap({ mine: "triage" });
  const snap = captureWorkbench(createWorkspace(), { filter: { labels: [{ id: "mine", name: "triage", exclude: false }] } });
  const noFilter = captureWorkbench(createWorkspace());

  it("a snapshot with no filter matches only while no chip is live", () => {
    expect(matchesWorkbench(createWorkspace(), noFilter, { buckets })).toBe(true);
    const live = chipFilterOf({ activeBucketFilter: "mine", buckets });
    expect(matchesWorkbench(createWorkspace(), noFilter, { buckets, filter: live })).toBe(false);
  });

  it("the same label through a teammate's id still matches — resolution runs on both sides", () => {
    const shared = captureWorkbench(createWorkspace(), { filter: { labels: [{ id: "theirs", name: "triage", exclude: false }] } });
    const live = chipFilterOf({ activeBucketFilter: "mine", buckets });
    expect(matchesWorkbench(createWorkspace(), shared, { buckets, filter: live })).toBe(true);
  });

  it("a different label, a project instead, or a flip to exclude is all drift", () => {
    const live = (f: Parameters<typeof chipFilterOf>[0]) => chipFilterOf({ ...f, buckets });
    expect(matchesWorkbench(createWorkspace(), snap, { buckets, filter: live({ activeBucketFilter: "mine" }) })).toBe(true);
    expect(matchesWorkbench(createWorkspace(), snap, { buckets, filter: live({ activeBucketFilter: "other" }) })).toBe(false);
    expect(matchesWorkbench(createWorkspace(), snap, { buckets, filter: live({ activeProjectFilter: "web" }) })).toBe(false);
    expect(matchesWorkbench(createWorkspace(), snap, { buckets, filter: live({ activeBucketFilter: "mine", bucketFilterExclude: true }) })).toBe(false);
    expect(matchesWorkbench(createWorkspace(), snap, { buckets, filter: live({ activeBucketFilter: "mine", activeProjectFilter: "web" }) })).toBe(false);
  });

  it("a ⇧-added term the layout lacks is drift too", () => {
    const both = captureWorkbench(createWorkspace(), { filter: chipFilterOf({ activeBucketFilter: "mine", activeProjectFilter: "web", buckets }) });
    const live = (extra: Parameters<typeof chipFilterOf>[0]) => chipFilterOf({ activeBucketFilter: "mine", activeProjectFilter: "web", ...extra, buckets });
    expect(matchesWorkbench(createWorkspace(), both, { buckets, filter: live({}) })).toBe(true);
    expect(matchesWorkbench(createWorkspace(), both, { buckets, filter: live({ extraProjectFilters: [{ id: "mc:laptop", path: null, exclude: true }] }) })).toBe(false);
  });

  it("an identical arrangement still drifts when the chip is gone", () => {
    // Panes and zen match exactly; only the chip differs, and that is enough.
    expect(matchesWorkbench(applyWorkbench(createWorkspace(), snap), snap, { buckets })).toBe(false);
  });
});

// -- Applying the chip (store action) ----------------------------------------

const session = (id: string, extra: Partial<InboxSession> = {}): InboxSession => ({
  _id: id,
  session_id: `session-${id}`,
  // Fresh activity: membership is the shared working-set selection
  // (sync-convergence C4), so rows must sit inside the 30-day recent window
  // for the eviction walk (computeVisualOrder) to see them at all.
  updated_at: Date.now(),
  agent_type: "claude_code",
  message_count: 3,
  is_idle: true,
  has_pending: false,
  last_user_message: "hi",
  title: `Session ${id}`,
  ...extra,
});

// Convex-format ids: the chip predicate's mid-create-stub carve-out means a
// stub-shaped id ("s1") can never be filtered OUT by a label chip — these
// suites are about real rows, so they must wear real-looking ids.
const S1 = "jx7s1".padEnd(32, "0");
const S2 = "jx7s2".padEnd(32, "0");

const bucket = (id: string, name: string): BucketItem => ({ _id: id, name, created_at: 1, updated_at: 1 });

const withFilter = (filter?: WorkbenchFilter) => captureWorkbench(createWorkspace(), { path: "/inbox", filter });

// The store is a singleton shared across every test FILE in the run, and the
// chip fields feed computeVisualOrder — leaving one set here made unrelated
// suites' dismiss-and-advance find an empty order. Put the view back to neutral.
function resetChipStore() {
  useInboxStore.setState({
    sessions: {},
    buckets: {},
    bucketAssignments: {},
    clientState: {},
    activeBucketFilter: null,
    activeProjectFilter: null,
    activeProjectPath: null,
    bucketFilterExclude: false, projectFilterExclude: false,
    currentSessionId: null,
    viewingDismissedId: null,
    sidePanelSessionId: null,
    tabs: [],
    activeTabId: null,
  } as any);
}

describe("applying a workbench's chip filter", () => {
  beforeEach(() => {
    useInboxStore.setState({
      ...useInboxStore.getInitialState(),
      sessions: { [S1]: session(S1), [S2]: session(S2) },
      buckets: { mine: bucket("mine", "triage"), empty: bucket("empty", "shipping") },
      bucketAssignments: { r1: { _id: "r1", conversation_id: S2, bucket_id: "mine", updated_at: 1 } },
      pending: {},
      pendingMessages: {},
      pendingSessionCreates: {},
      sessionsWithQueuedMessages: new Set(),
      liveInboxIds: new Set(),
      tabs: [],
      activeBucketFilter: null,
      activeProjectFilter: null,
      activeProjectPath: null,
      bucketFilterExclude: false, projectFilterExclude: false,
      currentSessionId: null,
      viewingDismissedId: null,
      sidePanelSessionId: null,
      currentConversation: {},
      clientState: {},
    } as any);
  });

  afterEach(resetChipStore);

  it("sets the bucket chip by id", () => {
    useInboxStore.getState().applyWorkbench(withFilter({ labels: [{ id: "mine", name: "triage", exclude: true }] }));
    const s = useInboxStore.getState();
    expect(s.activeBucketFilter).toBe("mine");
    expect(s.bucketFilterExclude).toBe(true);
  });

  it("resolves a shared layout's label by name", () => {
    useInboxStore.getState().applyWorkbench(withFilter({ labels: [{ id: "theirs", name: "triage", exclude: false }] }));
    expect(useInboxStore.getState().activeBucketFilter).toBe("mine");
  });

  it("drops a label this user does not have, leaving the panel unfiltered", () => {
    useInboxStore.getState().applyWorkbench(withFilter({ labels: [{ id: "theirs", name: "nope", exclude: false }] }));
    expect(useInboxStore.getState().activeBucketFilter).toBeNull();
  });

  it("sets a project chip, clearing a label the layout does not name", () => {
    useInboxStore.setState({ activeBucketFilter: "mine" } as any);
    useInboxStore.getState().applyWorkbench(withFilter({ projects: [{ id: "web", path: "/x/web", exclude: false }] }));
    const s = useInboxStore.getState();
    expect(s.activeBucketFilter).toBeNull();
    expect(s.activeProjectFilter).toBe("web");
    expect(s.activeProjectPath).toBe("/x/web");
  });

  it("restores every term on both axes — a ⇧-built filter rides whole", () => {
    useInboxStore.getState().applyWorkbench(withFilter({
      labels: [{ id: "mine", name: "triage", exclude: false }, { id: "empty", name: "shipping", exclude: true }],
      projects: [{ id: "ws:team", path: null, exclude: false }, { id: "mc:laptop", path: null, exclude: true }],
    }));
    const s = useInboxStore.getState();
    expect(s.activeBucketFilter).toBe("mine");
    expect(s.extraBucketFilters).toEqual([{ id: "empty", exclude: true }]);
    expect(s.activeProjectFilter).toBe("ws:team");
    expect(s.extraProjectFilters).toEqual([{ id: "mc:laptop", path: null, exclude: true }]);
  });

  it("a layout saved with no chip clears the live one — a layout is the whole view", () => {
    useInboxStore.setState({ activeBucketFilter: "mine", bucketFilterExclude: true } as any);
    useInboxStore.getState().applyWorkbench(withFilter());
    const s = useInboxStore.getState();
    expect(s.activeBucketFilter).toBeNull();
    expect(s.bucketFilterExclude).toBe(false);
  });
});

describe("focus eviction after the chip changes", () => {
  beforeEach(() => {
    useInboxStore.setState({
      ...useInboxStore.getInitialState(),
      sessions: { [S1]: session(S1), [S2]: session(S2) },
      buckets: { mine: bucket("mine", "triage"), empty: bucket("empty", "shipping") },
      bucketAssignments: { r1: { _id: "r1", conversation_id: S2, bucket_id: "mine", updated_at: 1 } },
      pending: {},
      pendingMessages: {},
      pendingSessionCreates: {},
      sessionsWithQueuedMessages: new Set(),
      liveInboxIds: new Set(),
      tabs: [],
      activeBucketFilter: null,
      activeProjectFilter: null,
      activeProjectPath: null,
      bucketFilterExclude: false, projectFilterExclude: false,
      currentSessionId: null,
      viewingDismissedId: null,
      sidePanelSessionId: null,
      currentConversation: {},
      clientState: {},
    } as any);
  });

  afterEach(resetChipStore);

  const triage = withFilter({ bucket: { id: "mine", name: "triage" } });

  // currentSessionId is guarded (store/viewNav): a raw seed must declare a
  // source or the middleware reverts it.
  const focus = (fields: Record<string, unknown>) => {
    declareViewNav("gesture");
    useInboxStore.setState(fields as any);
    _resetViewNavForTests();
  };

  it("moves the inbox selection to the top of the list the filter renders", () => {
    focus({ currentSessionId: S1 });
    useInboxStore.getState().applyWorkbench(triage, undefined, "/inbox");
    expect(useInboxStore.getState().currentSessionId).toBe(S2);
  });

  it("leaves a still-visible selection alone", () => {
    focus({ currentSessionId: S2 });
    useInboxStore.getState().applyWorkbench(triage, undefined, "/inbox");
    expect(useInboxStore.getState().currentSessionId).toBe(S2);
  });

  it("clears the selection when the filter empties the list", () => {
    focus({ currentSessionId: S1 });
    useInboxStore.getState().applyWorkbench(withFilter({ bucket: { id: "empty", name: "shipping" } }), undefined, "/inbox");
    expect(useInboxStore.getState().currentSessionId).toBeNull();
  });

  // A working page no longer carries a conversation beside it, so its rail
  // highlights the panel's own selection like any plain surface — that is
  // the pointer the eviction moves, and the attended conversation stays put.
  it("a working page moves the panel pointer, like any plain surface", () => {
    focus({ currentSessionId: S1, sidePanelSessionId: S1 });
    useInboxStore.getState().applyWorkbench(triage, undefined, "/tasks");
    const s = useInboxStore.getState();
    expect(s.sidePanelSessionId).toBe(S2);
    expect(s.currentSessionId).toBe(S1);
  });

  it("a plain surface is where the side panel's selection moves instead", () => {
    focus({ currentSessionId: S1, sidePanelSessionId: S1 });
    useInboxStore.getState().applyWorkbench(triage, undefined, "/projects");
    const s = useInboxStore.getState();
    expect(s.sidePanelSessionId).toBe(S2);
    expect(s.currentSessionId).toBe(S1);
  });

  it("an unchanged chip evicts nobody — switching arrangements is not a filter change", () => {
    focus({ currentSessionId: S1, activeBucketFilter: null });
    useInboxStore.getState().applyWorkbench(withFilter(), undefined, "/inbox");
    expect(useInboxStore.getState().currentSessionId).toBe(S1);
  });

  // A chip clicked by hand is the same gesture as a layout switch at a smaller
  // size, so it evicts the same way; the surface comes from the active tab (what
  // usePathname reports in the shell), so no caller threads a pathname through.
  describe("clicking a chip evicts too", () => {
    const onTab = (path: string) => useInboxStore.setState({ tabs: [{ id: "t", title: "", path, createdAt: 0 }], activeTabId: "t" } as any);

    it("an include chip on the inbox tab moves the selection to the top", () => {
      onTab(`/inbox?s=${S1}`);
      focus({ currentSessionId: S1 });
      useInboxStore.getState().setActiveBucketFilter("mine");
      expect(useInboxStore.getState().currentSessionId).toBe(S2);
    });

    it("an exclude chip evicts the session it hides", () => {
      onTab(`/inbox?s=${S2}`);
      focus({ currentSessionId: S2 });
      useInboxStore.getState().setActiveBucketFilter("mine", true);
      expect(useInboxStore.getState().currentSessionId).toBe(S1);
    });

    it("a project chip on a plain-surface tab moves the side panel's selection", () => {
      onTab("/projects");
      focus({ currentSessionId: S1, sidePanelSessionId: S1 });
      useInboxStore.getState().setActiveProjectFilter("nowhere", null);
      const s = useInboxStore.getState();
      expect(s.sidePanelSessionId).toBeNull();
      expect(s.currentSessionId).toBe(S1);
    });
  });

  // The surface a switch LANDS on decides which pointer moves. Reading the
  // pre-nav pathname evicted against the list being left behind: ⌥3 from
  // /projects to an /inbox layout moved the panel pointer and left
  // currentSessionId on a session the destination's filter hides.
  describe("switchToWorkbench resolves the destination first", () => {
    const fakeNav = () => {
      const pushed: string[] = [];
      return { pushed, push: (p: string) => pushed.push(p) };
    };

    it("a layout that changes surface evicts against the surface it lands on", () => {
      focus({ currentSessionId: S1, sidePanelSessionId: S1 });
      const nav = fakeNav();
      switchToWorkbench(triage, nav, "/projects");
      expect(nav.pushed).toEqual(["/inbox"]);
      const s = useInboxStore.getState();
      expect(s.currentSessionId).toBe(S2);
      expect(s.sidePanelSessionId).toBe(S1);
    });

    it("staying on the same surface keeps the current pathname and does not navigate", () => {
      focus({ currentSessionId: S1 });
      const nav = fakeNav();
      switchToWorkbench(triage, nav, "/inbox");
      expect(nav.pushed).toEqual([]);
      expect(useInboxStore.getState().currentSessionId).toBe(S2);
    });

    // Split [Priorities pinned, Inbox]: the inbox pane is on screen whichever
    // pane has focus, so the switch evicts against it either way.
    it("on a split stage, the inbox pane's selection moves even while another pane has focus", () => {
      for (const focused of ["left", "right"]) {
        const layout = {
          type: "split", id: "b", dir: "row", sizes: [50, 50],
          children: [{ type: "leaf", id: "left", path: "/priorities", pinned: true }, { type: "leaf", id: "right", path: `/inbox?s=${S1}` }],
        };
        const path = focused === "left" ? "/priorities" : `/inbox?s=${S1}`;
        useInboxStore.setState({ tabs: [{ id: "t", title: "", path, createdAt: 0, layout, focusedLeafId: focused }], activeTabId: "t", activeBucketFilter: null } as any);
        focus({ currentSessionId: S1 });
        switchToWorkbench(triage, fakeNav(), path.split("?")[0]);
        expect([focused, useInboxStore.getState().currentSessionId]).toEqual([focused, S2]);
        // The inbox pane's own address follows too, or taking focus would snap it back to S1.
        expect([focused, (useInboxStore.getState().tabs[0] as any).layout.children[1].path]).toEqual([focused, `/inbox?s=${S2}`]);
      }
    });
  });
});

describe("the sidebar's pinned sections", () => {
  afterEach(resetChipStore);

  it("are captured with the rest of the chrome", () => {
    const snap = captureWorkbench(workedIn(), { navSections: { tasks: true, docs: false } });
    expect(snap.navSections).toEqual({ tasks: true, docs: false });
  });

  it("nothing pinned is no field at all — an empty bag never reaches a snapshot", () => {
    expect(captureWorkbench(workedIn(), { navSections: {} }).navSections).toBeUndefined();
    expect(captureWorkbench(workedIn()).navSections).toBeUndefined();
  });

  it("restore wholesale when the layout is applied", () => {
    useInboxStore.setState({ clientState: { ui: { nav_sections: { chat: true } } } } as any);
    useInboxStore.getState().applyWorkbench(
      captureWorkbench(createWorkspace(), { path: "/inbox", navSections: { tasks: true, docs: false } }),
    );
    expect(useInboxStore.getState().clientState.ui?.nav_sections).toEqual({ tasks: true, docs: false });
  });

  it("a layout saved with no pins clears the live ones — a layout is the whole view", () => {
    useInboxStore.setState({ clientState: { ui: { nav_sections: { tasks: true } } } } as any);
    useInboxStore.getState().applyWorkbench(captureWorkbench(createWorkspace(), { path: "/inbox" }));
    expect(useInboxStore.getState().clientState.ui?.nav_sections).toEqual({});
  });

  // A chevron is not a rearrangement: it must not light the update affordance
  // on every saved layout, the same way a drag-resize doesn't.
  it("are not drift — matching ignores them", () => {
    const snap = captureWorkbench(workedIn(), { navSections: { tasks: true } });
    expect(matchesWorkbench(workedIn(), snap)).toBe(true);
  });
});

describe("each page's view", () => {
  afterEach(resetChipStore);
  const PLANNING = { group_by: "workspace", compact: true, collapsed: ["done"], filters: { people: ["u1"] }, sort: "updated", hidden: ["team:x"], show_done: true };
  const TASKS = { view: "kanban", group: "assignee", sort: "updated", status: "open" };
  const saving = () => {
    let created: any;
    useInboxStore.setState({ createSavedView: (v: any) => { created = v; } } as any);
    return { prefs: () => created.prefs, done: () => useInboxStore.setState({ createSavedView: useInboxStore.getInitialState().createSavedView } as any) };
  };

  it("are captured by save and update: every view key, null for one never set", () => {
    useInboxStore.setState({ clientState: { ui: { priorities_view: PLANNING, task_view: TASKS, inbox_group: "project", inbox_sort: "created", inbox_folds: ["done"], inbox_scope: "team", theme: "dark" } }, workspace: createWorkspace() } as any);
    const save = saving();
    useInboxStore.getState().saveWorkbench("Planning", "/priorities");
    const views = save.prefs().views;
    expect(Object.keys(views).sort()).toEqual([...WORKBENCH_VIEW_KEYS].sort());
    expect(views).toMatchObject({ priorities_view: PLANNING, task_view: TASKS, inbox_group: "project", inbox_sort: "created", inbox_folds: ["done"], inbox_scope: "team", doc_view: null });
    // A setting about the person is not part of a view.
    expect(views.theme).toBeUndefined();
    save.done();
  });

  it("are restored whole, each stamped key with a fresh cross-device stamp", () => {
    useInboxStore.setState({ clientState: { ui: { priorities_view: { compact: false, sort: "rank" }, "priorities_view:ts": 1, inbox_group: "status" } } } as any);
    useInboxStore.getState().applyWorkbench(captureWorkbench(createWorkspace(), { path: "/priorities", views: { priorities_view: PLANNING, task_view: TASKS, inbox_group: "project", people_view: "list" } }));
    const ui = useInboxStore.getState().clientState.ui as any;
    expect(ui.priorities_view).toEqual(PLANNING);
    expect(ui["priorities_view:ts"]).toBeGreaterThan(1);
    expect(ui.task_view).toEqual(TASKS);
    expect(ui.inbox_group).toBe("project");
    expect(ui["inbox_group:ts"]).toBeGreaterThan(1);
    // A per-device key is written without a stamp.
    expect(ui.people_view).toBe("list");
    expect(ui["people_view:ts"]).toBeUndefined();
  });

  it("a view never set when the layout was saved resets to its default", () => {
    useInboxStore.setState({ clientState: { ui: { priorities_view: PLANNING, inbox_folds: ["done"] } } } as any);
    useInboxStore.getState().applyWorkbench(captureWorkbench(createWorkspace(), { path: "/inbox", views: captureViews({}) }));
    const ui = useInboxStore.getState().clientState.ui as any;
    expect(ui.priorities_view).toBeUndefined();
    expect(ui.inbox_folds).toBeUndefined();
    expect(ui["inbox_folds:ts"]).toBeGreaterThan(0);
  });

  it("a key the save never recorded, or one no longer a view key, is left alone", () => {
    useInboxStore.setState({ clientState: { ui: { priorities_view: PLANNING, task_view: TASKS, theme: "dark" } } } as any);
    useInboxStore.getState().applyWorkbench(captureWorkbench(createWorkspace(), { path: "/inbox", views: { inbox_group: "project", theme: "light" } }));
    const ui = useInboxStore.getState().clientState.ui as any;
    expect(ui.priorities_view).toEqual(PLANNING);
    expect(ui.task_view).toEqual(TASKS);
    expect(ui.theme).toBe("dark");
  });

  it("a save from the day only the priorities view rode restores it", () => {
    useInboxStore.setState({ clientState: { ui: { priorities_view: { sort: "rank" }, task_view: TASKS } } } as any);
    useInboxStore.getState().applyWorkbench({ ...captureWorkbench(createWorkspace(), { path: "/inbox" }), priorities: PLANNING });
    const ui = useInboxStore.getState().clientState.ui as any;
    expect(ui.priorities_view).toEqual(PLANNING);
    expect(ui.task_view).toEqual(TASKS);
  });

  it("a save from before views rode leaves every view alone", () => {
    useInboxStore.setState({ clientState: { ui: { priorities_view: PLANNING } } } as any);
    useInboxStore.getState().applyWorkbench(captureWorkbench(createWorkspace(), { path: "/inbox" }));
    expect(useInboxStore.getState().clientState.ui?.priorities_view).toEqual(PLANNING);
  });

  // These lists read their view from the address while it names one, so
  // staying on one would keep showing the old view over the restored pref.
  it("switching on a page that reads its view from the address drops the address's view so the restored one shows", () => {
    const pushed: string[] = [];
    const nav = { push: (p: string) => { pushed.push(p); } };
    const snap = captureWorkbench(createWorkspace(), { path: "/priorities", views: captureViews({ priorities_view: PLANNING }) });
    switchToWorkbench(snap, nav, "/priorities");
    expect(pushed).toEqual(["/priorities"]);

    pushed.length = 0;
    switchToWorkbench(captureWorkbench(createWorkspace(), { path: "/tasks", views: captureViews({ task_view: TASKS }) }), nav, "/tasks");
    expect(pushed).toEqual(["/tasks"]);

    pushed.length = 0;
    switchToWorkbench(captureWorkbench(createWorkspace(), { path: "/decisions", views: captureViews({ decision_view: { tab: "open" } }) }), nav, "/decisions");
    expect(pushed).toEqual(["/decisions"]);

    // The bare Decisions page is Mine, so a layout saved on Team names Team.
    pushed.length = 0;
    switchToWorkbench(captureWorkbench(createWorkspace(), { path: "/decisions", views: captureViews({ decision_view: { tab: "team" } }) }), nav, "/decisions");
    expect(pushed).toEqual(["/decisions?tab=team"]);

    for (const page of ["/team/activity", "/feed", "/deploys", "/prompts"]) {
      pushed.length = 0;
      switchToWorkbench(captureWorkbench(createWorkspace(), { path: page, views: captureViews({ activity_view: { group: "project" }, page_filters: { deploys: "env=prod" } }) }), nav, page);
      expect(pushed).toEqual([page]);
    }

    pushed.length = 0;
    switchToWorkbench(captureWorkbench(createWorkspace(), { path: "/priorities" }), nav, "/priorities");
    expect(pushed).toEqual([]);
  });

  // The bare Decisions page is Mine, whatever view it was last left on, so a
  // layout holds the view on screen and not that last one.
  it("a layout saved or updated on the Decisions page reopens on the view it showed", () => {
    const TEAM = { tab: "team", owner: "user:u2" };
    const tabAt = (path: string, layout?: unknown) =>
      useInboxStore.setState({ tabs: [{ id: "t", title: "", path, createdAt: 0, layout }], activeTabId: "t", workspace: createWorkspace(), clientState: { ui: { decision_view: TEAM } } } as any);
    const split = (path: string) => ({ type: "split", id: "b", dir: "row", sizes: [50, 50], children: [{ type: "leaf", id: "l", path }, { type: "leaf", id: "r", path: "/inbox" }] });
    const save = saving();
    const update = useInboxStore.getState().updateSavedView;
    let updated: any;
    useInboxStore.setState({ updateSavedView: (_id: string, fields: any) => { updated = fields.prefs; } } as any);
    const reopened = (snap: any) => {
      const pushed: string[] = [];
      switchToWorkbench(snap, { push: (p) => { pushed.push(p); } }, "/tasks");
      return pushed;
    };
    for (const [address, path, back] of [
      ["/decisions", "/decisions", "/decisions"],
      ["/decisions?tab=team&owner=user:u2", "/decisions", "/decisions?tab=team&owner=user:u2"],
      ["/decisions/sd-1?tab=team&owner=user:u2", "/decisions/sd-1", "/decisions/sd-1?tab=team&owner=user:u2"],
    ]) {
      tabAt(address);
      useInboxStore.getState().saveWorkbench("Deciding", path);
      useInboxStore.getState().updateWorkbench("w", path);
      for (const snap of [save.prefs(), updated]) {
        tabAt("/tasks");
        expect(reopened(snap)).toEqual([back]);
      }
    }
    // Split, the Decisions pane out of focus.
    for (const address of ["/decisions", "/decisions?tab=team&owner=user:u2"]) {
      tabAt("/inbox", split(address));
      useInboxStore.getState().saveWorkbench("Deciding", "/inbox");
      useInboxStore.getState().updateWorkbench("w", "/inbox");
      for (const snap of [save.prefs(), updated]) {
        tabAt("/inbox");
        switchToWorkbench(snap, { push: () => {} }, "/inbox");
        expect((useInboxStore.getState().tabs[0] as any).layout.children.map((l: any) => l.path)).toEqual([address, "/inbox"]);
      }
    }
    useInboxStore.setState({ tabs: [], activeTabId: null, updateSavedView: update } as any);
    save.done();
  });

  // A pinned Priorities pane beside the inbox: the layout's view must reach the
  // pane, which reads its own address, and the split must survive the switch.
  it("on a split stage, a switch keeps every pane and reopens each view page's pane at its bare address", () => {
    const layout = {
      type: "split", id: "b", dir: "row", sizes: [50, 50],
      children: [
        { type: "leaf", id: "left", path: "/priorities?person=me&hide=team%3Acodecast", pinned: true },
        { type: "leaf", id: "right", path: "/inbox" },
      ],
    };
    useInboxStore.setState({ tabs: [{ id: "t", title: "", path: "/inbox", createdAt: 0, layout, focusedLeafId: "right" }], activeTabId: "t" } as any);
    const pushed: string[] = [];
    const snap = captureWorkbench(createWorkspace(), { path: "/priorities", views: captureViews({ priorities_view: PLANNING }) });
    switchToWorkbench(snap, { push: (p) => { pushed.push(p); } }, "/inbox");

    expect(pushed).toEqual([]);
    const tab = useInboxStore.getState().tabs[0] as any;
    expect(tab.layout.children.map((l: any) => [l.id, l.path, !!l.pinned])).toEqual([["left", "/priorities", true], ["right", "/inbox", false]]);
    expect(useInboxStore.getState().clientState.ui?.priorities_view).toEqual(PLANNING);
    useInboxStore.setState({ tabs: [], activeTabId: null } as any);
  });
});

// A layout keeps the stage's panes: Priorities pinned at 25% on the left of the
// inbox comes back after a pane is closed, resized or swapped.
describe("the stage's panes", () => {
  const split = (left: string, right: string, sizes = [25, 75], ids = ["left", "right"]) => ({
    type: "split", id: "b", dir: "row", sizes,
    children: [{ type: "leaf", id: ids[0], path: left, pinned: true }, { type: "leaf", id: ids[1], path: right }],
  }) as any;
  const onTab = (fields: Record<string, unknown>) =>
    useInboxStore.setState({ tabs: [{ id: "t", title: "", createdAt: 0, ...fields }], activeTabId: "t" } as any);
  const tab = () => useInboxStore.getState().tabs[0] as any;
  const shape = (n: any): unknown => n.type === "leaf" ? [n.path.split("?")[0], !!n.pinned] : [n.dir, n.sizes, n.children.map(shape)];
  const nav = () => ({ pushed: [] as string[], push(p: string) { this.pushed.push(p); } });
  afterEach(() => useInboxStore.setState({ tabs: [], activeTabId: null } as any));

  it("captures each pane's page, place, width and pin; view pages and the inbox at their bare address", () => {
    const saved = captureStage(split("/priorities?person=me&hide=team%3Ax", "/inbox?s=abc"));
    expect(shape(saved)).toEqual(["row", [25, 75], [["/priorities", true], ["/inbox", false]]]);
    expect((saved as any).children.map((l: any) => l.path)).toEqual(["/priorities", "/inbox"]);
    expect(captureStage(undefined)).toBeNull();
    expect(captureWorkbench(createWorkspace(), { stage: null }).stage).toBeNull();
    expect("stage" in captureWorkbench(createWorkspace())).toBe(false);
  });

  it("a closed pane comes back: a plain inbox tab becomes the saved split, focus staying on the inbox", () => {
    onTab({ path: "/inbox?s=abc" });
    const n = nav();
    switchToWorkbench(captureWorkbench(createWorkspace(), { path: "/inbox", stage: captureStage(split("/priorities", "/inbox")) }), n, "/inbox");
    expect(shape(tab().layout)).toEqual(["row", [25, 75], [["/priorities", true], ["/inbox", false]]]);
    const focused = tab().layout.children.find((l: any) => l.id === tab().focusedLeafId);
    // The inbox pane is the plain tab itself (its seed id), so it keeps the open conversation and does not remount.
    expect([focused.id, focused.path, tab().path]).toEqual(["sl_seed_t", "/inbox?s=abc", "/inbox?s=abc"]);
    expect(n.pushed).toEqual([]);
  });

  it("widths come back onto a split of the same panes, which keep their ids", () => {
    onTab({ path: "/inbox?s=abc", layout: split("/priorities", "/inbox?s=abc", [60, 40]), focusedLeafId: "right" });
    switchToWorkbench(captureWorkbench(createWorkspace(), { stage: captureStage(split("/priorities", "/inbox", [25, 75], ["x", "y"])) }), nav(), "/inbox");
    expect(shape(tab().layout)).toEqual(["row", [25, 75], [["/priorities", true], ["/inbox", false]]]);
    expect(tab().layout.children.map((l: any) => [l.id, l.path])).toEqual([["left", "/priorities"], ["right", "/inbox?s=abc"]]);
    expect(tab().focusedLeafId).toBe("right");
  });

  it("a layout saved as one pane closes the others, keeping the focused one", () => {
    onTab({ path: "/inbox", layout: split("/priorities", "/inbox", [25, 75]), focusedLeafId: "right" });
    switchToWorkbench(captureWorkbench(createWorkspace(), { path: "/inbox", stage: null }), nav(), "/inbox");
    expect([tab().layout, tab().path]).toEqual([undefined, "/inbox"]);
  });

  it("a save from before panes rode leaves the stage as it is", () => {
    onTab({ path: "/inbox" });
    switchToWorkbench(captureWorkbench(createWorkspace(), { path: "/inbox" }), nav(), "/inbox");
    expect(tab().layout).toBeUndefined();
  });
});
