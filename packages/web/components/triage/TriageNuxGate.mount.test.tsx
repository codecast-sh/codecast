// The inbox triage tour opens itself only when the board has something on it
// to triage (ct-106051). An account whose sessions are all closed has rows in
// the store but nothing in the board's bands, so the tour's closing "Start
// triaging" would land the person on an empty board: the gate must stay shut.
// Run: bun test components/triage/TriageNuxGate.mount.test.tsx
import { afterAll, beforeAll, expect, mock, test } from "bun:test";
import { closeDomWindow } from "../../test-helpers/domGlobals";

let readyArgs: boolean[] = [];
let React: typeof import("react");
let act: typeof import("react").act;
let createRoot: typeof import("react-dom/client").createRoot;
let useInboxStore: typeof import("../../store/inboxStore").useInboxStore;
let TriageNuxGate: typeof import("./TriageNux").TriageNuxGate;
let dom: any;

beforeAll(async () => {
  const { JSDOM } = await import("jsdom");
  dom = new JSDOM(`<!doctype html><html><body><div id="root"></div></body></html>`, { url: "https://local.codecast.sh/inbox", pretendToBeVisual: true });
  for (const key of ["window", "document", "navigator", "HTMLElement", "Element", "Node", "MutationObserver", "CustomEvent", "Event", "KeyboardEvent", "MouseEvent", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame"]) {
    Object.defineProperty(globalThis, key, { value: (dom.window as any)[key], configurable: true, writable: true });
  }
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

  const realNav = { ...(await import("next/navigation")) };
  mock.module("next/navigation", () => ({ ...realNav, usePathname: () => "/inbox" }));
  const realAuto = { ...(await import("../../tours/useTourAutoStart")) };
  mock.module("../../tours/useTourAutoStart", () => ({
    ...realAuto,
    useTourAutoStart: (_id: string, ready: boolean) => { readyArgs.push(ready); },
  }));
  const realFirstRun = { ...(await import("../../lib/firstRun")) };
  mock.module("../../lib/firstRun", () => ({ ...realFirstRun, useFirstRun: () => "no" }));
  const realRouting = { ...(await import("../../lib/inboxRouting")) };
  mock.module("../../lib/inboxRouting", () => ({ ...realRouting, isInboxSessionView: () => true }));

  React = await import("react");
  act = React.act;
  ({ createRoot } = await import("react-dom/client"));
  ({ useInboxStore } = await import("../../store/inboxStore"));
  ({ TriageNuxGate } = await import("./TriageNux"));
});

afterAll(() => closeDomWindow(dom.window));

const ME = "k17me000000000000000000000000000";
function session(id: string, extra: Record<string, unknown> = {}) {
  const now = Date.now();
  return {
    _id: id, conversation_id: id, user_id: ME, title: `Session ${id.slice(-2)}`,
    session_id: `sess-${id}`, agent_type: "claude_code", message_count: 12,
    started_at: now - 3_600_000, updated_at: now - 60_000, is_connected: false,
    ...extra,
  };
}

async function gateReadyWith(sessions: Record<string, unknown>): Promise<boolean> {
  readyArgs = [];
  useInboxStore.setState({ sessions: sessions as any, currentUser: { _id: ME } as any });
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => root.render(React.createElement(TriageNuxGate)));
  await act(async () => root.unmount());
  host.remove();
  return readyArgs[readyArgs.length - 1];
}

test("an account whose sessions are all closed does not auto-start the triage tour", async () => {
  const closedAt = Date.now() - 86_400_000;
  const ids = ["k17aa000000000000000000000000001", "k17aa000000000000000000000000002"];
  const sessions = Object.fromEntries(ids.map((id) => [id, session(id, { inbox_dismissed_at: closedAt, inbox_closed_at: closedAt })]));
  expect(await gateReadyWith(sessions)).toBe(false);
});

test("guard: an account with an open session on the board still auto-starts the tour", async () => {
  const id = "k17aa000000000000000000000000003";
  expect(await gateReadyWith({ [id]: session(id, { is_connected: true, updated_at: Date.now() - 5_000 }) })).toBe(true);
});
