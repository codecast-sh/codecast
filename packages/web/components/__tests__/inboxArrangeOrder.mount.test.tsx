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
const client = { query: async () => null, mutation: async () => null };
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
    ...(priority ? { priority_id: priority, priority_step_key: "s1" } : {}),
    ...(state === "asks" ? { awaiting_input: true } : {}),
    ...(state === "pinned" ? { is_pinned: true } : {}),
  };
}

const priority = (_id: string, ai_rank: number) => ({
  _id, short_id: _id, title: _id, ai_rank, person_pos: null, workspace: "team:t1", last_active_at: 0, user_id: "me", status: "active", mine: true, counts: { critical_done: 0, critical_total: 1 }, steps: [{ key: "s1", title: "One", tier: "critical", tier_set_by: "pass", refs: [], done: false }],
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

test("an account with only the legacy Status view and oldest first: every status section reversed, as the walk walks it", async () => {
  seed("status", "recent", false);
  const newest = await drawnOrder();
  __resetInboxPlacementCacheForTests();
  // The prefs as an older client left them: no inbox_group or inbox_sort.
  useInboxStore.setState({ clientState: { ui: { inbox_scope: "mine", show_old: true, inbox_view_mode: "grouped", inbox_sort_oldest_first: true, active_team_id: "t1" } } } as any);
  const oldest = await drawnOrder();
  expect(oldest).toEqual(walkOrder());
  // Decisions (e, f, g) and Done (a … i) each run backwards; Pinned (h) keeps its place.
  const within = (order: string[], tags: string[]) => order.map(tagOf).filter((t) => tags.includes(t));
  expect(within(oldest, ["e", "f", "g"])).toEqual(within(newest, ["e", "f", "g"]).reverse());
  expect(within(oldest, ["a", "b", "c", "d", "i"])).toEqual(within(newest, ["a", "b", "c", "d", "i"]).reverse());
  expect(oldest.map(tagOf).indexOf("h")).toBe(newest.map(tagOf).indexOf("h"));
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

// A subagent nested under i matches launch while i does not: the list keeps
// i's card for it (chipFilterSection), and every count the Filter menu shows
// is that many cards, for a plain click and for a ⇧-click alike.
test("a card kept by its nested session counts in the Filter menu's totals and ⇧ previews", async () => {
  const w = dom.window as any;
  seed("none", "recent", false);
  const st = useInboxStore.getState() as any;
  const sub = { ...row("j", 30, 1, null, "idle"), parent_conversation_id: id("i"), is_subagent: true, title: "Sub of i" };
  useInboxStore.setState({
    sessions: { ...st.sessions, [sub._id]: sub },
    bucketAssignments: { ...st.bucketAssignments, "ba-j": { _id: "ba-j", conversation_id: sub._id, bucket_id: LAUNCH, updated_at: NOW } },
    clientState: { ui: { ...st.clientState.ui, show_subagents: false } },
  } as any);
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => root.render(<MemoryRouter initialEntries={["/inbox"]}><SessionListPanel activeSessionId={null} /></MemoryRouter>));
  const cards = () => [...new Set([...host.querySelectorAll("[data-session-id]")].filter((el) => !el.parentElement?.closest("[data-session-id]")).map((el) => tagOf(el.getAttribute("data-session-id")!)))].sort();
  const openMenu = () => act(async () => { host.querySelector<HTMLElement>("[data-sv-filter-button]")!.dispatchEvent(new w.KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
  const labelRow = (b: string) => document.querySelector<HTMLElement>(`[data-filter-label="${b}"]`)!;
  const { placeInboxRows } = await import("../../store/inboxStore");
  const pl = placeInboxRows(useInboxStore.getState() as any);
  console.log("DEBUG", [...pl.subsByParent.entries()].map(([k, v]) => [tagOf(k), v.map((x) => tagOf(x._id))]), pl.sorted.map((x) => tagOf(x._id)));
  try {
    await openMenu();
    const total = Number(labelRow(LAUNCH).querySelector("[data-filter-count]")!.textContent);
    await act(async () => labelRow(LAUNCH).click());
    // a, b, f, h carry the label; i stays for its subagent.
    expect(cards()).toEqual(["a", "b", "f", "h", "i"]);
    expect(total).toBe(5);

    await act(async () => useInboxStore.getState().setChipFilter([], []));
    await openMenu();
    await act(async () => { window.dispatchEvent(new w.KeyboardEvent("keydown", { key: "Shift", shiftKey: true })); });
    const preview = Number(labelRow(LAUNCH).querySelector("[data-filter-preview]")!.textContent);
    await act(async () => { labelRow(LAUNCH).dispatchEvent(new w.MouseEvent("click", { bubbles: true, shiftKey: true })); });
    await act(async () => { window.dispatchEvent(new w.KeyboardEvent("keyup", { key: "Shift", shiftKey: false })); });
    expect(cards().length).toBe(preview);
    expect(preview).toBe(5);
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});
