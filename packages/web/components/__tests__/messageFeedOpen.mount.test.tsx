// Opening the team Feed (/feed?filter=team, ActivityPage's Messages tab) over
// a long-lived cache. store.messageFeed keeps every page the feed ever loaded
// and every live push (delta, persisted, no retention), and the feed drew every
// cached row as a markdown card on each open: on a busy account that froze the
// page for ~1.8 s every time, returning from a conversation included (ct-105721).
// The open must draw a bounded first screen, whatever the cache holds.
import { afterAll, expect, mock, spyOn, test } from "bun:test";
import { JSDOM } from "jsdom";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { replaceGlobals } from "../../test-helpers/globals";
import { closeDomWindow } from "../../test-helpers/domGlobals";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "https://app.test/feed?filter=team", pretendToBeVisual: true });
const restore = replaceGlobals({
  window: dom.window, document: dom.window.document, navigator: dom.window.navigator,
  location: dom.window.location, localStorage: dom.window.localStorage, sessionStorage: dom.window.sessionStorage,
  HTMLElement: dom.window.HTMLElement, HTMLAnchorElement: dom.window.HTMLAnchorElement, Element: dom.window.Element, Node: dom.window.Node,
  DocumentFragment: dom.window.DocumentFragment, SVGElement: dom.window.SVGElement,
  MutationObserver: dom.window.MutationObserver, getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
  matchMedia: (q: string) => ({ matches: false, media: q, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, onchange: null, dispatchEvent: () => false }),
  IS_REACT_ACT_ENVIRONMENT: true,
  ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
  indexedDB: new IDBFactory(), IDBKeyRange,
});
afterAll(() => { closeDomWindow(dom); restore(); });

const convexReact = { ...(await import("convex/react")) };
const client = { query: async () => ({ messages: [], nextCursor: null }), mutation: async () => null };
mock.module("convex/react", () => ({ ...convexReact, useQuery: () => undefined, useQueries: () => ({}), useConvex: () => client, useMutation: () => async () => null }));
const navigation = { ...(await import("next/navigation")) };
mock.module("next/navigation", () => ({ ...navigation, useRouter: () => ({ push() {}, replace() {} }) }));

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
const { MessageFeed } = await import("../MessageFeed");

const TEAM = "k97b3xkt3wvhmc3p03dgwxtfr583m6bg";
const ME = "kd75bs3q5x39xnc7bsjv6wz8wd7z9zy7";
const NOW = Date.now();
// Weeks of a team's prompts, as pages and pushes left them in the cache.
const CACHED = 2_000;
// One server page (hooks/useMessageFeed PAGE): the most a first screen needs.
const FIRST_SCREEN_MAX = 100;

const cached = Array.from({ length: CACHED }, (_, i) => ({
  _id: `fm${String(i).padStart(30, "0")}`,
  conversation_id: `jx7${String(i % 300).padStart(29, "0")}`,
  role: "user",
  content: `Prompt ${i}: please **look** at the \`billing\` tables and fix the flaky checkout spec`,
  timestamp: NOW - i * 10 * 60_000,
  has_tool_calls: false, has_tool_results: false,
  conversation_title: `Session ${i % 300}`, conversation_session_id: `s-${i % 300}`,
  author_name: i % 3 ? "Sam Park" : "Alex Green", is_own: i % 3 === 0,
  workspace: `team:${TEAM}`,
}));

function seed() {
  useInboxStore.setState({
    currentUser: { _id: ME, name: "Alex Green" }, clientStateInitialized: true,
    clientState: { ui: { active_team_id: TEAM } }, teams: [{ _id: TEAM, name: "Acme" }],
    teamMembers: [{ _id: ME, roster_team: TEAM }], sessions: {},
    feedCursors: { [`msg:team:${TEAM}`]: null }, feedHasMore: { [`msg:team:${TEAM}`]: false },
  } as any);
  useInboxStore.getState().syncTable("messageFeed", cached);
}

async function openFeed() {
  const el = document.createElement("div");
  document.body.appendChild(el);
  const root = createRoot(el);
  await act(async () => root.render(<MemoryRouter initialEntries={["/feed?filter=team"]}><MessageFeed filter="team" /></MemoryRouter>));
  const cards = el.querySelectorAll("a[href^='/conversation/'], [role='link']").length;
  await act(async () => root.unmount());
  el.remove();
  return cards;
}

test("opening the team Feed over a long-lived cache draws a bounded first screen, every time", async () => {
  seed();
  expect(Object.keys(useInboxStore.getState().messageFeed ?? {}).length).toBe(CACHED);
  const first = await openFeed();
  expect(first).toBeGreaterThan(0);
  expect(first).toBeLessThanOrEqual(FIRST_SCREEN_MAX);
  // Back from a conversation opened in the Feed: the same open again.
  const again = await openFeed();
  expect(again).toBeLessThanOrEqual(FIRST_SCREEN_MAX);
}, 120_000);
