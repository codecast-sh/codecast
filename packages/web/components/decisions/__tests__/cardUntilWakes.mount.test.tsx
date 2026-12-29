// The sweep that finds a card's time passed writes only inside `until`: status and updated_at stay as they were. Every
// view that draws the time must repaint on that push alone.
import { afterAll, expect, test } from "bun:test";
import React, { act } from "react";
import { JSDOM } from "jsdom";
import { indexedDB, IDBKeyRange } from "fake-indexeddb";
import { replaceGlobals } from "../../../test-helpers/globals";
import { closeDomWindow } from "../../../test-helpers/domGlobals";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { pretendToBeVisual: true, url: "http://localhost/decisions" });
const w = dom.window as any;
class NoopObserver { observe() {} unobserve() {} disconnect() {} }
const restoreGlobals = replaceGlobals({
  window: w, document: w.document, navigator: w.navigator, localStorage: w.localStorage, sessionStorage: w.sessionStorage, location: w.location, history: w.history,
  indexedDB, IDBKeyRange, HTMLElement: w.HTMLElement, HTMLTextAreaElement: w.HTMLTextAreaElement, HTMLInputElement: w.HTMLInputElement, HTMLAnchorElement: w.HTMLAnchorElement,
  Element: w.Element, Node: w.Node, SVGElement: w.SVGElement, Event: w.Event, CustomEvent: w.CustomEvent, KeyboardEvent: w.KeyboardEvent, MouseEvent: w.MouseEvent,
  MutationObserver: w.MutationObserver, DOMParser: w.DOMParser, getComputedStyle: w.getComputedStyle.bind(w), ResizeObserver: NoopObserver, IntersectionObserver: NoopObserver,
  matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
  requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(0), 0), cancelAnimationFrame: (id: any) => clearTimeout(id),
  IS_REACT_ACT_ENVIRONMENT: true,
});
const { createRoot } = await import("react-dom/client");
const { ConvexProvider } = await import("convex/react");
const { MemoryRouter } = await import("react-router");
const { useInboxStore } = await import("../../../store/inboxStore");
const { usePendingDecisionItems } = await import("../../../hooks/useDecisionQueue");
const { CardUntil } = await import("../CardUntil");
const { StackChecklist } = await import("../StackChecklist");
const { TaskDecisions } = await import("../TaskDecisions");
const { CastCommandBlock } = await import("../../conversation/blocks/castBlocks");

const convex = {
  watchQuery: () => ({ onUpdate: () => () => {}, localQueryResult: () => undefined, localQueryLogs: () => undefined, journal: () => undefined }),
  query: () => new Promise(() => {}), mutation: async () => null, action: async () => null, prewarmQuery() {},
  connectionState: () => ({ isWebSocketConnected: true, hasInflightRequests: false, hasEverConnected: true, connectionCount: 1 }), subscribeToConnectionState: () => () => {},
} as any;
const prior = useInboxStore.getState();
afterAll(() => { useInboxStore.setState(prior, true); closeDomWindow(dom); restoreGlobals(); });

const D = "d".repeat(32), C = "c".repeat(32), T = "t".repeat(32);
const TOLD = "The session that asked has been told to update the card.";
const row = (told?: object) => ({
  _id: D, short_id: "sd-1", conversation_id: C, task_id: T, question: "Which room?", options: [{ label: "One" }, { label: "Two" }], blocking: true, status: "pending",
  created_at: 1, updated_at: 1, until: { at: 1000, then: "The booking lapses.", ...(told ? { told } : {}) },
});
const push = (told?: object) => (useInboxStore.getState() as any).syncTable("sessionDecisions", [row(told)]);

function Pending() {
  return <>{usePendingDecisionItems(C).map((i) => <CardUntil key={i.decisionId} decision={{ status: "pending", until: i.until }} />)}</>;
}
const stack = { _id: "s1", short_id: "ds-1", title: "Rooms", decision_ids: [D], status: "open", created_at: 1 } as any;
const tool = { id: "t1", name: "Bash", input: JSON.stringify({ command: 'cast decide "Which room?" -o "One" -o "Two"' }) } as any;

test.each([
  ["the asks above a conversation's composer", <Pending key="asks" />],
  ["a stack's checklist", <StackChecklist key="stack" stack={stack} />],
  ["a task's decisions", <TaskDecisions key="task" taskId={T} />],
  ["the command in the conversation", <CastCommandBlock key="command" tool={tool} result={{ tool_use_id: "t1", content: "ok sd-1" } as any} conversationId={C as any} />],
] as [string, React.ReactNode][])("%s say so once the session was told", async (_, view) => {
  push();
  const box = document.createElement("div");
  document.body.appendChild(box);
  const root = createRoot(box);
  await act(async () => root.render(<ConvexProvider client={convex}><MemoryRouter>{view}</MemoryRouter></ConvexProvider>));
  expect(box.textContent).toContain("This time has passed.");
  expect(box.textContent).not.toContain(TOLD);
  await act(async () => push({ to: "asker", at: 2000 }));
  // A tracked store hands over what changed in batches, a moment later.
  for (let i = 0; i < 40 && !box.textContent!.includes(TOLD); i++) await act(async () => { await new Promise((r) => setTimeout(r, 25)); });
  expect(box.textContent).toContain(TOLD);
  await act(async () => root.unmount());
});

test("a language change repaints the deadline copy and date in the device's zone", async () => {
  const box = document.createElement("div");
  document.body.appendChild(box);
  const root = createRoot(box);
  const decision = { status: "pending", until: { at: Date.UTC(2030, 0, 7, 22), then: "The booking lapses." } } as any;
  try {
    await act(async () => root.render(<CardUntil decision={decision} />));
    expect(box.textContent).toContain("Answer by");
    await act(async () => useInboxStore.setState({ clientState: { ui: { locale: "zh-CN" } } } as any));
    expect(box.textContent).toContain("答复");
    expect(box.textContent).toContain("1月");
    expect(box.textContent).not.toContain("Jan");
  } finally {
    await act(async () => root.unmount());
    await act(async () => useInboxStore.setState({ clientState: { ui: { locale: "en" } } } as any));
  }
});
