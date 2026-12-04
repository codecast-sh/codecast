// ct-105723: reading several Feed items costs a round trip to /feed for each,
// because a conversation opened from the Feed has no way to step to the next
// one. The real Feed page (/feed?filter=team, the store-fed team message feed)
// is mounted, a row is opened, and the conversation's Feed stepper must then
// name its place in the Feed's own order ("2 of 3") and link straight to the
// neighbouring conversations, disabled at the ends and absent for a
// conversation the Feed did not open.
import { afterAll, describe, expect, mock, setSystemTime, spyOn, test } from "bun:test";
import { JSDOM } from "jsdom";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { replaceGlobals } from "../test-helpers/globals";
import { closeDomWindow } from "../test-helpers/domGlobals";

const dom = new JSDOM("<!doctype html><html class=\"modern-style\"><body></body></html>", { url: "https://app.test/feed?filter=team", pretendToBeVisual: true });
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
  IntersectionObserver: class { observe() {} unobserve() {} disconnect() {} takeRecords() { return []; } },
  indexedDB: new IDBFactory(), IDBKeyRange,
});
const midday = new Date(); midday.setHours(12, 0, 0, 0);
setSystemTime(midday);
afterAll(() => { closeDomWindow(dom); restore(); setSystemTime(); });

const convexReact = { ...(await import("convex/react")) };
const client = { query: async () => ({ messages: [], nextCursor: null }), mutation: async () => null };
mock.module("convex/react", () => ({ ...convexReact, useQuery: () => undefined, useQueries: () => ({}), useConvex: () => client, useMutation: () => async () => null }));

const React = await import("react");
const { act } = React;
const { createRoot } = await import("react-dom/client");
const { MemoryRouter, Routes, Route, useLocation, useParams } = await import("react-router");
const cache = await import("../store/idbCache");
let hydrated!: () => void;
const hydration = new Promise<void>((resolve) => { hydrated = resolve; });
const setHydrating = cache.setHydrating;
const hydrationSpy = spyOn(cache, "setHydrating").mockImplementation((value) => {
  setHydrating(value);
  if (!value) hydrated();
});
const { useInboxStore } = await import("../store/inboxStore");
await hydration;
hydrationSpy.mockRestore();
const { ThemeContext } = await import("./ThemeProvider");
const { ActivityPage } = await import("./activity/ActivityPage");

const TEAM = "k97b3xkt3wvhmc3p03dgwxtfr583m6bg";
const ME = "kd75bs3q5x39xnc7bsjv6wz8wd7z9zy7";
const SAM = "kd75bs3q5x39xnc7bsjv6wz8wd7zsam1";
const NOW = Date.now();
const id = (n: string) => `jx7${n.padEnd(29, "0")}`;
// The Feed shows newest first: A, then B, then C.
const CONV = { a: id("feeda"), b: id("feedb"), c: id("feedc"), other: id("elsewhere") };
const TITLE = { a: "Littlebird dictation comparison", b: "Migrate billing tables", c: "Tune search ranking" };
const msg = (key: "a" | "b" | "c", minutesAgo: number) => ({
  _id: `m-${key}`, conversation_id: CONV[key], role: "user", content: `Prompt in ${TITLE[key]}`,
  timestamp: NOW - minutesAgo * 60_000, has_tool_calls: false, has_tool_results: false,
  conversation_title: TITLE[key], conversation_session_id: `s-${key}`, author_name: "Sam Park", is_own: false,
  user_id: SAM, team_id: TEAM, workspace: `team:${TEAM}`,
});
const FEED = [msg("a", 5), msg("b", 20), msg("c", 40)];

function seed() {
  useInboxStore.setState({
    currentUser: { _id: ME, name: "Alex Green" }, clientStateInitialized: true,
    clientState: { ui: { active_team_id: TEAM } }, teams: [{ _id: TEAM, name: "Acme", features: { org: true } }],
    teamMembers: [ME, SAM].map((_id) => ({ _id, roster_team: TEAM })),
    messageFeed: Object.fromEntries(FEED.map((m) => [m._id, m])),
    feedHasMore: { [`${TEAM}|team`]: false, [`team|${TEAM}`]: false }, sessions: {}, tabs: [], activeTabId: null,
  } as any);
}

