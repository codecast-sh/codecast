// ct-104318: loading the app with the dock closed and a daemon reachable must
// not build a terminal. TerminalDock warms TerminalPanel on the first idle
// moment; the panel then opened a 20,000-line xterm (one per surviving tmux
// session) into a display:none panel, and one of xterm's idle tasks froze the
// page for ~19 s before the person's first click. Nobody opened the dock, so
// no xterm should exist yet. Opening the dock still gives a shell.
// Run: bun test components/terminal/TerminalDock.warm.mount.test.tsx
import { afterAll, beforeAll, describe, expect, mock, test } from "bun:test";

import { closeDomWindow } from "../../test-helpers/domGlobals";

const ENDPOINT = { port: 4444, token: "tok", deviceId: "dev1", tmux: true };
const opened: Array<{ name?: string }> = [];

const realEndpoint = { ...(await import("../../lib/terminal/endpoint")) };
mock.module("../../lib/terminal/endpoint", () => ({
  ...realEndpoint,
  getTerminalEndpoint: async () => ENDPOINT,
  // Two tmux sessions survived the last visit, as on a returning user's machine.
  probeEndpoint: async () => [
    { name: "cast-term-a", path: "/tmp", command: "zsh", created: 1, attached: 0 },
    { name: "cast-term-b", path: "/tmp", command: "zsh", created: 2, attached: 0 },
  ],
}));

const realSessions = { ...(await import("../../lib/terminal/termSessions")) };
mock.module("../../lib/terminal/termSessions", () => ({
  ...realSessions,
  // Each call here is a new xterm with 20,000 lines of scrollback.
  openTerminal: (opts: { name?: string }) => {
    opened.push({ name: opts.name });
    return `fake${opened.length}`;
  },
  attachToContainer: () => {},
}));

let dom: any;
let root: any;
let act: any;
let useInboxStore: any;

async function settle() {
  for (let i = 0; i < 10; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  }
}

beforeAll(async () => {
  const { JSDOM } = await import("jsdom");
  dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "https://local.codecast.sh" });
  for (const key of ["window", "document", "navigator", "HTMLElement", "Element", "Node", "MutationObserver", "CustomEvent", "Event", "getComputedStyle"]) {
    Object.defineProperty(globalThis, key, { value: (dom.window as any)[key], configurable: true, writable: true });
  }
  // The browser goes idle right after load.
  (globalThis as any).requestIdleCallback = (cb: () => void) => setTimeout(cb, 0);
  (globalThis as any).cancelIdleCallback = (h: any) => clearTimeout(h);
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

  const React = await import("react");
  act = React.act;
  ({ useInboxStore } = await import("../../store/inboxStore"));
  useInboxStore.setState((s: any) => ({ workspace: { ...s.workspace, dock: { ...s.workspace.dock, pane: null } } }));

  const { ConvexProvider } = await import("convex/react");
  const { createRoot } = await import("react-dom/client");
  const { TerminalDock } = await import("./TerminalDock");
  const client = { connectionState: () => ({ isWebSocketConnected: true }), subscribeToConnectionState: () => () => {} };
  root = createRoot(document.getElementById("root")!);
  await act(async () => {
    root.render(React.createElement(ConvexProvider, { client: client as any }, React.createElement(TerminalDock)));
  });
  await settle();
});

afterAll(() => {
  try {
    act(() => root?.unmount());
  } catch {}
  if (dom) closeDomWindow(dom);
});

describe("TerminalDock on load, dock closed, daemon reachable", () => {
  test("builds no terminal until someone opens the dock", () => {
    expect(useInboxStore.getState().workspace.dock.pane).toBeNull();
    expect(opened).toEqual([]);
  });

  test("opening the dock gives a shell", async () => {
    await act(async () => {
      useInboxStore.getState().wsShow("dock", { kind: "terminal" });
    });
    await settle();
    expect(useInboxStore.getState().workspace.dock.pane).not.toBeNull();
    expect(opened.length).toBeGreaterThan(0);
  });
});
