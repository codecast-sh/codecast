import { afterAll, expect, mock, test } from "bun:test";
import { act } from "react";
import { JSDOM } from "jsdom";
import { replaceGlobals } from "../../../test-helpers/globals";
import { closeDomWindow } from "../../../test-helpers/domGlobals";

// ct-106606: someone working through their queue stepped past sd-5635 (it was
// offered, they picked another card by hand), answered that card, and the
// page's Next decision landed on sd-5635 again while cards they had not seen
// were still waiting. A card the person just stepped past is not what Next
// offers while there are others to offer.
const routed: string[] = [];
const realNav = { ...(await import("next/navigation")) };
mock.module("next/navigation", () => ({
  ...realNav,
  useRouter: () => ({ push: (h: string) => routed.push(h), replace: (h: string) => routed.push(h), back() {}, forward() {}, refresh() {}, prefetch() {} }),
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => "/decisions",
}));
mock.module("next/link", () => ({ default: ({ children, href, ...rest }: any) => <a href={typeof href === "string" ? href : "#"} {...rest}>{children}</a> }));

const dom = new JSDOM("<!doctype html><html><body></body></html>", { pretendToBeVisual: true, url: "https://codecast.sh/decisions" });
const restoreGlobals = replaceGlobals({
  window: dom.window,
  document: dom.window.document,
  navigator: dom.window.navigator,
  HTMLElement: dom.window.HTMLElement,
  HTMLTextAreaElement: dom.window.HTMLTextAreaElement,
  Element: dom.window.Element,
  Node: dom.window.Node,
  KeyboardEvent: dom.window.KeyboardEvent,
  Event: dom.window.Event,
  localStorage: dom.window.localStorage,
  getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
  requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(0), 0) as unknown as number,
  cancelAnimationFrame: (id: number) => clearTimeout(id),
  IS_REACT_ACT_ENVIRONMENT: true,
});
const { createRoot } = await import("react-dom/client");
const { ConvexProvider } = await import("convex/react");
const { MemoryRouter } = await import("react-router");
const { offlineConvexClient } = await import("../../../test-helpers/offlineConvex");
const { useInboxStore } = await import("../../../store/inboxStore");
const { DecisionDocument } = await import("../DecisionDocument");
const { _resetOpenedDecisions } = await import("../../../lib/decisions/decisionSet");
afterAll(() => { closeDomWindow(dom); restoreGlobals(); });

const convex = offlineConvexClient();
const row = (n: number, at: number) => ({
  _id: `d${n}`, short_id: `sd-${n}`, conversation_id: `c${n}`, session_id: `s${n}`, question: `Question ${n}?`,
  options: [{ label: "Yes" }, { label: "No" }], kind: "single", status: "pending", blocking: true, created_at: at,
  asked_user_ids: ["u1"], in_queue: true,
});

test("after answering, Next decision does not land on the card the person just stepped past", async () => {
  // The queue, oldest first: sd-5635 heads it, three newer cards wait behind it.
  useInboxStore.setState({
    currentUser: { _id: "u1", name: "Me" },
    sessionDecisions: { d5635: row(5635, 1), d5855: row(5855, 2), d5856: row(5856, 3), d5857: row(5857, 4) },
  } as any);
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const show = (id: string) => act(() => root.render(<MemoryRouter><ConvexProvider client={convex}><DecisionDocument id={id} /></ConvexProvider></MemoryRouter>));

  // Next landed on sd-5635; the person stepped past it and opened sd-5857 by hand.
  await show("d5635");
  expect(container.textContent).toContain("Question 5635?");
  await show("d5857");
  expect(container.textContent).toContain("Question 5857?");

  // They answer sd-5857 on its page.
  await act(() => { (container.querySelector('[data-option="0"]') as HTMLElement).click(); });
  expect(useInboxStore.getState().sessionDecisions.d5857.status).toBe("answered");

  // Next decision offers a card they have not stepped past: sd-5855 and sd-5856 still wait.
  const next = container.querySelector("[data-decision-next-decision]") as HTMLButtonElement;
  expect(next).not.toBeNull();
  expect(next.disabled).toBe(false);
  routed.length = 0;
  await act(() => { next.click(); });
  expect(routed.length).toBe(1);
  expect(routed[0]).not.toBe("/decisions/sd-5635");
  expect(["/decisions/sd-5855", "/decisions/sd-5856"]).toContain(routed[0]);
  await act(() => root.unmount());
}, 60_000);

test("Later puts a card off for this person: Next passes it by, the card says until when, and Undo brings it back", async () => {
  _resetOpenedDecisions();
  useInboxStore.setState({
    currentUser: { _id: "u1", name: "Me" },
    clientState: { ...useInboxStore.getState().clientState, ui: { ...useInboxStore.getState().clientState.ui, decisions_later: {} } },
    sessionDecisions: { d1: row(1, 1), d2: row(2, 2), d3: row(3, 3) },
  } as any);
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const show = (id: string) => act(() => root.render(<MemoryRouter><ConvexProvider client={convex}><DecisionDocument id={id} /></ConvexProvider></MemoryRouter>));

  // On sd-1's page the person presses Later.
  await show("d1");
  const later = container.querySelector("[data-decision-later-button]") as HTMLButtonElement;
  expect(later).not.toBeNull();
  await act(() => { later.click(); });
  const until = (useInboxStore.getState().clientState.ui as any).decisions_later?.d1;
  expect(until).toBeGreaterThan(Date.now());
  expect(container.querySelector("[data-decision-later]")?.textContent).toContain("Put off until");

  // Undo brings it back at once; Later again puts it off.
  await act(() => { (container.querySelector("[data-decision-later-undo]") as HTMLButtonElement).click(); });
  expect((useInboxStore.getState().clientState.ui as any).decisions_later?.d1).toBeUndefined();
  expect(container.querySelector("[data-decision-later-button]")).not.toBeNull();
  await act(() => { (container.querySelector("[data-decision-later-button]") as HTMLButtonElement).click(); });

  // They open sd-3 by hand and answer it: Next offers sd-2, never the card they put off.
  _resetOpenedDecisions();
  await show("d3");
  await act(() => { (container.querySelector('[data-option="0"]') as HTMLElement).click(); });
  const next = container.querySelector("[data-decision-next-decision]") as HTMLButtonElement;
  routed.length = 0;
  await act(() => { next.click(); });
  expect(routed).toEqual(["/decisions/sd-2"]);
  await act(() => root.unmount());
}, 60_000);
