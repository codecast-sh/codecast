// Observer suggestions on web: evidence links, optimistic Dismiss, the opt-in,
// and exclusion from the real queue predicates.
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { act } from "react";
import { JSDOM } from "jsdom";
import { replaceGlobals } from "../../../test-helpers/globals";
import { closeDomWindow } from "../../../test-helpers/domGlobals";
import { useInboxStore } from "../../../store/inboxStore";
import { buildDecisionQueue } from "../../../hooks/useDecisionQueue";
import { pendingDecisionConvIds } from "../../../lib/decisionQueue";
import { QUEUE_SYNC } from "../../../hooks/useSyncSessionDecisions";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { pretendToBeVisual: true, url: "https://codecast.sh/conversation/c1" });
const restoreGlobals = replaceGlobals({
  window: dom.window,
  document: dom.window.document,
  navigator: dom.window.navigator,
  HTMLElement: dom.window.HTMLElement,
  localStorage: dom.window.localStorage,
  getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
  IS_REACT_ACT_ENVIRONMENT: true,
});
const { createRoot } = await import("react-dom/client");
const { ObserverSuggestions } = await import("../ObserverSuggestions");

const s = () => useInboxStore.getState() as any;
const ME = "u".repeat(32);
const suggestion = (id: string, extra: Record<string, unknown> = {}) => ({
  _id: id, conversation_id: "c1", session_id: "s1", user_id: ME, question: `Ask ${id}`, options: [], blocking: false, silent: true,
  status: "suggested", asked_user_ids: [], in_queue: false, created_at: 1, observer: { fingerprint: id, evidence: ["msg_a", "msg_b"], state: "open", at: 1 }, ...extra,
});

let calls: Array<[string, unknown[]]> = [];
const owner = {};
beforeAll(() => s()._setDispatch(async (action: string, args: unknown[]) => { calls.push([action, args]); return null; }, { owner }));
afterAll(() => { s()._clearDispatch(owner); closeDomWindow(dom); restoreGlobals(); });
beforeEach(() => {
  calls = [];
  useInboxStore.setState({
    currentUser: { _id: ME, name: "Ada" },
    sessionDecisions: {
      sd1: suggestion("sd1"),
      sd2: suggestion("sd2", { observer: { fingerprint: "sd2", evidence: ["msg_c"], state: "dismissed", at: 1 } }),
      sd3: suggestion("sd3", { conversation_id: "c2" }),
    },
    pending: {},
  } as any);
});

async function mount(scrolled: string[]) {
  const host = dom.window.document.createElement("div");
  dom.window.document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => { root.render(<ObserverSuggestions conversationId="c1" scrollToMessage={(id) => scrolled.push(id)} />); });
  return { host, root };
}

test("shows this conversation's open suggestions, each linking its evidence", async () => {
  const scrolled: string[] = [];
  const { host, root } = await mount(scrolled);
  const items = host.querySelectorAll("[data-observer-suggestion]");
  expect([...items].map((li) => li.getAttribute("data-observer-suggestion"))).toEqual(["sd1"]);
  expect(host.textContent).toContain("suggested");
  const buttons = [...items[0].querySelectorAll("button")] as HTMLButtonElement[];
  await act(async () => { buttons[0].click(); });
  await act(async () => { buttons.find((b) => b.getAttribute("aria-label") === "Show message 2")!.click(); });
  expect(scrolled).toEqual(["msg_a", "msg_b"]);
  await act(async () => root.unmount());
});

test("Dismiss paints at once and rides dispatch", async () => {
  const { host, root } = await mount([]);
  const dismiss = host.querySelector("[aria-label='Dismiss suggestion']") as HTMLButtonElement;
  await act(async () => { dismiss.click(); });
  expect(s().sessionDecisions.sd1.observer.state).toBe("dismissed");
  expect(s().sessionDecisions.sd1.observer.at).toBe(1);
  expect(host.querySelectorAll("[data-observer-suggestion]")).toHaveLength(0);
  expect(calls[0]).toEqual(["dismissObserverSuggestion", ["sd1"]]);
  await act(async () => root.unmount());
});

test("a suggestion the server closed leaves the store with the next queue answer", () => {
  // The answer after a resolve or a dismiss elsewhere simply stops sending sd1.
  s().syncTable("sessionDecisions", [s().sessionDecisions.sd3], QUEUE_SYNC);
  expect(Object.keys(s().sessionDecisions)).toEqual(["sd3"]);
});

test("never enters the queue or lifts the session as asking", () => {
  const decisions = s().sessionDecisions;
  expect(buildDecisionQueue(decisions, {}, {}, ME)).toEqual([]);
  expect(pendingDecisionConvIds(decisions, ME).size).toBe(0);
});

test("the opt-in paints on currentUser and rides dispatch", () => {
  s().setAskObserverEnabled(true);
  expect(s().currentUser.ask_observer_enabled).toBe(true);
  s().setAskObserverEnabled(false);
  expect(s().currentUser.ask_observer_enabled).toBeUndefined();
  expect(calls.map((c) => c[0])).toEqual(["setAskObserverEnabled", "setAskObserverEnabled"]);
});
