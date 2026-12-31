// Every Group × Sort pair, drawn by the WHOLE panel over a seeded store, lists
// its cards in exactly the order Ctrl+J/K walks them (computeVisualOrder), and
// in the order the pair promises: None + Priority one flat list by rank,
// Created by creation, Oldest first reversed.
import { replaceGlobals } from "../../test-helpers/globals";
import { afterAll, beforeEach, expect, mock, test } from "bun:test";
import { JSDOM } from "jsdom";
import { closeDomWindow } from "../../test-helpers/domGlobals";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "https://app.test/inbox", pretendToBeVisual: true });
const restoreGlobals = replaceGlobals({
  window: dom.window,
  document: dom.window.document,
  navigator: dom.window.navigator,
  HTMLElement: dom.window.HTMLElement,
  HTMLButtonElement: dom.window.HTMLButtonElement,
  HTMLInputElement: dom.window.HTMLInputElement,
  Element: dom.window.Element,
  Node: dom.window.Node,
  Event: dom.window.Event,
  CustomEvent: dom.window.CustomEvent,
  MouseEvent: dom.window.MouseEvent,
  PointerEvent: (dom.window as any).PointerEvent ?? dom.window.MouseEvent,
  KeyboardEvent: dom.window.KeyboardEvent,
  FocusEvent: dom.window.FocusEvent,
  DOMRect: dom.window.DOMRect,
  MutationObserver: dom.window.MutationObserver,
  ResizeObserver: class { observe() {} disconnect() {} },
  IntersectionObserver: class { observe() {} unobserve() {} disconnect() {} },
  getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
  requestAnimationFrame: dom.window.requestAnimationFrame.bind(dom.window),
  cancelAnimationFrame: dom.window.cancelAnimationFrame.bind(dom.window),
  IS_REACT_ACT_ENVIRONMENT: true,
});
dom.window.HTMLElement.prototype.scrollTo = () => {};
afterAll(() => {
  closeDomWindow(dom);
  restoreGlobals();
});

// Only the transports are faked; the panel, the cards, the hooks and the store are real.
const client = { query: async () => null, mutation: async () => null, connectionState: () => ({ isWebSocketConnected: true }), subscribeToConnectionState: () => () => {} };
const convexReact = await import("convex/react");
mock.module("convex/react", () => ({
  ...convexReact,
  useQuery: () => undefined,
  useQueries: () => ({}),
  useMutation: () => async () => undefined,
  useAction: () => async () => undefined,
  useConvex: () => client,
}));
const navigation = await import("next/navigation");
mock.module("next/navigation", () => ({
  ...navigation,
  useRouter: () => ({ push: () => {}, replace: () => {}, prefetch: () => {}, back: () => {} }),
  usePathname: () => "/inbox",
  useSearchParams: () => new URLSearchParams(),
}));
mock.module("next/link", () => ({
  default: ({ href, children, ...props }: any) => <a href={href} {...props}>{children}</a>,
}));

const React = await import("react");
const { createRoot } = await import("react-dom/client");
const { MemoryRouter } = await import("react-router");
const act: <T>(cb: () => T | Promise<T>) => Promise<T> = (React as any).act;

const { useInboxStore, computeVisualOrder, __resetInboxPlacementCacheForTests } = await import("../../store/inboxStore");
const { SessionListPanel } = await import("../GlobalSessionPanel");
import type { InboxGroup, InboxSort } from "../../store/clientPrefsTypes";

const NOW = Date.now();
const MIN = 60_000;
const id = (tag: string) => tag.padEnd(32, "0");
const LAUNCH = "launchlabel".padEnd(32, "0");
const RESEARCH = "researchlabel".padEnd(32, "0");

