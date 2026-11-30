// ct-103837: the Activity page's "Mine" view reads the shared sessions cache,
// which also holds teammates' sessions (team mode, deep links, search). A
// teammate's failed session must not be listed as the viewer's own: not under
// the viewer's face, and not with a Restart the server refuses ("Not
// authorized" in resolveRestartTarget). The viewer's own failed session keeps
// its Restart.
import { afterAll, expect, mock, setSystemTime, spyOn, test } from "bun:test";
import { JSDOM } from "jsdom";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { replaceGlobals } from "../../test-helpers/globals";
import { closeDomWindow } from "../../test-helpers/domGlobals";

const dom = new JSDOM("<!doctype html><html class=\"modern-style\"><body></body></html>", { url: "https://app.test/team/activity?filter=my", pretendToBeVisual: true });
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
afterAll(() => { closeDomWindow(dom); restore(); setSystemTime(); });

const convexReact = { ...(await import("convex/react")) };
const client = { query: async () => ({ conversations: [], nextCursor: null }), mutation: async () => null };
mock.module("convex/react", () => ({ ...convexReact, useQuery: () => undefined, useQueries: () => ({}), useConvex: () => client, useMutation: () => async () => null }));
const shell = { ...(await import("../DashboardLayout")) };
mock.module("../DashboardLayout", () => ({ ...shell, DashboardLayout: ({ children }: { children: unknown }) => children }));

const React = await import("react");
const { act } = React;
const { createRoot } = await import("react-dom/client");
const { MemoryRouter } = await import("react-router");
const cache = await import("../../store/idbCache");
let hydrated!: () => void;
const hydration = new Promise<void>((resolve) => { hydrated = resolve; });
const setHydrating = cache.setHydrating;
const hydrationSpy = spyOn(cache, "setHydrating").mockImplementation((value) => {
  setHydrating(value);
  if (!value) hydrated();
});
const { useInboxStore } = await import("../../store/inboxStore");
await hydration;
hydrationSpy.mockRestore();
const { ThemeContext } = await import("../ThemeProvider");
const { default: TeamActivityPage } = await import("../../app/team/activity/page");

const TEAM = "k97b3xkt3wvhmc3p03dgwxtfr583m6bg";
const ME = "kd75bs3q5x39xnc7bsjv6wz8wd7z9zy7";
const SAM = "kd75bs3q5x39xnc7bsjv6wz8wd7zsam1";
const NOW = Date.now();
const id = (n: string) => `jx7${n.padEnd(29, "0")}`;
const MINE = id("meerr");
const SAMS = id("samerr");

const session = (_id: string, user_id: string, minutesAgo: number, extra: Record<string, unknown>) => {
  const at = NOW - minutesAgo * 60_000;
  return {
    _id, session_id: `s-${_id}`, user_id, team_id: TEAM, is_private: false, agent_type: "claude_code", message_count: 6,
    updated_at: at, started_at: at - 20 * 60_000, agent_status_updated_at: at, last_heartbeat: NOW - 1_000, is_connected: true,
    has_pending: false, is_idle: true, agent_status: "idle", project_path: "/Users/x/src/web", git_root: "/Users/x/src/web", ...extra,
  };
};

test("Mine lists only the viewer's sessions, and offers Restart only on their own failed one", async () => {
  useInboxStore.setState({
    currentUser: { _id: ME, name: "Alex Green" }, clientStateInitialized: true,
    clientState: { ui: { active_team_id: TEAM } }, teams: [{ _id: TEAM, name: "Acme", features: { org: true } }],
    teamMembers: [ME, SAM].map((_id) => ({ _id, roster_team: TEAM })),
    feedConversations: { [`${TEAM}|`]: [] }, feedHasMore: { [`${TEAM}|`]: false }, feedCursors: { [`${TEAM}|`]: null },
    sessions: {
      [MINE]: session(MINE, ME, 10, { title: "Deploy preview env", session_error: "Build failed: exit 1" }),
      // A teammate's failed session that entered the shared cache via team mode.
      [SAMS]: session(SAMS, SAM, 5, { title: "Sam's failed migration", session_error: "Migration failed" }),
    },
    externalEvents: {}, tasks: {}, sessionDecisions: {}, tabs: [], activeTabId: null,
  } as any);

  const el = document.createElement("div");
  document.body.appendChild(el);
  const root = createRoot(el);
  await act(async () => root.render(
    <ThemeContext.Provider value={{ theme: "light", toggleTheme: () => {}, visualStyle: "modern", setVisualStyle: () => {} } as any}>
      <MemoryRouter initialEntries={["/team/activity?filter=my"]}>
        <TeamActivityPage />
      </MemoryRouter>
    </ThemeContext.Provider>,
  ));
  try {
    // The viewer's own failed session is on the page with its Restart (guard).
    const mine = el.querySelector(`[data-activity-row='${MINE}']`);
    expect(mine).toBeTruthy();
    expect(mine!.querySelector("[data-activity-action='restart']")).toBeTruthy();

    // The teammate's session is not offered a Restart the server will refuse…
    const sams = [...el.querySelectorAll(`[data-activity-row='${SAMS}']`)];
    expect(sams.filter((r) => r.querySelector("[data-activity-action='restart']")).length).toBe(0);
    // …and is not drawn under the viewer's face as their own.
    const meGroups = [...el.querySelectorAll(`[data-activity-group='p:${ME}']`)];
    expect(meGroups.some((g) => g.querySelector(`[data-activity-row='${SAMS}']`))).toBe(false);
  } finally {
    await act(async () => root.unmount());
    el.remove();
  }
}, 30_000);
