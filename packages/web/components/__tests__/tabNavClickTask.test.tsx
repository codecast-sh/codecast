import { replaceGlobals } from "../../test-helpers/globals";
import { afterAll, beforeAll, describe, expect, mock, test } from "bun:test";

// ct-102329. A replay showed nearly every route-changing click (Chat, a chat
// channel, a conversation) holding the page for 0.4-0.9 s inside the click
// handler (`DIV#root.onclick`), most of it forced layout. Inside the tab
// shell a link click does not go through react-router's transition: the
// Link's handler calls tabNavigate, which writes the active tab's path into
// the store (`updateTab`). TabContent reads tabs through a store
// subscription, and React renders a store update synchronously, so the whole
// destination page renders, commits and runs its layout effects (where pages
// measure themselves) inside the click's own task. Every one of those reads
// lands on a DOM the commit just changed, so each is a forced layout.
//
// This test clicks a real Link inside a real TabContent over the real store
// and asserts the destination page does not render inside the click's task
// (its handler and the microtasks after it), while the navigation still
// lands once the task is over.

import { JSDOM } from "jsdom";
import { indexedDB, IDBKeyRange } from "fake-indexeddb";
import { closeDomWindow } from "../../test-helpers/domGlobals";

const dom = new JSDOM("<!doctype html><html><body></body></html>", {
  url: "https://app.test/tasks",
  pretendToBeVisual: true,
});
const restoreGlobals = replaceGlobals({
  window: dom.window,
  document: dom.window.document,
  navigator: dom.window.navigator,
  location: dom.window.location,
  history: dom.window.history,
  Element: dom.window.Element,
  HTMLElement: dom.window.HTMLElement,
  MouseEvent: dom.window.MouseEvent,
  indexedDB,
  IDBKeyRange,
  IS_REACT_ACT_ENVIRONMENT: true,
});
afterAll(() => {
  closeDomWindow(dom);
  restoreGlobals();
});

// What the click's task did: set while the click handler and its microtasks
// run, cleared by a macrotask queued before the click. It is a setImmediate
// because React's scheduler posts its later tasks (transitions, deferred
// renders, passive effects) with setImmediate outside a browser: queued
// first, the marker runs before any of them, as the click's task ends before
// them in a browser.
let inClickTask = false;
const chatRendersInTask: string[] = [];
let chatCommits = 0;

mock.module("../../hooks/useConversationMessages", () => ({ useConversationMessages: () => {} }));
mock.module("@/app/tasks/page", () => ({
  default: function TasksPage() {
    const Link = require("next/link").default;
    return (
      <div data-page="tasks">
        <Link href="/chat" data-go-chat>Chat</Link>
      </div>
    );
  },
}));
mock.module("@/app/chat/page", () => ({
  default: function ChatPage() {
    const React = require("react");
    if (inClickTask) chatRendersInTask.push("render");
    const ref = React.useRef(null);
    // A page measures itself once it is in the DOM, as the real chat page,
    // transcript and composer do in their layout effects.
    React.useLayoutEffect(() => {
      chatCommits++;
      if (inClickTask) chatRendersInTask.push("layout read");
      ref.current?.getBoundingClientRect();
    });
    return <div data-page="chat" ref={ref} />;
  },
}));

const React = await import("react");
const { createRoot } = await import("react-dom/client");
const { MemoryRouter } = await import("react-router");
const { useInboxStore } = await import("../../store/inboxStore");
const { TabContent } = await import("../TabContent");
const act: <T>(cb: () => T | Promise<T>) => Promise<T> = (React as any).act;

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const activePath = () => {
  const s = useInboxStore.getState();
  return s.tabs.find((t) => t.id === s.activeTabId)?.path;
};
const onScreen = (page: string) => !!document.querySelector(`[data-tab-id="tab_a"] [data-page="${page}"]`);

describe("a link click inside the tab shell", () => {
  let container: HTMLElement;
  let root: ReturnType<typeof createRoot>;

  beforeAll(async () => {
    (useInboxStore.getState() as any)._setDispatch?.(async () => undefined);
    useInboxStore.setState({ tabs: [{ id: "tab_a", path: "/tasks", title: "Tasks" }], activeTabId: "tab_a" } as any);
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => root.render(<MemoryRouter initialEntries={["/tasks"]}><TabContent /></MemoryRouter>));
    await act(async () => { await wait(30); });
    // Visit the chat page once and come back, so its lazy chunk is loaded:
    // the replay's clicks went to pages the person had already opened.
    await act(async () => { useInboxStore.getState().updateTab("tab_a", { path: "/chat", title: "Chat" }); });
    await act(async () => { await wait(30); });
    expect(onScreen("chat")).toBe(true);
    await act(async () => { useInboxStore.getState().updateTab("tab_a", { path: "/tasks", title: "Tasks" }); });
    await act(async () => { await wait(30); });
    expect(onScreen("tasks")).toBe(true);
  });

  afterAll(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  test("renders the destination page after the click's task, not inside it", async () => {
    const link = document.querySelector<HTMLAnchorElement>("[data-go-chat]");
    expect(link).not.toBeNull();
    const commitsBefore = chatCommits;

    // Outside act(), so React schedules the click's work as a browser would.
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = false;
    const taskOver = new Promise<void>((r) => setImmediate(() => { inClickTask = false; r(); }));
    inClickTask = true;
    link!.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
    await taskOver;

    // The navigation itself still lands, shortly after.
    for (let i = 0; i < 100 && !onScreen("chat"); i++) await wait(10);
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
    expect(activePath()).toBe("/chat");
    expect(onScreen("chat")).toBe(true);
    expect(chatCommits).toBeGreaterThan(commitsBefore);

    // Nothing of the destination page ran inside the click's task.
    expect(chatRendersInTask).toEqual([]);
  });
});
