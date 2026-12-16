// The perf harness's /priorities workloads (perf/harness.tsx runs them; the
// budgets are in perf/budgets.ts). They build their world through what the
// harness lends them (Lent): its store, mounting and measuring. `server` is
// what the harness's Convex stub answers with.
import type { ReactNode } from "react";
import type { useInboxStore } from "../store/inboxStore";
import type { Report } from "./harness";
import { freezeCoarseClocks, frozenTicks } from "./clocks";

export const PRIORITIES_WORKLOADS = ["priorities-load", "priorities-chip", "priorities-groupby", "priorities-compact", "priorities-compact-off", "priorities-heartbeat", "priorities-heartbeat-linked", "priorities-stream", "priorities-clock", "priorities-clock-inbox", "priorities-push", "priorities-push-unseen", "priorities-filter", "priorities-sort", "priorities-type", "priorities-focus", "priorities-pane-focus", "priorities-open"] as const;
export type PrioritiesWorkload = (typeof PRIORITIES_WORKLOADS)[number];
type Bench = { run: () => Promise<Report>; reset: () => Promise<void> };

/** What the harness lends these workloads. */
export type Lent = {
  w: any;
  act: (fn: () => Promise<void>) => Promise<void>;
  useInboxStore: typeof useInboxStore;
  ME: string;
  convId: (i: number) => string;
  sessionRows: (n: number) => Record<string, any>;
  measure: (action: () => Promise<void>) => Promise<Report>;
  settle: (quietMs?: number, maxMs?: number) => Promise<void>;
  until: (check: () => boolean, what: string, maxMs?: number) => Promise<void>;
  /** Mounts the harness's root once and returns its host element. */
  mount: () => HTMLElement;
  render: (node: ReactNode) => Promise<void>;
  /** Renders nothing into the root. */
  clear: () => Promise<void>;
  /** Stops measure() walking the page for shadow roots. */
  skipShadowScan: () => void;
  inboxPanel: (modern?: boolean) => Promise<{ show: () => Promise<void> }>;
};

// A workload may answer some queries by function name (the /priorities
// workloads answer priorities.list and priorities.history); every other query
// stays unanswered. pushAnswer changes an answer and wakes its listeners, the
// way a server push reaches useQuery.
// The harness never settles auth, so feeders gated on useServerAuthSettled hold
// at skip; a workload that measures its page's own feeders (/priorities) sets
// confirmAuth before mounting, and the server confirms the caller on the next tick.
export const server = { answers: new Map<string, unknown>(), listeners: new Map<string, Set<() => void>>(), confirmAuth: false };
function pushAnswer(name: string, value: unknown) {
  server.answers.set(name, value);
  for (const l of server.listeners.get(name) ?? []) l();
}

// A /priorities view control pressed while the inbox is on screen (Modern):
// the write lands in clientState.ui.priorities_view, which no part of the
// panel reads (store/wakeSig shellUiSig), so the panel commits nothing.
export async function setupInboxPrioritiesPref({ act, useInboxStore, measure, settle, inboxPanel }: Lent): Promise<Bench> {
  const { show } = await inboxPanel(true);
  await show();
  return {
    run: () => measure(async () => {
      const current = useInboxStore.getState().clientState.ui?.priorities_view;
      await act(async () => { useInboxStore.getState().updateClientUI({ priorities_view: { ...current, compact: !current?.compact } } as any); });
      await settle();
    }),
    reset: () => settle(),
  };
}

