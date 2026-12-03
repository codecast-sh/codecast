// ct-105285: the Triggers dock with hundreds of armed triggers. Opening it
// must not draw every row at once (370 rows froze the page 1.4 s), and
// closing it must not mark as read the outcomes whose rows were never drawn
// (a backdrop click erased "233 new" with nothing to show which were new).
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
  Element: dom.window.Element,
  Node: dom.window.Node,
  MutationObserver: dom.window.MutationObserver,
  Event: dom.window.Event,
  CustomEvent: dom.window.CustomEvent,
  KeyboardEvent: dom.window.KeyboardEvent,
  FocusEvent: dom.window.FocusEvent,
  MouseEvent: dom.window.MouseEvent,
  PointerEvent: dom.window.MouseEvent,
  DocumentFragment: dom.window.DocumentFragment,
  NodeFilter: dom.window.NodeFilter,
  HTMLButtonElement: dom.window.HTMLButtonElement,
  ResizeObserver: class { observe() {} disconnect() {} },
  IntersectionObserver: class { observe() {} unobserve() {} disconnect() {} },
  getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
  requestAnimationFrame: dom.window.requestAnimationFrame.bind(dom.window),
  cancelAnimationFrame: dom.window.cancelAnimationFrame.bind(dom.window),
  IS_REACT_ACT_ENVIRONMENT: true,
});
dom.window.HTMLElement.prototype.scrollTo = () => {};
afterAll(() => { closeDomWindow(dom); restoreGlobals(); });

const convexReact = await import("convex/react");
mock.module("convex/react", () => ({
  ...convexReact,
  useQuery: () => undefined,
  useQueries: () => ({}),
  useMutation: () => async () => undefined,
  useAction: () => async () => undefined,
  useConvex: () => ({ query: async () => null, mutation: async () => null }),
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

const NOW = Date.now();
const ARMED = 370;
const UNREAD = 233;
const tid = (i: number) => `trig${String(i).padStart(4, "0")}`.padEnd(32, "0");

// 370 armed recurring triggers; 233 of them have an outcome newer than the
// last look (schedules_seen_at).
const SEEN_AT = NOW - 3_600_000;
const tasks: Record<string, any> = {};
for (let i = 0; i < ARMED; i++) {
  const _id = tid(i);
  tasks[_id] = {
    _id, _creationTime: NOW - 86_400_000 - i, user_id: "me", title: `Trigger ${i}`, prompt: `Trigger ${i}`,
    status: "scheduled", schedule_type: "recurring", interval_ms: 3_600_000,
    run_at: NOW + 60_000 + i * 1_000, created_at: NOW - 86_400_000 - i, updated_at: NOW - 60_000,
    last_run_at: i < UNREAD ? SEEN_AT + 60_000 : SEEN_AT - 60_000, project_path: "/src/project",
  };
}

beforeEach(() => {
  document.body.innerHTML = "";
  __resetInboxPlacementCacheForTests();
  useInboxStore.setState({
    sessions: {},
    conversations: {},
    pending: {},
    pendingMessages: {},
    sessionDecisions: {},
    agentTasks: { ...tasks },
    currentUser: { _id: "me", name: "Ashot" },
    clientState: { ui: { inbox_scope: "mine", show_old: true, schedules_seen_at: SEEN_AT } },
  } as any);
});

async function mount() {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => root.render(<MemoryRouter initialEntries={["/inbox"]}><SessionListPanel activeSessionId={null} /></MemoryRouter>));
  const bar = () => host.querySelector(`button[aria-label="Triggers: ${ARMED} armed"]`) as HTMLButtonElement | null;
  const newPill = () => bar()?.textContent?.match(/(\d+) new/)?.[1];
  const drawnRows = () => [...host.querySelectorAll("[data-schedrow]")].map((el) => el.getAttribute("data-schedrow")!);
  const unmount = async () => { await act(async () => root.unmount()); host.remove(); };
  return { host, bar, newPill, drawnRows, unmount };
}

test("opening the Triggers dock draws a window of rows, not all 370 at once", async () => {
  const m = await mount();
  expect(m.bar()).not.toBeNull();
  expect(m.newPill()).toBe(String(UNREAD));
  await act(async () => { m.bar()!.click(); });
  const drawn = m.drawnRows();
  expect(drawn.length).toBeGreaterThan(0);
  // A roster 55vh tall shows a few dozen rows; drawing every armed trigger is the freeze.
  expect(drawn.length).toBeLessThan(100);
  await m.unmount();
});

test("closing the dock by a backdrop click leaves unread the outcomes whose rows were never drawn", async () => {
  const m = await mount();
  await act(async () => { m.bar()!.click(); });
  const drawn = new Set(m.drawnRows());
  const unreadNeverDrawn = Object.values(tasks).filter((t: any) => t.last_run_at > SEEN_AT && !drawn.has(t._id)).length;
  const backdrop = m.host.querySelector("[data-sv-triggers-foot] > .fixed.inset-0") as HTMLElement | null;
  expect(backdrop).not.toBeNull();
  await act(async () => { backdrop!.click(); });
  expect(m.drawnRows().length).toBe(0);
  // Every outcome the person never had on screen is still counted as new.
  expect(Number(m.newPill() ?? 0)).toBeGreaterThanOrEqual(unreadNeverDrawn);
  expect(Number(m.newPill() ?? 0)).toBeGreaterThan(0);
  await m.unmount();
});
