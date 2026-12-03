import { replaceGlobals } from "../../test-helpers/globals";
import { afterAll, beforeAll, describe, expect, mock, test } from "bun:test";

// ct-105426. Switching between main pages (Inbox ↔ Chat) froze the page for
// 1–2.5 s inside the sidebar click. A main-page switch rewrites the ACTIVE
// tab's path (compat/tabRouting tabNavigate → updateTab), and RoutePane maps
// the new path to a different lazy page component, so the page the reader
// just left is torn down and the one they return to is mounted from scratch —
// every time, synchronously inside the click (the store update renders at
// sync priority). A page visited once in a tab must come back warm: a round
// trip Inbox → Chat → Inbox → Chat mounts each page exactly once.

import { JSDOM } from "jsdom";

import { closeDomWindow } from "../../test-helpers/domGlobals";
const dom = new JSDOM("<!doctype html><html><body></body></html>", {
  url: "https://app.test/inbox",
  pretendToBeVisual: true,
});
const restoreGlobals = replaceGlobals({
  window: dom.window,
  document: dom.window.document,
  navigator: dom.window.navigator,
  Element: dom.window.Element,
  IS_REACT_ACT_ENVIRONMENT: true,
});
afterAll(() => {
  closeDomWindow(dom);
  restoreGlobals();
});

type Tab = { id: string; path: string; title: string };
const state: {
  tabs: Tab[];
  activeTabId: string;
  switchTab: (id: string) => void;
  updateTab: (id: string, patch: Partial<Tab>) => void;
} = {
  tabs: [{ id: "tab_main", path: "/inbox", title: "Inbox" }],
  activeTabId: "tab_main",
  switchTab: (id) => { state.activeTabId = id; notify(); },
  updateTab: (id, patch) => {
    state.tabs = state.tabs.map((t) => (t.id === id ? { ...t, ...patch } : t));
    notify();
  },
};
let version = 0;
const listeners = new Set<() => void>();
function notify() { version++; for (const l of listeners) l(); }

const { mockInboxStore } = await import("./mockInboxStore");
const readState = mockInboxStore(() => state, {
  useTrackedStore: (_deps: unknown[]) => {
    const React = require("react");
    React.useSyncExternalStore(
      (cb: () => void) => { listeners.add(cb); return () => listeners.delete(cb); },
      () => version,
    );
    return readState();
  },
});

mock.module("../../hooks/useConversationMessages", () => ({
  useConversationMessages: () => {},
}));

// Stand-ins for the two main pages that count their own mounts and unmounts.
const mounts = { inbox: 0, chat: 0 };
const unmounts = { inbox: 0, chat: 0 };
function countingPage(name: "inbox" | "chat") {
  return function Page() {
    const React = require("react");
    React.useEffect(() => {
      mounts[name]++;
      return () => { unmounts[name]++; };
    }, []);
    return <div data-page={name} />;
  };
}
mock.module("@/app/inbox/page", () => ({ default: countingPage("inbox") }));
mock.module("@/app/chat/page", () => ({ default: countingPage("chat") }));

const { TabContent } = await import("../TabContent");
const { MemoryRouter } = await import("react-router");
const React = await import("react");
const { createRoot } = await import("react-dom/client");
const act: <T>(cb: () => T | Promise<T>) => Promise<T> = (React as any).act;

const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 20)); });
// What a sidebar click does to the active tab (compat/tabRouting tabNavigate).
async function go(path: string, title: string) {
  await act(async () => state.updateTab("tab_main", { path, title }));
  await settle();
}

describe("main page switch in one tab (ct-105426)", () => {
  let container: HTMLElement;
  let root: ReturnType<typeof createRoot>;

  beforeAll(async () => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () =>
      root.render(
        <MemoryRouter initialEntries={["/inbox"]}>
          <TabContent />
        </MemoryRouter>,
      ),
    );
    await settle();
  });

  afterAll(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  test("Inbox → Chat → Inbox → Chat mounts each page once and tears neither down", async () => {
    expect(document.querySelector('[data-page="inbox"]')).not.toBeNull();

    await go("/chat", "Chat");
    expect(document.querySelector('[data-page="chat"]')).not.toBeNull();
    await go("/inbox", "Inbox");
    await go("/chat", "Chat");

    expect({ mounts, unmounts }).toEqual({
      mounts: { inbox: 1, chat: 1 },
      unmounts: { inbox: 0, chat: 0 },
    });
  });
});