// Created order and activity order disagree on purpose, and so does rank.
// [tag, created minutes ago, active minutes ago, priority, label, state]
const SEEDS: Array<[string, number, number, string | null, string | null, "idle" | "asks" | "pinned"]> = [
  ["a", 300, 2, "p2", LAUNCH, "idle"],
  ["b", 10, 50, "p1", LAUNCH, "idle"],
  ["c", 200, 5, null, RESEARCH, "idle"],
  ["d", 40, 30, "p3", null, "idle"],
  ["e", 500, 8, "p1", RESEARCH, "asks"],
  ["f", 20, 90, null, LAUNCH, "asks"],
  ["g", 90, 15, "p2", null, "asks"],
  ["h", 150, 3, "p3", LAUNCH, "pinned"],
  ["i", 60, 120, null, null, "idle"],
];

function row(tag: string, created: number, active: number, priority: string | null, state: string) {
  return {
    _id: id(tag),
    session_id: `s-${tag}`,
    user_id: "me",
    owned_by_me: true,
    status: "active",
    title: `Session ${tag}`,
    started_at: NOW - created * MIN,
    updated_at: NOW - active * MIN,
    last_heartbeat: NOW - 1_000,
    message_count: 12,
    is_connected: true,
    is_idle: true,
    agent_status: "idle",
    project_path: "/src/project",
    session_error: null,
    ...(priority ? { priority_id: priority } : {}),
    ...(state === "asks" ? { awaiting_input: true } : {}),
    ...(state === "pinned" ? { is_pinned: true } : {}),
  };
}

const priority = (_id: string, ai_rank: number) => ({
  _id, short_id: _id, title: _id, ai_rank, person_pos: null, workspace: "team:t1", last_active_at: 0, user_id: "me", status: "active", mine: true, counts: { critical_done: 0, critical_total: 1 }, items: [], steps: [],
});

function seed(group: InboxGroup, sort: InboxSort, oldestFirst: boolean) {
  __resetInboxPlacementCacheForTests();
  const rows = SEEDS.map(([tag, created, active, pri, , state]) => row(tag, created, active, pri, state));
  useInboxStore.setState({
    sessions: Object.fromEntries(rows.map((r) => [r._id, r])),
    buckets: {
      [LAUNCH]: { _id: LAUNCH, name: "launch", sort_order: 0 },
      [RESEARCH]: { _id: RESEARCH, name: "research", sort_order: 1 },
    },
    bucketAssignments: Object.fromEntries(
      SEEDS.filter(([, , , , label]) => label).map(([tag, , , , label]) => [`ba-${tag}`, { _id: `ba-${tag}`, conversation_id: id(tag), bucket_id: label, updated_at: NOW }]),
    ),
    priorities: { p1: priority("p1", 1), p2: priority("p2", 2), p3: priority("p3", 3) },
    priorityRanks: {},
    conversations: {},
    pending: {},
    pendingMessages: {},
    sessionDecisions: {},
    currentSessionId: null,
    recentFreezeOrder: null,
    activeBucketFilter: null, activeProjectFilter: null, bucketFilterExclude: false, projectFilterExclude: false, extraBucketFilters: [], extraProjectFilters: [],
    currentUser: { _id: "me", name: "Jason" },
    teams: [{ _id: "t1", name: "Team", role: "admin", features: { priorities: true } }],
    clientState: { ui: { inbox_scope: "mine", show_old: true, inbox_group: group, inbox_sort: sort, inbox_sort_oldest_first: oldestFirst, active_team_id: "t1" } },
  } as any);
}

async function drawnOrder(): Promise<string[]> {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => root.render(<MemoryRouter initialEntries={["/inbox"]}><SessionListPanel activeSessionId={null} /></MemoryRouter>));
  const order = [...host.querySelectorAll("[data-session-id]")].map((el) => el.getAttribute("data-session-id")!);
  // The walk as Ctrl+J/K takes it while the panel is up (it publishes what it draws).
  lastWalk = computeVisualOrder(useInboxStore.getState() as any).map((s) => s._id);
  await act(async () => root.unmount());
  host.remove();
  return order;
}

let lastWalk: string[] = [];
/** The walk read during the last drawnOrder(). */
const walkOrder = () => lastWalk;
const tagOf = (sid: string) => sid.replace(/0+$/, "");