// /priorities on a busy account: 150 priorities in four workspaces (the
// viewer's own and three teams, each team with the viewer and three of four
// teammates), four items each, two of them sessions (300
// linked sessions in the store beside 2,000 unrelated ones), ten days of
// typing. The real page (PrioritiesPage) mounts with its own feeders: the
// server confirms the caller, and priorities.list and priorities.history
// answer with these rows, so a push reaches the store through the feeder
// (useSyncPriorities) as in production. The coarse clocks are frozen so a run
// counts only what its action caused; priorities-clock fires them by hand.
const PRI_TEAMS = ["team_pa", "team_pb", "team_pc"];
const PRI_MATES = ["user_mate1", "user_mate2", "user_mate3", "user_mate4"];
const PRI_LINKED = 300;
const PRI_UNRELATED = 2000;
// The viewer's own workspace, then the three teams'.
const spacesOf = (me: string) => [`user:${me}`, ...PRI_TEAMS.map((t) => `team:${t}`)];
// The chip turned off and on (the second team: its section is mid-page).
const PRI_CHIP = `team:${PRI_TEAMS[1]}`;
// The person picked in the Filter menu and the search typed into the box (a quarter of the titles hold it).
const PRI_PERSON = PRI_MATES[0];
const PRI_QUERY = "broker fix";
// Who owns each priority, by workspace: 30 of the viewer's in their own; in
// each team 10 of the viewer's and 10 of each of the first three teammates'.
function priorityOwners(ME: string): { workspace: string; user_id: string }[] {
  const out: { workspace: string; user_id: string }[] = [];
  for (let i = 0; i < 30; i++) out.push({ workspace: spacesOf(ME)[0], user_id: ME });
  for (const [t, team] of PRI_TEAMS.entries()) for (const user of [ME, ...PRI_MATES.slice(t, t + 3)]) for (let i = 0; i < 10; i++) out.push({ workspace: `team:${team}`, user_id: user });
  return out;
}

function priorityWorld(realNow: number, { ME, convId, sessionRows }: Lent) {
  const HOUR = 3_600_000;
  const linkedId = (i: number) => convId(i);
  const unrelated = (i: number) => convId(PRI_LINKED + i);
  // Linked sessions: recent (stamped against the real clock the page reads), a
  // few working, most finished, every 25th asking the viewer.
  const all = sessionRows(PRI_LINKED + PRI_UNRELATED);
  const sessions = Object.values(all).map((r: any, i) => {
    if (i >= PRI_LINKED) return r;
    const at = realNow - (i % 48) * HOUR;
    return { ...r, user_id: i % 4 ? ME : PRI_MATES[i % 3], updated_at: at, started_at: at - 2 * HOUR, last_heartbeat: at, last_turn_at: at, ...(i % 25 === 0 ? { status: "completed", is_idle: true, agent_status: "idle", thread_state_status: "blocked", thread_state_at: at } : {}) };
  });
  const perGroup = new Map<string, number>();
  let nextLinked = 0;
  const rows = priorityOwners(ME).map(({ workspace, user_id }, i) => {
    const group = `${workspace}/${user_id}`;
    const pos = (perGroup.get(group) ?? 0) + 1;
    perGroup.set(group, pos);
    const mine = user_id === ME;
    // The last of each group's ten is done, the ninth set aside.
    const status = pos % 10 === 0 ? "done" : pos % 10 === 9 ? "set_aside" : "active";
    const active = status === "active";
    const id = `pr7${String(i).padStart(29, "0")}`;
    // Four items each: two sessions (one standing for a task), a critical task and a plan.
    const linked = (n: number) => {
      const k = nextLinked++ % PRI_LINKED;
      const r = sessions[k] as any;
      return { kind: "session", id: linkedId(k), short_id: `jx7${String(k).padStart(4, "0")}`, title: r.title, state: k % 25 === 0 ? "needs_you" : "idle", session_state: k % 25 === 0 ? "needs_you" : "dormant", mine: r.user_id === ME, started_by_viewer: r.user_id === ME, last_active_at: r.updated_at - n };
    };
    const taskDone = i % 3 === 0;
    const items = [
      { ...linked(0), task: `ct-${9000 + i}`, task_status: "in_progress", task_priority: "high" },
      linked(1),
      { kind: "task", id: `tk7${String(i).padStart(29, "0")}`, short_id: `ct-${8000 + i}`, title: `Task of priority ${i}: measure it`, status: taskDone ? "done" : "open", priority: "urgent", critical: true, state: taskDone ? "done" : "unstarted", last_active_at: realNow - (i % 30) * HOUR, created_at: realNow - (i % 30) * 24 * HOUR, by: "pass" },
      { kind: "plan", id: `pl7${String(i).padStart(29, "0")}`, short_id: `pl-${700 + i}`, title: `Plan for priority ${i}`, status: "active", done: 2, total: 5, state: "idle", last_active_at: realNow - (i % 30) * HOUR, by: "pass" },
    ];
    // Full items on each owner's first eight (the list's read budget); the rest are cut (priorityRead listFor).
    const full = active && pos <= 8;
    return {
      _id: id, short_id: `pri-${i + 1}`, title: `Priority ${i + 1}: ${["broker fixes from the intro call", "one ship flow", "priorities for Union", "smooth inbox"][i % 4]}`,
      summary: "Where it stands now, in a line.", status, status_set_by: "pass",
      rank: active ? pos : null, person_pos: null, ai_rank: mine && active ? pos : null, rank_source: mine ? "ai" : null,
      serves: null, steps: [], items: full ? items : items.slice(0, 2), ...(full ? {} : { items_cut: true }), counts: { critical_done: (taskDone ? 1 : 0), critical_total: 2 },
      workspace, user_id, owner: mine ? "Perf" : `Mate ${user_id.slice(-1)}`, owner_image: null, mine,
      first_seen_at: realNow - (5 + (i % 20)) * 24 * HOUR, last_active_at: realNow - (i % 30) * HOUR, done_at: active ? null : realNow - 3 * 24 * HOUR,
      session_count: 2, session_count_more: false, sessions: [{ short_id: "jx7aaaa", title: "Mapped session" }], correction_pending: false,
    };
  });
  return { sessions, rows, unrelated };
}

