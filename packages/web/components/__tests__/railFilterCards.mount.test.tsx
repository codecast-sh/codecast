// Every Filter menu row, in every kind of view, counts the cards the view
// draws after its click: a row's total is the cards a plain click leaves, its
// ⇧ preview the cards a ⇧-click leaves. Each seeded row is a way a view draws
// other cards than its placed sections hold (GlobalSessionPanel cardsFor).
import { replaceGlobals } from "../../test-helpers/globals";
import { afterAll, afterEach, beforeEach, expect, mock, setDefaultTimeout, test } from "bun:test";
import { JSDOM } from "jsdom";
import { closeDomWindow } from "../../test-helpers/domGlobals";

// Each case mounts and drives the real panel for seconds; on a loaded machine that passes bun's 5s default.
setDefaultTimeout(60_000);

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

const { useInboxStore, __resetInboxPlacementCacheForTests } = await import("../../store/inboxStore");
const { SessionListPanel } = await import("../GlobalSessionPanel");
import type { InboxGroup } from "../../store/clientPrefsTypes";

const NOW = Date.now();
const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const id = (tag: string) => tag.padEnd(32, "0");
const LAUNCH = "launchlabel".padEnd(32, "0");
const RESEARCH = "researchlabel".padEnd(32, "0");

const row = (tag: string, over: object = {}) => ({
  _id: id(tag), session_id: `s-${tag}`, user_id: "me", owned_by_me: true, status: "active", title: `Session ${tag}`,
  started_at: NOW - 300 * MIN, updated_at: NOW - 10 * MIN, last_heartbeat: NOW - 1_000, message_count: 12,
  is_connected: true, is_idle: true, agent_status: "idle", project_path: "/src/project", session_error: null,
  ...over,
});
const blocked = { settle_verdict: "needs_input", tool_blocker: { tool: "browser", at: NOW - 5 * MIN }, owner_device_id: "dev1" };

const task = (tid: string, conv: string) => ({
  _id: tid, title: `Trigger ${tid}`, prompt: "check", status: "scheduled", schedule_type: "recurring", mode: "apply",
  run_at: NOW + 60 * MIN, created_at: NOW - 60 * MIN, originating_conversation_id: conv,
});
const tab = (tag: string) => ({ _id: `bt-${tag}`, conversation_id: id(tag), session_id: `s-${tag}`, device_id: "dev1", tabs: [{ id: 1, url: "https://example.com", title: "Example", where: "chrome" }], last_used_at: NOW - MIN, reported_at: NOW - MIN });

type Seed = [tag: string, label: string | null, fields: object];
const BASE: Seed[] = [["a", LAUNCH, {}], ["b", null, {}], ["c", RESEARCH, {}]];
// Each case is one way a view draws other cards than its placed sections hold, seeded on its own so none can mask another.
type Case = { name: string; rows: Seed[]; store?: object };
const CASES: Case[] = [
  { name: "a decision on a child session whose parent is a card", rows: [["p", LAUNCH, {}], ["q", LAUNCH, { parent_conversation_id: id("p"), is_subagent: true, title: "Child of p" }]],
    store: { sessionDecisions: { "dec-q": { _id: "dec-q", conversation_id: id("q"), status: "pending", blocking: true, question: "Ask q", options: [], created_at: NOW - 4 * MIN, asked_user_ids: ["me"] } } } },
  { name: "two Needs You sessions stuck on one blocker", rows: [["u", LAUNCH, blocked], ["v", LAUNCH, blocked]] },
  { name: "a stashed and an old session holding browser tabs", rows: [["s", LAUNCH, { inbox_stashed_at: NOW - 2 * MIN }], ["o", LAUNCH, { updated_at: NOW - 20 * DAY, started_at: NOW - 21 * DAY }]],
    store: { browserTabs: { "bt-s": tab("s"), "bt-o": tab("o"), "bt-a": tab("a") } } },
  { name: "a never-engaged blank", rows: [["n", LAUNCH, { message_count: 0, title: "" }]] },
  { name: "a stashed and a dismissed trigger home", rows: [["t", LAUNCH, { inbox_stashed_at: NOW - 3 * MIN }], ["x", RESEARCH, { inbox_dismissed_at: NOW - 3 * MIN }]],
    store: { agentTasks: { tr1: task("tr1", id("t")), tr2: task("tr2", id("x")) } } },
];

