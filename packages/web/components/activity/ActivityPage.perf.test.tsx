// The Activity page on a large team's cache (ct-108159): pressing a face, and
// a teammate's row changing while the person only reads, must cost what the
// change touches, not the whole loaded feed. The world is a busy account's
// size: 1,200 team sessions over ~5 days from 30 people, 1,000 of the
// viewer's own, 3,000 git events and 2,000 tasks, mounted for real (jsdom,
// the real store and page). Counts, not times, so a slow machine passes the
// same as a fast one:
//   - a filter change builds no date formatter per item: the day key of every
//     loaded item (groupActivity's dayKeyOf, toLocaleDateString) and the clock
//     of every drawn row (ActivityParts, toLocaleTimeString) each built one,
//     tens of microseconds apiece, on every press: 2,801 for one press here;
//   - one teammate row changing re-renders that row's group, not every day
//     group and every PR chip on the page (the idle page's repeated long
//     frames: the live feed pushes every second or two).
import { afterAll, describe, expect, mock, setSystemTime, spyOn, test } from "bun:test";
import { JSDOM } from "jsdom";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { replaceGlobals } from "../../test-helpers/globals";
import { closeDomWindow } from "../../test-helpers/domGlobals";

const dom = new JSDOM("<!doctype html><html class=\"modern-style\"><body></body></html>", { url: "https://app.test/team/activity", pretendToBeVisual: true });
const restore = replaceGlobals({
  window: dom.window, document: dom.window.document, navigator: dom.window.navigator,
  location: dom.window.location, history: dom.window.history, localStorage: dom.window.localStorage, sessionStorage: dom.window.sessionStorage,
  HTMLElement: dom.window.HTMLElement, HTMLButtonElement: dom.window.HTMLButtonElement, HTMLAnchorElement: dom.window.HTMLAnchorElement,
  SVGElement: dom.window.SVGElement, Element: dom.window.Element, Node: dom.window.Node, DocumentFragment: dom.window.DocumentFragment,
  Event: dom.window.Event, CustomEvent: dom.window.CustomEvent, MouseEvent: dom.window.MouseEvent, PointerEvent: dom.window.MouseEvent,
  KeyboardEvent: dom.window.KeyboardEvent, FocusEvent: dom.window.FocusEvent,
  MutationObserver: dom.window.MutationObserver, getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
  matchMedia: (q: string) => ({ matches: false, media: q, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, onchange: null, dispatchEvent: () => false }),
  requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(0), 0),
  cancelAnimationFrame: (id: number) => clearTimeout(id),
  IS_REACT_ACT_ENVIRONMENT: true,
  ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
  indexedDB: new IDBFactory(), IDBKeyRange,
});
const midday = new Date(); midday.setHours(12, 0, 0, 0);
setSystemTime(midday);

// Which components rendered in a commit, through the hook React DevTools
// attaches by (perf/harness.tsx counts the same way): a fiber that did work
// carries the PerformedWork flag (1); one new since the last commit mounted.
let rendered = new Map<string, number>();
let lastCurrent = new WeakSet<object>();
const typeName = (t: any) => typeof t === "string" ? null : t?.displayName || t?.name || t?.type?.displayName || t?.type?.name || null;
const prevHook = (globalThis as any).__REACT_DEVTOOLS_GLOBAL_HOOK__;
(globalThis as any).__REACT_DEVTOOLS_GLOBAL_HOOK__ = {
  supportsFiber: true, renderers: new Map(), inject: () => 1, checkDCE() {}, onScheduleFiberRoot() {}, onCommitFiberUnmount() {}, onPostCommitFiberRoot() {},
  onCommitFiberRoot(_id: number, fiberRoot: any) {
    const stack = [fiberRoot.current];
    const seen = new WeakSet<object>();
    while (stack.length) {
      const f = stack.pop();
      seen.add(f);
      if (f.alternate && f.flags & 1 && !lastCurrent.has(f)) { const name = typeName(f.elementType) ?? typeName(f.type); if (name) rendered.set(name, (rendered.get(name) ?? 0) + 1); }
      if (f.child) stack.push(f.child);
      if (f.sibling) stack.push(f.sibling);
    }
    lastCurrent = seen;
  },
};
afterAll(() => { closeDomWindow(dom); restore(); setSystemTime(); (globalThis as any).__REACT_DEVTOOLS_GLOBAL_HOOK__ = prevHook; });

const convexReact = { ...(await import("convex/react")) };
const client = { query: async () => ({ conversations: [], nextCursor: null }), mutation: async () => null };
mock.module("convex/react", () => ({ ...convexReact, useQuery: () => undefined, useQueries: () => ({}), useConvex: () => client, useMutation: () => async () => null }));
const shell = { ...(await import("../DashboardLayout")) };
mock.module("../DashboardLayout", () => ({ ...shell, DashboardLayout: ({ children }: { children: unknown }) => children }));

