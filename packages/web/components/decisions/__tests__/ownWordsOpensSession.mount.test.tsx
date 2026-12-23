// Answering a decision in your own words ("Answer in your own words; this goes
// to the agent as a message.") opens the asking session in the inbox right
// after and puts it in the viewer's inbox — while picking a structured option
// stays on the decision surface. A standing role session (like CEO) with an
// in-flight send leaves hidden for working immediately instead of vanishing
// from the inbox.
import { afterAll, beforeEach, expect, mock, test } from "bun:test";
import React, { act } from "react";
import { JSDOM } from "jsdom";
import { replaceGlobals } from "../../../test-helpers/globals";
import { closeDomWindow } from "../../../test-helpers/domGlobals";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { pretendToBeVisual: true, url: "https://codecast.sh/decisions/sd-1" });
const restoreGlobals = replaceGlobals({
  window: dom.window, document: dom.window.document, navigator: dom.window.navigator,
  HTMLElement: dom.window.HTMLElement, Element: dom.window.Element, Node: dom.window.Node,
  KeyboardEvent: dom.window.KeyboardEvent, MouseEvent: dom.window.MouseEvent, Event: dom.window.Event,
  localStorage: dom.window.localStorage, sessionStorage: dom.window.sessionStorage,
  getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
  IS_REACT_ACT_ENVIRONMENT: true, CSS: { escape: (s: string) => s }, MutationObserver: dom.window.MutationObserver,
  requestAnimationFrame: (f: any) => setTimeout(f, 0), cancelAnimationFrame: clearTimeout,
  ResizeObserver: class { observe() {} unobserve() {} disconnect() {} }, IntersectionObserver: class { observe() {} disconnect() {} },
});

const pushed: string[] = [];
mock.module("next/link", () => ({ default: ({ href, children, ...rest }: any) => React.createElement("a", { href, ...rest }, children) }));
mock.module("next/navigation", () => ({
  useRouter: () => ({ push: (href: string) => { pushed.push(href); }, replace: (href: string) => { pushed.push(href); } }),
  useSearchParams: () => new URLSearchParams(), usePathname: () => "/decisions/sd-1", useShellPathname: () => "/decisions/sd-1", useParams: () => ({}),
}));
const convexReact = await import("convex/react");
mock.module("convex/react", () => ({ ...convexReact, useQuery: () => undefined, useQueries: () => ({}), useMutation: () => async () => undefined, useConvex: () => ({ query: async () => null, mutation: async () => null, action: async () => null }) }));
const noThrow = await import("../../../hooks/useQueryNoThrow");
mock.module("../../../hooks/useQueryNoThrow", () => ({ ...noThrow, useQueryNoThrow: () => ({ data: undefined }) }));

const { createRoot } = await import("react-dom/client");
const { MemoryRouter } = await import("react-router");
const { useInboxStore, placeInboxRows } = await import("../../../store/inboxStore");
const { DecisionDocument } = await import("../DecisionDocument");
const { DecisionCompactCard } = await import("../DecisionCompactCard");

const s = () => useInboxStore.getState() as any;
const owner = {};
s()._setDispatch(async () => null, { owner });
afterAll(() => { s()._clearDispatch(owner); closeDomWindow(dom); restoreGlobals(); });

const D = "d".repeat(32);
const C = "c".repeat(32);
const U = "u".repeat(32);
const NOW = Date.now();
const decision: any = {
  _id: D, short_id: "sd-1", conversation_id: C, session_id: "s1",
  question: "Hold the emails?", options: [{ label: "Yes, hold them" }, { label: "Send now" }],
  blocking: true, status: "pending", kind: "single", created_at: NOW - 60_000, asked_user_ids: [U],
};

