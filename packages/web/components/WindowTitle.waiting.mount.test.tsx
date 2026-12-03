// ct-104978: when another session the person runs starts waiting on them,
// the conversation they are working in must say so. The window title is the
// one cue every tab and window wears: its leading count has to go up when a
// session other than the one on screen lands in Needs You, the same rows the
// sidebar's Inbox count already counts (useNeedsInputCount).
// Run: cd packages/web && bun test --isolate components/WindowTitle.waiting.mount.test.tsx
import { afterAll, expect, test } from "bun:test";
import { JSDOM } from "jsdom";
import { indexedDB, IDBKeyRange } from "fake-indexeddb";
import { replaceGlobals } from "../test-helpers/globals";
import { closeDomWindow } from "../test-helpers/domGlobals";

const dom = new JSDOM("<!doctype html><html><head><title></title></head><body><div id='root'></div></body></html>", { url: `http://localhost/inbox?s=${"w".repeat(32)}`, pretendToBeVisual: true });
const restoreGlobals = replaceGlobals({
  window: dom.window,
  document: dom.window.document,
  navigator: dom.window.navigator,
  HTMLElement: dom.window.HTMLElement,
  Element: dom.window.Element,
  Node: dom.window.Node,
  localStorage: dom.window.localStorage,
  sessionStorage: dom.window.sessionStorage,
  indexedDB,
  IDBKeyRange,
  IS_REACT_ACT_ENVIRONMENT: true,
});

const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { MemoryRouter } = await import("react-router");
const { useInboxStore } = await import("../store/inboxStore");
const { WindowTitle } = await import("./WindowTitle");
const { useNeedsInputCount } = await import("../hooks/useNeedsInputCount");

afterAll(() => {
  closeDomWindow(dom);
  restoreGlobals();
});

const ME = "m".repeat(32);
const WORKING = "w".repeat(32);
const ONBOARDING = "o".repeat(32);
const now = Date.now();
const base = { user_id: ME, agent_type: "claude_code", updated_at: now - 60_000, agent_status_updated_at: now - 60_000, last_heartbeat: now, has_pending: false, last_role_is_user: false };

let sidebarCount = -1;
function SidebarCount() {
  sidebarCount = useNeedsInputCount();
  return null;
}

test("a session that starts waiting on the person raises the window title's count", async () => {
  useInboxStore.setState({
    currentUser: { _id: ME, name: "Me" },
    clientState: { ui: { inbox_scope: "mine", inbox_show_old: true } },
    sessions: {
      // The conversation on screen, busy with the person.
      [WORKING]: { ...base, _id: WORKING, session_id: "s-working", title: "Ticker day cards timeline", status: "active", agent_status: "working", is_idle: false, message_count: 30 },
    },
  } as any);

  const root = createRoot(document.getElementById("root")!);
  await act(async () => root.render(<MemoryRouter initialEntries={[`/inbox?s=${WORKING}`]}><WindowTitle /><SidebarCount /></MemoryRouter>));
  expect(document.title).toContain("Ticker day cards timeline");
  expect(document.title.startsWith("(")).toBe(false);

  // Another session settled a minute ago and now waits on the person (a row
  // that settled seconds ago still reads Working inside the settle grace).
  await act(async () => {
    const sessions = useInboxStore.getState().sessions as Record<string, any>;
    useInboxStore.setState({
      sessions: { ...sessions, [ONBOARDING]: { ...base, _id: ONBOARDING, session_id: "s-onboarding", title: "Onboarding modal restyle", status: "active", agent_status: "idle", is_idle: true, thread_state_status: "blocked", message_count: 12 } },
    } as any);
  });

  // The store counts it as waiting on the person: the sidebar shows 1.
  expect(sidebarCount).toBe(1);
  // The conversation they are working in must say so too.
  expect(document.title).toMatch(/^\(1\b.*Ticker day cards timeline/);

  await act(async () => root.unmount());
});
