// ct-108491: choosing a session from search lands on /inbox?s=<hit>. The inbox
// then shows the hit one of two ways without moving currentSessionId: a closed
// or hidden session opens as a peek (viewingDismissedId), and one the store
// does not hold yet (a teammate's) is held while it loads or is refused
// (heldViewId). The window title must name what the pane shows. Today it reads
// only currentSessionId, so it keeps naming the session the person left
// ("Codecast Inbox | Pre-deploy adversarial review" 5s after choosing the hit,
// replay rp-38068).
// Run: cd packages/web && bun test components/WindowTitle.heldView.mount.test.tsx

import { afterEach, describe, expect, test } from "bun:test";
import { closeDomWindow } from "../test-helpers/domGlobals";

const PREVIOUS = "jx7c9406rhkq69qr3bcgk115598jjh13";
const HIT = "jx78144fr8s6yr35bvqa1wxn8n8kt4y5";
const PREVIOUS_TITLE = "Pre-deploy adversarial review";
const HIT_TITLE = "Team data controls videos";

const row = (id: string, title: string, extra: Record<string, unknown> = {}) => ({
  _id: id,
  session_id: `s-${id}`,
  title,
  agent_type: "claude_code",
  message_count: 3,
  updated_at: Date.now(),
  started_at: Date.now(),
  is_idle: true,
  user_id: "me",
  ...extra,
});

let cleanup: (() => void) | null = null;
afterEach(() => { cleanup?.(); cleanup = null; });

async function titleFor(state: Record<string, unknown>): Promise<string> {
  const { JSDOM } = await import("jsdom");
  const dom = new JSDOM("<!doctype html><html><head><title></title></head><body><div id='root'></div></body></html>", {
    url: `https://local.codecast.sh/inbox?s=${HIT}`,
  });
  for (const key of ["window", "document", "navigator", "HTMLElement", "Element", "Node", "MutationObserver", "CustomEvent", "Event", "getComputedStyle"]) {
    Object.defineProperty(globalThis, key, { value: (dom.window as any)[key], configurable: true, writable: true });
  }
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

  const React = await import("react");
  const { createRoot } = await import("react-dom/client");
  const { MemoryRouter } = await import("react-router");
  const { useInboxStore } = await import("../store/inboxStore");
  const { WindowTitle } = await import("./WindowTitle");
  const { declareViewNav } = await import("../store/viewNav");

  const before = useInboxStore.getState();
  // A person's choice, declared, so the view guard lets the pointer move.
  declareViewNav("gesture");
  useInboxStore.setState({ currentUser: { _id: "me" } as any, ...state } as any);
  const root = createRoot(document.getElementById("root")!);
  React.act(() => {
    root.render(React.createElement(MemoryRouter, { initialEntries: [`/inbox?s=${HIT}`] }, React.createElement(WindowTitle)));
  });
  // The fixture must hold: the guard reverts an undeclared pointer write,
  // and a null pointer would let the ?s= fallback pass every case.
  expect(useInboxStore.getState().currentSessionId).toBe(state.currentSessionId as string);
  const title = document.title;
  cleanup = () => {
    React.act(() => root.unmount());
    declareViewNav("gesture");
    useInboxStore.setState(before, true);
    closeDomWindow(dom);
  };
  return title;
}

describe("WindowTitle names the session the inbox shows, not the one the person left", () => {
  test("guard: a hit that becomes the current session titles the window", async () => {
    const title = await titleFor({
      sessions: { [PREVIOUS]: row(PREVIOUS, PREVIOUS_TITLE), [HIT]: row(HIT, HIT_TITLE) },
      currentSessionId: HIT,
      viewingDismissedId: null,
      heldViewId: null,
    });
    expect(title).toContain(HIT_TITLE);
  });

  test("a hit opened as a peek (closed session) titles the window, not the previous session", async () => {
    const title = await titleFor({
      sessions: { [PREVIOUS]: row(PREVIOUS, PREVIOUS_TITLE), [HIT]: row(HIT, HIT_TITLE, { dismissed_at: Date.now() - 60_000 }) },
      currentSessionId: PREVIOUS,
      viewingDismissedId: HIT,
      heldViewId: null,
    });
    expect(title).not.toContain(PREVIOUS_TITLE);
    expect(title).toContain(HIT_TITLE);
  });

  test("a teammate's hit held while it loads (not in the store) does not title the window with the previous session", async () => {
    const title = await titleFor({
      sessions: { [PREVIOUS]: row(PREVIOUS, PREVIOUS_TITLE) },
      currentSessionId: PREVIOUS,
      viewingDismissedId: null,
      heldViewId: HIT,
    });
    expect(title).not.toContain(PREVIOUS_TITLE);
  });
});