beforeEach(() => {
  pushed.length = 0;
  useInboxStore.setState({
    currentUser: { _id: U, name: "Ashot" },
    tabs: [], activeTabId: null,
    currentSessionId: null, viewingDismissedId: null, pendingNavigateId: null,
    tasks: {}, decisionStacks: {}, decisionDetails: {},
    sessionDecisions: { [D]: { ...decision } },
    sessions: { [C]: { _id: C, title: "CEO", user_id: U, updated_at: NOW - 1_000, message_count: 5, inbox_stashed_at: NOW - 5_000 } },
    pendingMessages: {}, pending: {},
  } as any);
  s().syncTable("decisionDetails", [{ _id: D, decision: { ...decision }, doc: null, task: null, stack: null, ladder: [], asked_users: [{ _id: U, name: "Ashot" }], holder_role: null, grant_offer: null, grant: null }]);
});

async function mount(ui: React.ReactNode) {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  await act(async () => { root.render(<MemoryRouter initialEntries={["/decisions/sd-1"]}>{ui}</MemoryRouter>); });
  return { host, unmount: () => act(async () => { root.unmount(); host.remove(); }) };
}

async function typeAndSend(host: HTMLElement, text: string) {
  const box = host.querySelector<HTMLTextAreaElement>("[data-own-words] textarea")!;
  const setValue = Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype, "value")!.set!;
  await act(() => { setValue.call(box, text); box.dispatchEvent(new dom.window.Event("input", { bubbles: true })); });
  await act(async () => {
    box.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await new Promise((r) => setTimeout(r, 10));
  });
}

test("DecisionDocument: answering in your own words restores the session into the inbox and opens it", async () => {
  const { host, unmount } = await mount(<DecisionDocument id={D} pager={false} />);
  await typeAndSend(host, "Hold only the cold outreach ones");
  expect(s().sessionDecisions[D]?.status).toBe("answered");
  expect(s().sessionDecisions[D]?.answer_text).toBe("Hold only the cold outreach ones");
  expect(s().sessions[C].inbox_stashed_at).toBeNull();
  expect(s().currentSessionId).toBe(C);
  expect(pushed).toEqual([`/inbox?s=${C}`]);
  await unmount();
});

test("DecisionDocument: picking a structured option does not navigate away to the session", async () => {
  const { host, unmount } = await mount(<DecisionDocument id={D} pager={false} />);
  await act(async () => { host.querySelector<HTMLButtonElement>('[data-option="0"]')!.click(); });
  expect(s().sessionDecisions[D]?.status).toBe("answered");
  expect(pushed).toEqual([]);
  await unmount();
});

test("DecisionCompactCard: answering in your own words restores the session into the inbox and opens it", async () => {
  const { host, unmount } = await mount(<DecisionCompactCard decision={s().sessionDecisions[D]} />);
  await typeAndSend(host, "Hold only the cold outreach ones");
  expect(s().sessionDecisions[D]?.status).toBe("answered");
  expect(s().sessions[C].inbox_stashed_at).toBeNull();
  expect(s().currentSessionId).toBe(C);
  expect(pushed).toEqual([`/inbox?s=${C}`]);
  await unmount();
});

test("standing role session (CEO) with an in-flight send stays in the inbox as working instead of hidden", () => {
  const ceo: any = {
    _id: C, title: "CEO", user_id: U, status: "active", updated_at: NOW - 1_000, started_at: NOW - 60_000,
    message_count: 10, is_idle: true, agent_status: "idle", is_anchor: true, standing_role_id: "r_ceo",
    last_turn_origin: "machine",
  };
  const baseState: any = {
    sessions: { [C]: ceo },
    sessionsWithQueuedMessages: new Set<string>(),
    pendingMessages: { [C]: [{ _id: "tmp-1", client_id: "tmp-1", role: "user", content: "Hold only cold outreach", timestamp: NOW, _optimistic: true }] },
    clientState: { ui: { inbox_scope: "mine", inbox_show_old: false } },
    currentUser: { _id: U },
    sessionDecisions: {},
    questionResolutions: {},
    pendingSessionCreates: {},
    blockedReviveRequestedAt: {},
    settingsData: {},
    newSessionHolds: {},
    pending: {},
  };
  const placed = placeInboxRows(baseState, { focusedId: C, scope: "mine", now: NOW });
  expect(placed.placements.get(C)?.bucket).toBe("working");
  expect(placed.working.map((r: any) => r._id)).toContain(C);
});