const React = await import("react");
const { act } = React;
const { createRoot } = await import("react-dom/client");
const { MemoryRouter, useLocation } = await import("react-router");
const cache = await import("../../store/idbCache");
let hydrated!: () => void;
const hydration = new Promise<void>((resolve) => { hydrated = resolve; });
const setHydrating = cache.setHydrating;
const hydrationSpy = spyOn(cache, "setHydrating").mockImplementation((value) => { setHydrating(value); if (!value) hydrated(); });
const { useInboxStore } = await import("../../store/inboxStore");
await hydration;
hydrationSpy.mockRestore();
const { ThemeContext } = await import("../ThemeProvider");
const { default: TeamActivityPage } = await import("../../app/team/activity/page");

// Every date formatter built while an action runs: a `new Intl.DateTimeFormat`
// and every `toLocale*String` on a Date, which builds one inside (a formatter
// made once and reused costs neither).
let formatters = 0;
const RealDTF = Intl.DateTimeFormat;
const CountingDTF = function (this: unknown, ...args: any[]) { formatters += 1; return new (RealDTF as any)(...args); } as unknown as typeof Intl.DateTimeFormat;
Object.assign(CountingDTF, RealDTF);
(CountingDTF as any).prototype = RealDTF.prototype;
(CountingDTF as any).supportedLocalesOf = RealDTF.supportedLocalesOf;
const realLocale = { date: Date.prototype.toLocaleDateString, time: Date.prototype.toLocaleTimeString, both: Date.prototype.toLocaleString };
Intl.DateTimeFormat = CountingDTF;
Date.prototype.toLocaleDateString = function (this: Date, ...a: any[]) { formatters += 1; return realLocale.date.apply(this, a as any); };
Date.prototype.toLocaleTimeString = function (this: Date, ...a: any[]) { formatters += 1; return realLocale.time.apply(this, a as any); };
Date.prototype.toLocaleString = function (this: Date, ...a: any[]) { formatters += 1; return realLocale.both.apply(this, a as any); };
afterAll(() => {
  Intl.DateTimeFormat = RealDTF;
  Date.prototype.toLocaleDateString = realLocale.date;
  Date.prototype.toLocaleTimeString = realLocale.time;
  Date.prototype.toLocaleString = realLocale.both;
});

const TEAM = "k97b3xkt3wvhmc3p03dgwxtfr583m6bg";
const ME = "kd75bs3q5x39xnc7bsjv6wz8wd7z9zy7";
const PEOPLE = Array.from({ length: 30 }, (_, i) => `kd75bs3q5x39xnc7bsjv6wz8wp${String(i).padStart(4, "0")}`);
const NOW = Date.now();
const TEAM_ROWS = 1200;
const OWN_ROWS = 1000;
const teamId = (i: number) => `jx7${String(i).padStart(29, "0")}`;

const FEED = Array.from({ length: TEAM_ROWS }, (_, i) => {
  const at = NOW - i * 6 * 60_000; // one every 6 minutes: about five days
  return {
    _id: teamId(i), user_id: PEOPLE[i % PEOPLE.length], author_name: `Person ${i % PEOPLE.length}`, author_avatar: null,
    title: `Session ${i}`, subtitle: `Did thing ${i}`, updated_at: at, started_at: at - 40 * 60_000, duration_ms: 40 * 60_000,
    message_count: 12, is_active: i < 20, is_own: false, visibility_mode: "full",
    project_path: `/Users/x/src/repo${i % 8}`, git_root: `/Users/x/src/repo${i % 8}`, agent_type: "claude_code",
  };
});
const OWN: Record<string, any> = {};
for (let i = 0; i < OWN_ROWS; i++) {
  const _id = `jx8${String(i).padStart(29, "0")}`;
  const at = NOW - i * 7 * 60_000;
  OWN[_id] = {
    _id, session_id: `s-${i}`, user_id: ME, team_id: TEAM, is_private: false, agent_type: "claude_code", message_count: 6, title: `Mine ${i}`,
    updated_at: at, started_at: at - 20 * 60_000, agent_status_updated_at: at, last_heartbeat: NOW - 1_000, is_connected: i < 10,
    has_pending: false, is_idle: true, agent_status: "idle", project_path: "/Users/x/src/web", git_root: "/Users/x/src/web",
  };
}
const EVENTS: Record<string, any> = {};
for (let i = 0; i < 3000; i++) {
  EVENTS[`e${i}`] = {
    _id: `e${i}`, team_id: TEAM, repository: `acme/repo${i % 8}`, kind: i % 3 ? "commit" : "pr_opened", pr_number: i, sha: `sha${i}`, title: `PR ${i}`,
    conversation_id: teamId(i % TEAM_ROWS), actor_user_id: PEOPLE[i % PEOPLE.length], created_at: NOW - i * 2 * 60_000,
  };
}
const TASKS: Record<string, any> = {};
for (let i = 0; i < 2000; i++) {
  TASKS[`t${i}`] = {
    _id: `t${i}`, short_id: `ct-${i}`, title: `Task ${i}`, status: i % 2 ? "done" : "open", closed_at: NOW - i * 60_000, updated_at: NOW - i * 60_000,
    created_at: NOW - i * 60_000 - 1, conversation_ids: [teamId(i % TEAM_ROWS)], team_id: TEAM, workspace: `team:${TEAM}`, task_type: "task", priority: "medium", source: "human",
  };
}