beforeEach(() => { document.body.innerHTML = ""; });

const PAIRS: Array<[InboxGroup, InboxSort, boolean]> = [];
for (const group of ["none", "status", "bucket"] as InboxGroup[]) {
  for (const sort of ["recent", "created", "priority"] as InboxSort[]) {
    PAIRS.push([group, sort, false]);
    if (sort !== "priority") PAIRS.push([group, sort, true]);
  }
}

for (const [group, sort, oldestFirst] of PAIRS) {
  test(`${group} + ${sort}${oldestFirst ? " (oldest first)" : ""}: the panel draws the order Ctrl+J/K walks`, async () => {
    seed(group, sort, oldestFirst);
    const drawn = await drawnOrder();
    expect(drawn.length).toBe(SEEDS.length);
    expect(drawn.map(tagOf)).toEqual(walkOrder().map(tagOf));
  });
}

// A filter mixing kinds (launch AND Top 3) narrows every pair the same way on screen and in the walk.
for (const [group, sort, oldestFirst] of PAIRS) {
  test(`${group} + ${sort}${oldestFirst ? " (oldest first)" : ""} under launch + Top 3: the same order on screen and in the walk`, async () => {
    seed(group, sort, oldestFirst);
    useInboxStore.getState().setChipFilter([{ id: LAUNCH, exclude: false }], [{ id: "pr:3", path: null, exclude: false }]);
    const drawn = await drawnOrder();
    expect([...drawn.map(tagOf)].sort()).toEqual(["a", "b", "h"]);
    expect(drawn.map(tagOf)).toEqual(walkOrder().map(tagOf));
  });
}

test("None + Priority is one flat list by rank, unranked after in recent order", async () => {
  seed("none", "priority", false);
  expect((await drawnOrder()).map(tagOf)).toEqual(["e", "b", "a", "g", "h", "d", "c", "f", "i"]);
});

test("None + Date created lists by creation, newest first, and flips for oldest first", async () => {
  seed("none", "created", false);
  const newest = (await drawnOrder()).map(tagOf);
  expect(newest).toEqual(["b", "f", "d", "i", "g", "h", "c", "a", "e"]);
  seed("none", "created", true);
  expect((await drawnOrder()).map(tagOf)).toEqual([...newest].reverse());
});

test("Label + Date created: each label's group in creation order", async () => {
  seed("bucket", "created", false);
  const drawn = (await drawnOrder()).map(tagOf);
  const launch = drawn.filter((t) => ["a", "b", "f", "h"].includes(t));
  // The pinned row leads its group; the rest by creation, newest first.
  expect(launch).toEqual(["h", "b", "f", "a"]);
});

test("Status + Priority draws the same as the legacy Priorities view", async () => {
  seed("status", "priority", false);
  const split = await drawnOrder();
  __resetInboxPlacementCacheForTests();
  useInboxStore.setState((s: any) => ({ clientState: { ui: { inbox_scope: "mine", show_old: true, inbox_view_mode: "priorities", active_team_id: "t1" } } }));
  expect(await drawnOrder()).toEqual(split);
});

test("an account with only the legacy Status view and a leftover oldest-first flag: sections stay newest first, as the walk walks them", async () => {
  seed("status", "recent", false);
  const newest = await drawnOrder();
  __resetInboxPlacementCacheForTests();
  // The prefs as an older client left them: no inbox_group or inbox_sort, and
  // the flag from once trying Oldest first in a flat view, which main never
  // applied to the status sections.
  useInboxStore.setState({ clientState: { ui: { inbox_scope: "mine", show_old: true, inbox_view_mode: "grouped", inbox_sort_oldest_first: true, active_team_id: "t1" } } } as any);
  const legacy = await drawnOrder();
  expect(legacy).toEqual(walkOrder());
  expect(legacy).toEqual(newest);
  // Chosen, it still has no say under Status + Recent: the sections keep their queue order (arrangeHasDirection).
  await act(async () => useInboxStore.getState().setInboxOldestFirst(true));
  expect(await drawnOrder()).toEqual(newest);
  expect(newest).toEqual(walkOrder());
  // Under Status + Created it applies: Done (a … i) runs backwards.
  await act(async () => useInboxStore.getState().setInboxSort("created"));
  const created = await drawnOrder();
  await act(async () => useInboxStore.getState().setInboxOldestFirst(false));
  const createdNewest = await drawnOrder();
  const within = (order: string[], tags: string[]) => order.map(tagOf).filter((t) => tags.includes(t));
  expect(within(created, ["a", "b", "c", "d", "i"])).toEqual(within(createdNewest, ["a", "b", "c", "d", "i"]).reverse());
});