export async function setupPriorities(mode: PrioritiesWorkload, h: Lent): Promise<Bench> {
  const { w, act, useInboxStore, measure, settle, until, convId, ME } = h;
  const PRI_SPACES = spacesOf(ME);
  freezeCoarseClocks(w);
  server.confirmAuth = true;
  h.skipShadowScan();
  const { default: PrioritiesPage } = await import("../components/priorities/PrioritiesPage");
  // The page's keys answer through the shortcut provider the app mounts above it.
  const { ShortcutProvider } = await import("../shortcuts");
  const { lastDays, LIST_DAYS } = await import("../lib/priorityList");
  const realNow = Date.now();
  const world = priorityWorld(realNow, h);
  const st = useInboxStore.getState() as any;
  st._setDispatch?.(async () => undefined);
  useInboxStore.setState({ sessions: {}, conversations: {}, pendingMessages: {}, drafts: {}, priorities: {}, currentUser: { _id: ME, name: "Perf" }, clientStateInitialized: true } as any);
  useInboxStore.getState().syncTable("teams" as any, PRI_TEAMS.map((t, i) => ({ _id: t, name: `Team ${"ABC"[i]}`, icon: "rocket", color: ["blue", "green", "violet"][i], features: { priorities: true } })) as any);
  useInboxStore.getState().syncTable("sessions", world.sessions as any);
  useInboxStore.getState().syncTable("priorities", world.rows as any);
  // Everyone chosen: filters never chosen show only the viewer's own (lib/priorityFilters storedFilters).
  useInboxStore.getState().updateClientUI({ priorities_view: { hidden: [], group_by: "workspace_person", compact: false, filters: { people: [] } } } as any);
  // What the server answers: the same rows, and ten days of typing (a lane per active priority).
  const days = lastDays(LIST_DAYS, realNow);
  const list = (rows: unknown[]) => ({ priorities: rows, own_truncated: false, teammates_truncated: false, next_pass_at: null, behind_by_ms: null });
  server.answers.set("priorities:list", list(world.rows));
  server.answers.set("priorities:history", {
    days,
    lanes: world.rows.filter((r) => r.status === "active").map((r, i) => ({ key: r.short_id, short_id: r.short_id, title: r.title, status: r.status, workspace: r.workspace, counts: days.map((_, d) => (i + d) % 4), total: 15 })),
    unassigned_by_workspace: Object.fromEntries(PRI_SPACES.map((ws, w) => [ws, days.map((_, d) => (w + d) % 3)])),
    sessions: {}, unassigned_today: [],
  });
  // priorities-pane-focus and priorities-open open a session from the page the way a person does, so
  // the page sits in a tab: -pane-focus pinned in a split beside a conversation, as the stage draws it
  // (StageCell), its pane scope the real one (usePaneScope), active while its leaf has focus; -open as
  // the tab's whole page.
  let page = <PrioritiesPage />;
  const pane = { pri: "", other: "" };
  const PRI_PATH = "/priorities";
  if (mode === "priorities-pane-focus" || mode === "priorities-open") {
    const pinned = mode === "priorities-pane-focus";
    const { usePaneScope } = await import("../components/RoutePane");
    const { TabParamsCtx } = await import("../lib/tabParams");
    const { leavesOf } = await import("../store/stageSplit");
    const { stageNavigateLeaf } = await import("../lib/stage");
    useInboxStore.setState({ tabs: [{ id: "pt1", title: "Priorities", path: PRI_PATH, createdAt: 0 }], activeTabId: "pt1", stagePick: null } as any);
    w.history.replaceState(null, "", PRI_PATH);
    if (pinned) {
      useInboxStore.getState().stageInsertLeaf("root", "right", `/conversation/${convId(2)}`);
      const tab = () => useInboxStore.getState().tabs.find((t: any) => t.id === "pt1") as any;
      const [pri, other] = leavesOf(tab().layout).map((l: any) => l.id);
      Object.assign(pane, { pri, other });
      useInboxStore.getState().stageSetLeafPinned(pri, true);
      useInboxStore.getState().stageFocusLeaf(other);
    }
    const leafNavigate = (p: string, how: "push" | "replace") => stageNavigateLeaf(pane.pri, p, how);
    function StagePane() {
      const focused = useInboxStore((s: any) => !pinned || s.tabs.find((t: any) => t.id === s.activeTabId)?.focusedLeafId === pane.pri);
      const { ctxValue } = usePaneScope({ tabId: "pt1", path: PRI_PATH, isActive: focused, isVisible: true, ...(pinned ? { leafId: pane.pri, navigate: leafNavigate } : {}) });
      return <TabParamsCtx.Provider value={ctxValue as any}><PrioritiesPage /></TabParamsCtx.Provider>;
    }
    page = <StagePane />;
  }
  const host = h.mount();
  const drawn = () => host.querySelectorAll("li[data-priority]").length;
  const expected = world.rows.filter((r) => r.status === "active").length;
  const show = async () => {
    await h.render(mode === "priorities-focus" ? <ShortcutProvider><PrioritiesPage /></ShortcutProvider> : page);
    await until(() => drawn() === expected && !!host.querySelector(`[data-section="${PRI_SPACES[0]}"]`), "every active priority to draw");
    await settle();
  };
  const hide = async () => { await h.clear(); await settle(); };
  // The first mount loads the page's lazy pieces; every run after is a warm app.
  await show();
  const nodes = () => host.querySelectorAll("*").length;
  const withNodes = (r: Report) => { r.counts.priorities = drawn(); r.counts.domNodes = nodes(); return r; };
  const click = async (sel: string) => { await act(async () => { host.querySelector<HTMLElement>(sel)!.click(); }); };
  // A Filter menu option (the menu draws in a portal, outside the host).
  const option = (id: string) => host.ownerDocument.querySelector<HTMLElement>(`[data-filter-option="${id}"]`);
  // Opens a toolbar menu (it draws in a portal, outside the host) and waits until it shows what the run presses.
  const openMenu = async (trigger: string, ready: () => boolean, what: string) => {
    await act(async () => { host.querySelector(trigger)!.dispatchEvent(new w.KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
    await until(ready, what);
    await settle();
  };
  const setView = async (patch: Record<string, unknown>) => {
    await act(async () => { useInboxStore.getState().updateClientUI({ priorities_view: { ...useInboxStore.getState().clientState.ui?.priorities_view, ...patch } } as any); });
  };
  let n = 0;
  // A store row moved the way a feed's delta moves it.
  const beat = async (id: string, fields: (row: any) => Record<string, unknown>) => {
    n++;
    const row = useInboxStore.getState().sessions[id] as any;
    await act(async () => { useInboxStore.getState().syncTable("sessions", [{ ...row, ...fields(row) }] as any, { isDelta: true } as any); });
  };
  // A linked session drawn on the page whose mark a heartbeat leaves alone.
  const linked = convId(1);
  switch (mode) {
    case "priorities-load":
      await hide();
      return { run: async () => withNodes(await measure(show)), reset: hide };
    case "priorities-chip": {
      // One press in the open Filter menu turns the second team off; reset turns it back on.
      await openMenu("[data-filter-menu]", () => !!option(`ws:${PRI_CHIP}`), "the Filter menu to open");
      const press = async () => { await act(async () => { option(`ws:${PRI_CHIP}`)!.click(); }); };
      return {
        run: async () => withNodes(await measure(async () => { await press(); await until(() => !host.querySelector(`[data-section="${PRI_CHIP}"]`), "the section to go"); await settle(); })),
        reset: async () => { await press(); await until(() => !!host.querySelector(`[data-section="${PRI_CHIP}"]`), "the section to return"); await settle(); },
      };
    }
    case "priorities-groupby":
      // Group by person, then workspace (the toolbar's setter: one write of the pref); reset puts it back.
      return {
        run: async () => withNodes(await measure(async () => { await setView({ group_by: "person_workspace" }); await until(() => !!host.querySelector("[data-person-heading]"), "the person headings"); await settle(); })),
        reset: async () => { await setView({ group_by: "workspace_person" }); await until(() => !host.querySelector("[data-person-heading]"), "the workspace headings"); await settle(); },
      };
    case "priorities-compact":
    case "priorities-compact-off": {
      // Compact keeps every drawn row's items mounted and hides them (PriorityBlock); -off measures the press back.
      const shown = () => !!host.querySelector("[data-items-wrap]:not([hidden])");
      // One line per priority, pressed in the open View options menu (it stays open between presses).
      await openMenu("[data-priorities-view-options]", () => !!host.ownerDocument.querySelector("[data-compact-toggle]"), "View options to open");
      const click = async (sel: string) => { await act(async () => { host.ownerDocument.querySelector<HTMLElement>(sel)!.click(); }); };
      const fold = async () => { await click("[data-compact-toggle]"); await until(() => !shown(), "the items to fold"); await settle(); };
      const unfold = async () => { await click("[data-compact-toggle]"); await until(shown, "the items to return"); await settle(); };
      if (mode === "priorities-compact") return { run: async () => withNodes(await measure(fold)), reset: unfold };
      await fold();
      return { run: async () => withNodes(await measure(unfold)), reset: fold };
    }
    case "priorities-heartbeat":
      return { run: () => measure(async () => { await beat(world.unrelated(7), () => ({ last_heartbeat: realNow + n * 1000 })); await settle(); }), reset: () => settle() };
    case "priorities-heartbeat-linked":
      return { run: () => measure(async () => { await beat(linked, () => ({ last_heartbeat: realNow + n * 1000 })); await settle(); }), reset: () => settle() };
    case "priorities-stream":
      // A message streaming into a linked session: its count and stamp move, its mark does not.
      return { run: () => measure(async () => { await beat(linked, (r) => ({ message_count: (r.message_count ?? 0) + 1, updated_at: realNow + n * 1000 })); await settle(); }), reset: () => settle() };
    case "priorities-clock":
    case "priorities-clock-inbox": {
      // The page's 30 s clock ticks once; -inbox: the 15 s inbox clock its live states ride.
      const tickMs = mode === "priorities-clock-inbox" ? 15_000 : 30_000;
      return {
        run: () => measure(async () => { await act(async () => { for (const t of frozenTicks) if (t.ms === tickMs) t.fn(); }); await settle(); }),
        reset: () => settle(),
      };
    }
    case "priorities-push": {
      // priorities.list pushes a snapshot in which one row's title changed.
      const target = world.rows[40];
      return {
        run: () => measure(async () => {
          n++;
          // The old title kept as its start, so the helping-on strip (rank, then title) keeps its order.
          const title = `${target.title}, renamed by the server ${n}`;
          await act(async () => { pushAnswer("priorities:list", list(world.rows.map((r) => (r === target ? { ...r, title } : r)))); });
          await until(() => host.querySelector(`li[data-priority="${target.short_id}"] [data-priority-title]`)?.textContent === title, "the new title");
          await settle();
        }),
        reset: () => settle(),
      };
    }
    case "priorities-filter": {
      // The Filter menu stays open between picks; each run picks one person through it, and reset takes them off.
      await openMenu("[data-filter-menu]", () => !!option(`person:${PRI_PERSON}`), "the Filter menu to open");
      const theirs = world.rows.filter((r) => r.status === "active" && r.user_id === PRI_PERSON).length;
      return {
        run: async () => withNodes(await measure(async () => { await act(async () => { option(`person:${PRI_PERSON}`)!.click(); }); await until(() => drawn() === theirs, "only their priorities"); await settle(); })),
        reset: async () => { await act(async () => { option(`person:${PRI_PERSON}`)!.click(); }); await until(() => drawn() === expected, "every priority back"); await settle(); },
      };
    }
    case "priorities-sort": {
      // Sort: Recent activity, picked from the open Sort menu; reset puts Rank back and opens the menu again.
      const openSort = async () => {
        await act(async () => { host.querySelector("[data-sort-picker]")!.dispatchEvent(new w.KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
        await until(() => !!host.ownerDocument.querySelector("[data-sort-option]"), "the Sort menu to open");
        await settle();
      };
      const pick = async (sort: string) => { await act(async () => { host.ownerDocument.querySelector<HTMLElement>(`[data-sort-option="${sort}"]`)!.click(); }); };
      await openSort();
      return {
        run: async () => withNodes(await measure(async () => { await pick("recent"); await until(() => host.querySelector("[data-sort-picker]")!.textContent === "Recent", "the new sort"); await settle(); })),
        reset: async () => { await openSort(); await pick("rank"); await until(() => host.querySelector("[data-sort-picker]")!.textContent === "Rank", "rank again"); await settle(); await openSort(); },
      };
    }
    case "priorities-type": {
      // "broker fix" typed a key at a time; reset waits out the address write, clears the box and waits out its write too.
      // The search field opens from its icon, then stays open while it has the text.
      await click("[data-priorities-search-open]");
      await until(() => !!host.querySelector("[data-priorities-search]"), "the search field to open");
      const box = () => host.querySelector<HTMLInputElement>("[data-priorities-search]")!;
      const setter = Object.getOwnPropertyDescriptor(w.HTMLInputElement.prototype, "value")!.set!;
      const key = async (value: string) => {
        await act(async () => { setter.call(box(), value); box().dispatchEvent(new w.Event("input", { bubbles: true })); });
        await settle(30);
      };
      const matching = world.rows.filter((r) => r.status === "active" && r.title.includes("broker fix")).length;
      const { SEARCH_ADDRESS_MS } = await import("../hooks/usePriorities");
      return {
        run: async () => withNodes(await measure(async () => { for (let i = 1; i <= PRI_QUERY.length; i++) await key(PRI_QUERY.slice(0, i)); await until(() => drawn() === matching, "the matching priorities"); })),
        reset: async () => {
          await settle(SEARCH_ADDRESS_MS + 100);
          await key("");
          await until(() => drawn() === expected, "every priority back");
          await settle(SEARCH_ADDRESS_MS + 100);
        },
      };
    }
    case "priorities-focus": {
      // j twice from the first priority's last stop: onto the second priority, then its first item; reset walks back.
      const focusKey = () => host.querySelector("[data-kb-focus]")?.getAttribute("data-kb-focus") ?? null;
      const key = async (k: string) => { await act(async () => { w.document.body.dispatchEvent(new w.KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true })); }); };
      let rowsSeen = 0;
      for (let presses = 0; rowsSeen < 2; presses++) {
        if (presses > 50) throw new Error(`j never reached a second priority (focus: ${focusKey()})`);
        await key("j");
        if (focusKey()?.startsWith("row:")) rowsSeen++;
      }
      await key("k");
      await settle();
      const start = focusKey();
      return {
        run: () => measure(async () => { await key("j"); await key("j"); await until(() => !!focusKey()?.startsWith("it:") && focusKey() !== start, "the second priority's item"); await settle(); }),
        reset: async () => { await key("k"); await key("k"); await until(() => focusKey() === start, "the first priority's last stop"); await settle(); },
      };
    }
    case "priorities-pane-focus":
    case "priorities-open": {
      // Opening a session from Priorities (ct-112329): a click on the first priority's first session
      // line, through the link the page draws (next-link: openInPinnedStage, then showInPane and
      // tabNavigate; unpinned, tabNavigate alone). Pinned, the press first focuses the Priorities pane
      // (StageCell's pointerdown, stageFocus), and the pick focuses the pane it opens in. Reset puts
      // the tab back where it was. The conversation's own mount is the switch workload's.
      const { stageFocus, stageNavigateLeaf } = await import("../lib/stage");
      const { tabNavigate } = await import("../src/compat/tabRouting");
      const first = world.rows[0];
      const target = `/conversation/${first.items[0].id}`;
      const back = `/conversation/${convId(2)}`;
      const at = () => w.location.pathname as string;
      const link = () => host.querySelector<HTMLAnchorElement>(`li[data-priority="${first.short_id}"] li[data-item="${first.items[0].short_id}"] [data-item-link]`)!;
      const pick = async () => { await act(async () => { link().dispatchEvent(new w.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 })); }); };
      if (mode === "priorities-pane-focus") {
        return {
          run: async () => withNodes(await measure(async () => {
            await act(async () => { stageFocus(pane.pri); });
            await pick();
            await until(() => at() === target, "the session's address");
            await settle();
          })),
          reset: async () => { await act(async () => { stageNavigateLeaf(pane.other, back, "replace"); }); await settle(); },
        };
      }
      return {
        run: async () => withNodes(await measure(async () => { await pick(); await until(() => at() === target, "the session's address"); await settle(); })),
        reset: async () => { await act(async () => { tabNavigate(PRI_PATH, "replace"); }); await settle(); },
      };
    }
    case "priorities-push-unseen": {
      // A snapshot in which only a field of row.sessions that nothing on the list draws moved: what a
      // stamp the server adds to a mapped session would push.
      const target = world.rows[40];
      return {
        run: () => measure(async () => {
          n++;
          await act(async () => { pushAnswer("priorities:list", list(world.rows.map((r) => (r === target ? { ...r, sessions: [{ ...r.sessions[0], unseen: realNow + n * 1000 } as any] } : r)))); });
          await settle();
        }),
        reset: () => settle(),
      };
    }
  }
  throw new Error(`perf harness: no /priorities workload ${mode}`);
}