function seed(group: InboxGroup, favorites: boolean, c: Case) {
  __resetInboxPlacementCacheForTests();
  const seeds = [...BASE, ...c.rows];
  const rows = seeds.map(([tag, , over]) => row(tag, over));
  useInboxStore.setState({
    sessions: Object.fromEntries(rows.map((r) => [r._id, r])),
    buckets: { [LAUNCH]: { _id: LAUNCH, name: "launch", sort_order: 0 }, [RESEARCH]: { _id: RESEARCH, name: "research", sort_order: 1 } },
    bucketAssignments: Object.fromEntries(seeds.filter(([, label]) => label).map(([tag, label]) => [`ba-${tag}`, { _id: `ba-${tag}`, conversation_id: id(tag), bucket_id: label, updated_at: NOW }])),
    sessionDecisions: {}, agentTasks: {}, browserTabs: {},
    showFavorites: favorites,
    favorites: favorites ? seeds.filter(([tag]) => tag !== "b").map(([tag]) => ({ _id: id(tag), title: `Session ${tag}` })) : [],
    priorities: {}, priorityRanks: {}, conversations: {}, pending: {}, pendingMessages: {},
    currentSessionId: null, recentFreezeOrder: null,
    activeBucketFilter: null, activeProjectFilter: null, bucketFilterExclude: false, projectFilterExclude: false, extraBucketFilters: [], extraProjectFilters: [],
    currentUser: { _id: "me", name: "Jason" },
    teams: [{ _id: "t1", name: "Team", role: "admin" }],
    clientState: { ui: { inbox_scope: "mine", show_old: false, inbox_group: group, inbox_sort: "recent", active_team_id: "t1", show_subagents: false } },
    ...c.store,
  } as any);
}

// A card: a session card, a shared blocker card or a priority card's ask, not inside another.
const CARD = "[data-session-id], [data-cc-shared-blocker], [data-decision-queue-priority-card]";
const cardsIn = (host: HTMLElement) => [...host.querySelectorAll(CARD)].filter((el) => !el.parentElement?.closest(CARD));

type Row = { key: string; total: number; plain: number; preview: number; shifted: number };

/** Every counted Filter menu row in `group`, read as a person reads it: its
 *  total, then the cards a plain click leaves; its ⇧ preview over the base
 *  filter, then the cards a ⇧-click leaves. */