test("the Sort menu offers Newest/Oldest first except under Status + Recent and Priority", async () => {
  const w = dom.window as any;
  const offered = async (group: InboxGroup, sort: InboxSort) => {
    seed(group, sort, false);
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    await act(async () => root.render(<MemoryRouter initialEntries={["/inbox"]}><SessionListPanel activeSessionId={null} /></MemoryRouter>));
    await act(async () => { host.querySelector<HTMLElement>("[data-sv-sort-menu]")!.dispatchEvent(new w.KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
    const rows = document.querySelectorAll("[data-sort-direction]").length;
    await act(async () => root.unmount());
    host.remove();
    return rows;
  };
  expect(await offered("status", "recent")).toBe(0);
  expect(await offered("status", "priority")).toBe(0);
  expect(await offered("status", "created")).toBe(2);
  expect(await offered("none", "recent")).toBe(2);
  expect(await offered("bucket", "recent")).toBe(2);
});

// The Project view: a, b and c are filed under a project, d and e share one
// folder, f g and h another, i a third. By folder those are three groups by
// size; together they are one "other" group. The Group menu picks between them
// and the panel keeps drawing what Ctrl+J/K walks.
test("Project view: the Group menu files sessions with no project by folder or together, and the walk follows", async () => {
  const w = dom.window as any;
  seed("project", "recent", false);
  const folders: Record<string, string> = { d: "/src/one", e: "/src/one", f: "/src/two", g: "/src/two", h: "/src/two", i: "/src/three" };
  useInboxStore.setState((st: any) => ({
    projects: { pj1: { _id: "pj1", title: "Launch app" } },
    sessions: Object.fromEntries(Object.entries(st.sessions as Record<string, any>).map(([k, r]) => {
      const tag = String(r.session_id).slice(2);
      return [k, folders[tag] ? { ...r, project_path: folders[tag], git_root: folders[tag] } : { ...r, project_id: "pj1" }];
    })),
  }));
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => root.render(<MemoryRouter initialEntries={["/inbox"]}><SessionListPanel activeSessionId={null} /></MemoryRouter>));
  const drawn = () => [...host.querySelectorAll("[data-session-id]")].map((el) => tagOf(el.getAttribute("data-session-id")!));
  const walked = () => computeVisualOrder(useInboxStore.getState() as any).map((x) => tagOf(x._id));
  const byFolder = drawn();
  expect(byFolder.slice(0, 3).sort()).toEqual(["a", "b", "c"]);
  expect(byFolder.slice(3).sort()).toEqual(["d", "e", "f", "g", "h", "i"]);
  expect(byFolder.slice(3, 6).sort()).toEqual(["f", "g", "h"]);
  expect(byFolder).toEqual(walked());

  const open = async () => { await act(async () => { host.querySelector<HTMLElement>("[data-sv-group-menu]")!.dispatchEvent(new w.KeyboardEvent("keydown", { key: "Enter", bubbles: true })); }); };
  await open();
  const options = [...document.querySelectorAll("[data-no-project-option]")].map((el) => el.getAttribute("data-no-project-option"));
  expect(options).toEqual(["folder", "together"]);
  await act(async () => { document.querySelector<HTMLElement>('[data-no-project-option="together"]')!.dispatchEvent(new w.MouseEvent("click", { bubbles: true })); });
  expect(useInboxStore.getState().clientState.ui?.inbox_no_project).toBe("together");
  const together = drawn();
  // Six sessions in one other group outweigh the three filed ones, so it leads.
  expect(together.slice(0, 6).sort()).toEqual(["d", "e", "f", "g", "h", "i"]);
  expect(together.slice(6).sort()).toEqual(["a", "b", "c"]);
  expect(together).toEqual(walked());
  await act(async () => root.unmount());
  host.remove();
});

// Authored decisions on a, c and i, asked in an order unlike their activity:
// the queue numbers them i, c, a while placement files them a, c, i.
function seedDecisions() {
  const ask = (tag: string, askedMinAgo: number) => ({
    _id: `dec-${tag}`, conversation_id: id(tag), status: "pending", blocking: true, question: `Ask ${tag}`, options: [], created_at: NOW - askedMinAgo * MIN, asked_user_ids: ["me"],
  });
  useInboxStore.setState({ sessionDecisions: { "dec-i": ask("i", 100), "dec-c": ask("c", 50), "dec-a": ask("a", 5) } } as any);
}

for (const [group, sort, oldestFirst] of PAIRS) {
  test(`${group} + ${sort}${oldestFirst ? " (oldest first)" : ""} with authored decisions: Ctrl+J/K walks the Decisions section as drawn`, async () => {
    seed(group, sort, oldestFirst);
    seedDecisions();
    const drawn = await drawnOrder();
    expect(drawn.map(tagOf)).toEqual(walkOrder().map(tagOf));
  });
}

test("Status + Recent with authored decisions: the section draws the queue's numbered order, and the walk follows it", async () => {
  seed("status", "recent", false);
  seedDecisions();
  const drawn = (await drawnOrder()).map(tagOf);
  // The queue's order (longest waiting first), not placement's (a, c, i by activity).
  expect(drawn.filter((t) => ["a", "c", "i"].includes(t))).toEqual(["i", "c", "a"]);
  expect(drawn).toEqual(walkOrder().map(tagOf));
});

// The Filter menu's launch row, read the way a person reads it: its total,
// then the cards a plain click leaves; its ⇧ preview, then the cards a ⇧-click
// leaves. `setup` runs on the seeded store before the panel mounts.
async function launchCounts(group: InboxGroup, setup: (st: any) => object) {
  const w = dom.window as any;
  seed(group, "recent", false);
  useInboxStore.setState(setup(useInboxStore.getState()) as any);
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => root.render(<MemoryRouter initialEntries={["/inbox"]}><SessionListPanel activeSessionId={null} /></MemoryRouter>));
  const cards = () => [...new Set([...host.querySelectorAll("[data-session-id]")].filter((el) => !el.parentElement?.closest("[data-session-id]")).map((el) => tagOf(el.getAttribute("data-session-id")!)))].sort();
  const openMenu = () => act(async () => { host.querySelector<HTMLElement>("[data-sv-filter-button]")!.dispatchEvent(new w.KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
  const labelRow = () => document.querySelector<HTMLElement>(`[data-filter-label="${LAUNCH}"]`)!;
  const before = useInboxStore.getState() as any;
  const baseFilter = { labels: [...(before.extraBucketFilters ?? [])], active: before.activeBucketFilter };
  try {
    await openMenu();
    const total = Number(labelRow().querySelector("[data-filter-count]")!.textContent);
    await act(async () => labelRow().click());
    const plain = cards();

    await act(async () => useInboxStore.getState().setChipFilter(baseFilter.active ? [{ id: baseFilter.active, exclude: false }, ...baseFilter.labels] : [], []));
    await openMenu();
    await act(async () => { window.dispatchEvent(new w.KeyboardEvent("keydown", { key: "Shift", shiftKey: true })); });
    const preview = Number(labelRow().querySelector("[data-filter-preview]")!.textContent);
    await act(async () => { labelRow().dispatchEvent(new w.MouseEvent("click", { bubbles: true, shiftKey: true })); });
    await act(async () => { window.dispatchEvent(new w.KeyboardEvent("keyup", { key: "Shift", shiftKey: false })); });
    return { total, plain, preview, shifted: cards() };
  } finally {
    await act(async () => root.unmount());
    host.remove();
    await act(async () => useInboxStore.setState({ showFavorites: false, favorites: [] } as any));
  }
}

// A subagent nested under i matches launch while i does not: the list keeps
// i's card for it (chipFilterSection), and every count the Filter menu shows
// is that many cards, for a plain click and for a ⇧-click alike.
for (const group of ["none", "status", "bucket"] as InboxGroup[]) test(`${group}: a card kept by its nested session counts in the Filter menu's totals and ⇧ previews`, async () => {
  const sub = { ...row("j", 30, 1, null, "idle"), parent_conversation_id: id("i"), is_subagent: true, title: "Sub of i" };
  const c = await launchCounts(group, (st) => ({
    sessions: { ...st.sessions, [sub._id]: sub },
    bucketAssignments: { ...st.bucketAssignments, "ba-j": { _id: "ba-j", conversation_id: sub._id, bucket_id: LAUNCH, updated_at: NOW } },
    clientState: { ui: { ...st.clientState.ui, show_subagents: false } },
  }));
  // a, b, f, h carry the label; i stays for its subagent.
  expect(c.plain).toEqual(["a", "b", "f", "h", "i"]);
  expect(c.total).toBe(5);
  expect(c.preview).toBe(5);
  expect(c.shifted.length).toBe(5);
});

// A snoozed session in launch: Status draws it under Sleeping, the other views
// leave it out, and in each the menu counts what that view draws.
for (const group of ["none", "status", "bucket"] as InboxGroup[]) test(`${group}: a snoozed session counts exactly where the view draws it`, async () => {
  const k = { ...row("k", 70, 4, null, "idle"), inbox_snoozed_until: NOW + 60 * MIN };
  const c = await launchCounts(group, (st) => ({
    sessions: { ...st.sessions, [k._id]: k },
    bucketAssignments: { ...st.bucketAssignments, "ba-k": { _id: "ba-k", conversation_id: k._id, bucket_id: LAUNCH, updated_at: NOW } },
  }));
  expect(c.plain).toEqual(group === "status" ? ["a", "b", "f", "h", "k"] : ["a", "b", "f", "h"]);
  expect(c.total).toBe(c.plain.length);
  expect(c.preview).toBe(c.shifted.length);
  expect(c.shifted).toEqual(c.plain);
});

// Favorites applies both filter axes, so its label rows count true too.
test("Favorites: a label filter narrows the favorites, and the counts are its cards", async () => {
  const c = await launchCounts("status", (st) => ({
    showFavorites: true,
    favorites: ["a", "c", "h", "i"].map((t) => ({ _id: id(t), title: st.sessions[id(t)].title })),
  }));
  expect(c.plain).toEqual(["a", "h"]);
  expect(c.total).toBe(2);
  expect(c.preview).toBe(2);
  expect(c.shifted).toEqual(["a", "h"]);
});

// Ctrl+J/K in Favorites walks the cards the view draws under a label filter (store favoriteSections).
test("Favorites under a label filter: Ctrl+J/K walks the cards drawn", async () => {
  seed("status", "recent", false);
  useInboxStore.setState({ showFavorites: true, favorites: ["a", "c", "h", "i"].map((t) => ({ _id: id(t), title: `Session ${t}` })) } as any);
  useInboxStore.getState().setChipFilter([{ id: LAUNCH, exclude: false }], []);
  try {
    const drawn = await drawnOrder();
    expect(drawn.map(tagOf)).toEqual(["h", "a"]);
    expect(walkOrder().map(tagOf)).toEqual(drawn.map(tagOf));
  } finally {
    useInboxStore.setState({ showFavorites: false, favorites: [] } as any);
  }
});
