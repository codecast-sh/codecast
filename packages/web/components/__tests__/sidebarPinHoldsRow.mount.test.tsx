// Pressing Pin on a sidebar card while the pointer is over the list leaves the
// rows where they are: the card stays under the pointer and its button now
// reads "Unpin", so a second press at the same spot unpins that same session
// instead of pinning whichever card slid into its place (ct-104467).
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
const id = (tag: string) => tag.padEnd(32, "0");
const A = id("alpha");
const B = id("bravo");
const C = id("charlie");

const row = (_id: string, title: string, ageMs: number) => ({
  _id, title, session_id: `s-${_id.slice(0, 6)}`, user_id: "me", owned_by_me: true, status: "active",
  started_at: NOW - 3_600_000, updated_at: NOW - ageMs, last_heartbeat: NOW - 1_000, message_count: 12,
  is_idle: true, agent_status: "idle", project_path: "/src/project",
});

beforeEach(() => {
  document.body.innerHTML = "";
  __resetInboxPlacementCacheForTests();
  useInboxStore.setState({
    sessions: { [A]: row(A, "Alpha", 60_000), [B]: row(B, "Bravo", 120_000), [C]: row(C, "Charlie", 180_000) },
    conversations: {},
    pending: {},
    pendingMessages: {},
    sessionDecisions: {},
    agentTasks: {},
    collapsedSections: {},
    currentUser: { _id: "me", name: "Ashot" },
    clientState: { ui: { inbox_scope: "mine", show_old: true } },
  } as any);
});

const cardOrder = (host: HTMLElement) =>
  Array.from(host.querySelectorAll<HTMLElement>("[data-session-id]")).map((el) => el.getAttribute("data-session-id"));
const pinButtonOf = (host: HTMLElement, sessionId: string) =>
  host.querySelector(`[data-session-id="${sessionId}"]`)?.querySelector<HTMLButtonElement>('button[aria-label="Pin"], button[aria-label="Unpin"]') ?? null;

const hover = (el: Element) => {
  for (const type of ["pointerover", "pointerenter", "mouseover", "mouseenter", "pointermove", "mousemove"]) {
    el.dispatchEvent(new dom.window.MouseEvent(type, { bubbles: type !== "mouseenter" && type !== "pointerenter", clientX: 10, clientY: 10 }));
  }
};

test("pinning a card under the pointer keeps every row in place until the pointer leaves", async () => {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => root.render(
    <MemoryRouter initialEntries={["/inbox"]}><SessionListPanel activeSessionId={null} /></MemoryRouter>,
  ));

  const before = cardOrder(host);
  expect(before.length).toBe(3);
  // The bottom card is the one the person points at.
  const slot = before.length - 1;
  const target = before[slot]!;

  const card = host.querySelector(`[data-session-id="${target}"]`)!;
  hover(card);
  const pin = pinButtonOf(host, target)!;
  expect(pin.getAttribute("aria-label")).toBe("Pin");
  hover(pin);
  await act(async () => { pin.click(); });

  // The store took the pin at once.
  expect(useInboxStore.getState().sessions[target]?.is_pinned).toBe(true);
  // ...but the rows held still under the pointer: the same card sits in the
  // same slot, and the button the pointer is on now reads "Unpin".
  const after = cardOrder(host);
  expect(after).toEqual(before);
  const underPointer = host.querySelectorAll<HTMLElement>("[data-session-id]")[slot];
  expect(underPointer.getAttribute("data-session-id")).toBe(target);
  expect(pinButtonOf(host, target)!.getAttribute("aria-label")).toBe("Unpin");

  await act(async () => root.unmount());
  host.remove();
});

test("three presses at one spot toggle one session, and the rows settle when the pointer leaves", async () => {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => root.render(
    <MemoryRouter initialEntries={["/inbox"]}><SessionListPanel activeSessionId={null} /></MemoryRouter>,
  ));

  const before = cardOrder(host);
  const slot = before.length - 1;
  const target = before[slot]!;
  const others = before.filter((x) => x !== target);
  hover(host.querySelector(`[data-session-id="${target}"]`)!);

  // Each press goes to whatever card sits in the pressed slot.
  const pressSlot = async () => {
    const card = host.querySelectorAll<HTMLElement>("[data-session-id]")[slot]!;
    const button = card.querySelector<HTMLButtonElement>('button[aria-label="Pin"], button[aria-label="Unpin"]')!;
    hover(button);
    await act(async () => { button.click(); });
  };
  const pinnedOf = (x: string) => !!useInboxStore.getState().sessions[x]?.is_pinned;

  await pressSlot();
  expect(pinnedOf(target)).toBe(true);
  await pressSlot();
  expect(pinnedOf(target)).toBe(false);
  await pressSlot();
  expect(pinnedOf(target)).toBe(true);
  for (const x of others) expect(pinnedOf(x)).toBe(false);
  expect(cardOrder(host)).toEqual(before);

  // Leaving the list lets the pinned row take its place at the top.
  const list = host.querySelector(".overflow-y-auto")!;
  await act(async () => {
    list.dispatchEvent(new dom.window.MouseEvent("pointerout", { bubbles: true, relatedTarget: document.body }));
  });
  expect(cardOrder(host)[0]).toBe(target);

  await act(async () => root.unmount());
  host.remove();
});