const where = { url: "" };
function Probe() {
  const loc = useLocation();
  where.url = loc.pathname + loc.search;
  return null;
}

async function mount() {
  useInboxStore.setState({
    currentUser: { _id: ME, name: "Alex Green" }, clientStateInitialized: true,
    clientState: { ui: { active_team_id: TEAM } }, teams: [{ _id: TEAM, name: "Acme", features: { org: true } }],
    teamMembers: [ME, ...PEOPLE].map((_id) => ({ _id, roster_team: TEAM })),
    feedConversations: { [`${TEAM}|`]: FEED }, feedHasMore: { [`${TEAM}|`]: false }, feedCursors: { [`${TEAM}|`]: null },
    sessions: OWN, externalEvents: EVENTS, tasks: TASKS, sessionDecisions: {}, tabs: [], activeTabId: null,
  } as any);
  const el = document.createElement("div");
  document.body.appendChild(el);
  const root = createRoot(el);
  await act(async () => root.render(
    <ThemeContext.Provider value={{ theme: "light", toggleTheme: () => {}, visualStyle: "modern", setVisualStyle: () => {} } as any}>
      <MemoryRouter initialEntries={["/team/activity"]}><Probe /><TeamActivityPage /></MemoryRouter>
    </ThemeContext.Provider>,
  ));
  return { el, unmount: async () => { await act(async () => root.unmount()); el.remove(); } };
}

/** What an action cost: formatters built, and renders of each component. */
async function measure(fn: () => void | Promise<void>) {
  formatters = 0;
  rendered = new Map();
  await act(async () => { await fn(); });
  return { formatters, rendered: (name: string) => rendered.get(name) ?? 0 };
}

const click = (node: Element | null) => {
  expect(node).toBeTruthy();
  (node as HTMLElement).dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
};

describe("Activity on a large team's cache", () => {
  test("a filter change builds no date formatter per item or drawn row", async () => {
    const { el, unmount } = await mount();
    try {
      expect(el.querySelectorAll("[data-activity-group]").length).toBeGreaterThan(100);
      // A teammate among the faces the filter row draws.
      const person = [...el.querySelectorAll("[data-activity-face]")].map((n) => n.getAttribute("data-activity-face")!).find((id) => PEOPLE.includes(id))!;
      expect(person).toBeTruthy();

      const press = await measure(() => click(el.querySelector(`[data-activity-face='${person}']`)));
      expect(where.url).toBe(`/team/activity?people=${person}`);
      const groups = new Set([...el.querySelectorAll("[data-activity-days] [data-activity-group]")].map((g) => g.getAttribute("data-activity-group")));
      expect([...groups]).toEqual([`p:${person}`]);

      // Pressing the face again shows everyone: the whole feed regroups.
      const clear = await measure(() => click(el.querySelector(`[data-activity-face='${person}']`)));
      expect(where.url).toBe("/team/activity");
      expect(el.querySelectorAll("[data-activity-group]").length).toBeGreaterThan(100);

      // A formatter built once and reused costs nothing; one per item in the
      // feed (2,200 sessions and their loose PRs) or per drawn row is the miss.
      expect(press.formatters).toBeLessThan(60);
      expect(clear.formatters).toBeLessThan(60);
    } finally { await unmount(); }
  }, 120_000);

  test("one teammate row changing re-renders its own group, not the whole page", async () => {
    const { el, unmount } = await mount();
    try {
      const target = FEED[700];
      const cost = await measure(() => {
        const cur = useInboxStore.getState().feedConversations[`${TEAM}|`] as any[];
        const row = cur.find((c) => c._id === target._id);
        useInboxStore.getState().mergeFeedConversations(`${TEAM}|`, [{ ...row, subtitle: "Retried the flaky step" }]);
      });
      // The change reached the page (its row may sit behind its group's
      // "Show more"; the day it is on is drawn).
      expect(useInboxStore.getState().feedConversations[`${TEAM}|`].find((c: any) => c._id === target._id)?.subtitle).toBe("Retried the flaky step");
      // One session's line changed: at most its group redraws, with its chips.
      expect(cost.rendered("ActivityGroupBlock")).toBeLessThanOrEqual(1);
      expect(cost.rendered("PrChip")).toBeLessThanOrEqual(20);
      expect(cost.formatters).toBeLessThan(60);
    } finally { await unmount(); }
  }, 120_000);
});
