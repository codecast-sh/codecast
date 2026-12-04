// ct-105678: a localhost link an agent posts in a conversation must open its
// pane FOR that conversation's agent session. The pane routes a loopback
// address to the machine serving it only when the source carries
// `session` (useServedLoopback in components/browser/BrowserPane.tsx keys on
// the conversation whose session_id equals it); without it the pane probes
// this window's machine, finds nothing, and shows a failure card.
// Run: bun test --timeout 120000 components/__tests__/loopbackUrlPillSession.mount.test.tsx
import { test, expect, beforeAll, afterAll, mock } from "bun:test";
import "fake-indexeddb/auto";
import { closeDomWindow } from "../../test-helpers/domGlobals";

let React: typeof import("react");
let createRoot: typeof import("react-dom/client").createRoot;
let dom: any;
const opened: any[] = [];

beforeAll(async () => {
  const { JSDOM } = await import("jsdom");
  dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "https://local.codecast.sh", pretendToBeVisual: true });
  for (const key of ["window", "document", "navigator", "HTMLElement", "HTMLAnchorElement", "Element", "Node", "Event", "MouseEvent", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame", "localStorage", "sessionStorage"]) {
    const v = (dom.window as any)[key];
    if (v !== undefined) Object.defineProperty(globalThis, key, { value: v, configurable: true, writable: true });
  }
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  React = await import("react");
  const realStage = { ...(await import("../../lib/stage")) };
  mock.module("../../lib/stage", () => ({
    ...realStage,
    openBrowserPane: (source: any, opts?: any) => { opened.push({ source, opts }); return true; },
  }));
  ({ createRoot } = await import("react-dom/client"));
}, 120_000);

afterAll(() => { if (dom) closeDomWindow(dom); });

test("an agent's localhost link in a transcript opens its pane with the conversation's session", async () => {
  const { useInboxStore } = await import("../../store/inboxStore");
  const { ReferenceScopeContext } = await import("../../lib/entityDisplay");
  const { LoopbackUrlPill } = await import("../LoopbackUrlPill");
  const h = React.createElement;

  const conversationId = "conv_loopback_1";
  const sessionUuid = "8a1f2c3d-agent-session";
  useInboxStore.setState((s: any) => ({
    conversations: { ...s.conversations, [conversationId]: { _id: conversationId, session_id: sessionUuid, title: "replay" } },
  }));

  const root = createRoot(document.getElementById("root")!);
  React.act(() => {
    root.render(
      h(ReferenceScopeContext.Provider, { value: { conversationId } },
        h(LoopbackUrlPill, { url: "http://127.0.0.1:5013/__replay/restart?at=1200" })),
    );
  });
  const a = document.querySelector("a")!;
  expect(a).toBeTruthy();
  React.act(() => { a.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 })); });

  expect(opened.length).toBe(1);
  expect(opened[0].source.kind).toBe("url");
  expect(opened[0].source.url).toBe("http://127.0.0.1:5013/__replay/restart?at=1200");
  // The session is what lets the pane reach the agent's machine.
  expect(opened[0].source.session).toBe(sessionUuid);
  React.act(() => root.unmount());
});