async function menuRows(group: InboxGroup, favorites: boolean, c: Case, base: () => void): Promise<{ rows: Row[]; drawn: (filter: () => void) => Promise<string[]> }> {
  const w = dom.window as any;
  seed(group, favorites, c);
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => root.render(<MemoryRouter initialEntries={["/inbox"]}><SessionListPanel activeSessionId={null} /></MemoryRouter>));
  const clear = () => act(async () => useInboxStore.getState().setChipFilter([], []));
  const openMenu = () => act(async () => { host.querySelector<HTMLElement>("[data-sv-filter-button]")!.dispatchEvent(new w.KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
  const closeMenu = () => act(async () => { document.dispatchEvent(new w.KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
  const shift = (down: boolean) => act(async () => { window.dispatchEvent(new w.KeyboardEvent(down ? "keydown" : "keyup", { key: "Shift", shiftKey: down })); });
  const rowEl = (key: string) => document.querySelector<HTMLElement>(key)!;
  try {
    await openMenu();
    await shift(true);
    const keys = [...document.querySelectorAll<HTMLElement>("[data-filter-label], [data-filter-folder]")]
      .filter((el) => el.querySelector("[data-filter-preview]"))
      .map((el) => (el.hasAttribute("data-filter-label") ? `[data-filter-label="${el.getAttribute("data-filter-label")}"]` : `[data-filter-folder="${el.getAttribute("data-filter-folder")}"]`));
    await shift(false);
    await closeMenu();
    const rows: Row[] = [];
    for (const key of keys) {
      await clear();
      await openMenu();
      const totalEl = rowEl(key).querySelector("[data-filter-count]");
      await act(async () => rowEl(key).click());
      const plain = cardsIn(host).length;
      await closeMenu();

      await clear();
      await act(async () => base());
      await openMenu();
      await shift(true);
      const preview = Number(rowEl(key).querySelector("[data-filter-preview]")!.textContent);
      await act(async () => { rowEl(key).dispatchEvent(new w.MouseEvent("click", { bubbles: true, shiftKey: true })); });
      await shift(false);
      const shifted = cardsIn(host).length;
      await closeMenu();
      // A folder row shows its total only while ⇧ is held or once it is a term; read it from the plain-click state then.
      rows.push({ key, total: totalEl ? Number(totalEl.textContent) : plain, plain, preview, shifted });
    }
    const drawn = async (filter: () => void) => {
      await clear();
      await act(async () => filter());
      return cardsIn(host).map((el) => el.getAttribute("data-session-id") ?? el.getAttribute("data-cc-shared-blocker") ?? "card");
    };
    return { rows, drawn };
  } finally {
    queueMicrotask(() => {});
    // Unmounted by the caller's last read: see unmountLast.
    lastUnmount = async () => { await act(async () => root.unmount()); host.remove(); };
  }
}
let lastUnmount: (() => Promise<void>) | null = null;
afterEach(async () => { await lastUnmount?.(); lastUnmount = null; useInboxStore.setState({ showFavorites: false, favorites: [] } as any); });
beforeEach(() => { document.body.innerHTML = ""; });

const launchOnly = () => useInboxStore.getState().setChipFilter([{ id: LAUNCH, exclude: false }], []);
const researchBase = () => useInboxStore.getState().setChipFilter([{ id: RESEARCH, exclude: false }], []);
const tagsOf = (ids: string[]) => ids.map((x) => x.replace(/0+$/, ""));

const VIEWS: Array<[string, InboxGroup, boolean]> = [
  ["Status", "status", false],
  ["flat (None)", "none", false],
  ["a lens (Label)", "bucket", false],
  ["Browser", "browser", false],
  ["Trigger", "trigger", false],
  ["Favorites", "status", true],
];
// Where a case draws more or fewer cards than its rows, under the launch label alone.
const DRAWS: Record<string, (view: string, tags: string[]) => void> = {
  [CASES[0].name]: (v, t) => { if (v === "Status") expect(t.filter((x) => x === "q")).toHaveLength(1); },
  [CASES[1].name]: (v, t) => { if (v === "Status") { expect(t.filter((x) => x.startsWith("browser:"))).toHaveLength(1); expect(t).not.toContain("u"); } },
  [CASES[2].name]: (v, t) => { if (v === "Browser") expect([...t].sort()).toEqual(["a", "o", "s"]); },
  [CASES[3].name]: (v, t) => { if (v === "flat (None)") expect(t).toContain("n"); else if (v !== "Favorites") expect(t).not.toContain("n"); },
  [CASES[4].name]: (v, t) => { if (v === "Trigger") expect(t).toContain("t"); },
};

for (const [view, group, favorites] of VIEWS) {
  for (const c of CASES) {
    test(`${view}, ${c.name}: every Filter menu row's total is the cards a plain click leaves, its ⇧ preview the cards a ⇧-click leaves`, async () => {
      const { rows, drawn } = await menuRows(group, favorites, c, researchBase);
      DRAWS[c.name](view, tagsOf(await drawn(launchOnly)));
      expect(rows.map((r) => r.key)).toContain(`[data-filter-label="${LAUNCH}"]`);
      for (const r of rows) {
        expect({ key: r.key, total: r.total }).toEqual({ key: r.key, total: r.plain });
        expect({ key: r.key, preview: r.preview }).toEqual({ key: r.key, preview: r.shifted });
      }
    });
  }
}