const where = { url: "" };
function Probe() {
  const loc = useLocation();
  where.url = loc.pathname + loc.search;
  return null;
}

// The conversation side: whatever the fix renders in a conversation opened
// from the Feed. The stepper is imported lazily so a missing module fails the
// assertions below rather than the whole file.
let FeedStepper: React.ComponentType<{ conversationId: string }> | null = null;
let importError = "";
try {
  FeedStepper = ((await import("./FeedStepper")) as any).FeedStepper ?? null;
} catch (e) { importError = String(e); }
function Conversation() {
  const { id: convId } = useParams();
  return <div data-test-conversation={convId}>{FeedStepper && convId ? <FeedStepper conversationId={convId} /> : null}</div>;
}

async function mount(path: string) {
  seed();
  const el = document.createElement("div");
  document.body.appendChild(el);
  const root = createRoot(el);
  await act(async () => root.render(
    <ThemeContext.Provider value={{ theme: "light", toggleTheme: () => {}, visualStyle: "modern", setVisualStyle: () => {} } as any}>
      <MemoryRouter initialEntries={[path]}>
        <Probe />
        <Routes>
          <Route path="/feed" element={<ActivityPage tab="messages" />} />
          <Route path="/conversation/:id" element={<Conversation />} />
        </Routes>
      </MemoryRouter>
    </ThemeContext.Provider>,
  ));
  return { el, unmount: async () => { await act(async () => root.unmount()); el.remove(); } };
}

const click = async (node: Element | undefined | null) => {
  expect(node).toBeTruthy();
  await act(async () => { (node as HTMLElement).dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 })); });
};
const feedLink = (el: Element, key: "a" | "b" | "c") =>
  [...el.querySelectorAll(`a[href^='/conversation/${CONV[key]}']`)][0];
const stepper = (el: Element) => el.querySelector("[data-test-conversation]")!;
const control = (root: Element, label: RegExp) =>
  [...root.querySelectorAll("a,button")].find((n) => label.test(n.getAttribute("aria-label") ?? n.getAttribute("title") ?? n.textContent ?? ""));
const isDisabled = (n: Element | undefined) =>
  !n || n.hasAttribute("disabled") || n.getAttribute("aria-disabled") === "true" || (n.tagName === "A" && !n.getAttribute("href"));

describe("stepping through the Feed from a conversation (ct-105723)", () => {
  test("a conversation opened from the Feed steps to the Feed's next and previous items", async () => {
    const { el, unmount } = await mount("/feed?filter=team");
    try {
      // The Feed draws the three rows, newest first, and a row opens its conversation.
      expect(feedLink(el, "a")).toBeTruthy();
      expect(feedLink(el, "c")).toBeTruthy();
      await click(feedLink(el, "b"));
      expect(where.url.startsWith(`/conversation/${CONV.b}`)).toBe(true);

      expect(importError).toBe("");
      const s = stepper(el);
      expect(s.textContent).toMatch(/(^|\D)2 of 3(\D|$)/);
      expect(control(s, /next/i)?.getAttribute("href")).toBe(`/conversation/${CONV.c}`);
      expect(control(s, /prev/i)?.getAttribute("href")).toBe(`/conversation/${CONV.a}`);

      // Next goes straight to the following conversation, no visit to /feed.
      await click(control(s, /next/i));
      expect(where.url.startsWith(`/conversation/${CONV.c}`)).toBe(true);
      expect(stepper(el).textContent).toMatch(/(^|\D)3 of 3(\D|$)/);
      expect(isDisabled(control(stepper(el), /next/i))).toBe(true);
    } finally { await unmount(); }
  }, 30_000);

  test("a conversation the Feed did not open shows no Feed stepper", async () => {
    const { el, unmount } = await mount(`/conversation/${CONV.other}`);
    try {
      expect(importError).toBe("");
      expect(stepper(el).textContent).not.toMatch(/\d+ of \d+/);
      expect(control(stepper(el), /next/i)).toBeUndefined();
    } finally { await unmount(); }
  }, 30_000);
});
