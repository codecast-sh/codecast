// ct-112275: a `cast send` that failed offers the person Resend when the
// transcript holds the whole message. Pressing it puts that message into the
// target session at once (an optimistic bubble there, as the composer's own
// send does) through the store's send path, and the card says it was resent.
// Run: bun test components/conversation/__tests__/failedSendResend.mount.test.tsx
import { replaceGlobals } from "../../../test-helpers/globals";
import { afterAll, expect, mock, test } from "bun:test";
import { JSDOM } from "jsdom";
import { closeDomWindow } from "../../../test-helpers/domGlobals";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "https://app.test/inbox", pretendToBeVisual: true });
const restoreGlobals = replaceGlobals({
  window: dom.window,
  document: dom.window.document,
  navigator: dom.window.navigator,
  HTMLElement: dom.window.HTMLElement,
  Element: dom.window.Element,
  Node: dom.window.Node,
  MutationObserver: dom.window.MutationObserver,
  ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
  IntersectionObserver: class { observe() {} unobserve() {} disconnect() {} },
  getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
  requestAnimationFrame: dom.window.requestAnimationFrame.bind(dom.window),
  cancelAnimationFrame: dom.window.cancelAnimationFrame.bind(dom.window),
  IS_REACT_ACT_ENVIRONMENT: true,
});
afterAll(() => {
  closeDomWindow(dom);
  restoreGlobals();
});

const convexReact = await import("convex/react");
mock.module("convex/react", () => ({
  ...convexReact,
  useQuery: () => undefined,
  useQueries: () => ({}),
  useMutation: () => async () => undefined,
  useAction: () => async () => undefined,
  useConvex: () => ({ query: async () => null, mutation: async () => null, connectionState: () => ({ isWebSocketConnected: true }), subscribeToConnectionState: () => () => {} }),
}));
mock.module("next/link", () => ({
  default: ({ href, children, ...props }: any) => <a href={href} {...props}>{children}</a>,
}));

const React = await import("react");
const { createRoot } = await import("react-dom/client");
const { MemoryRouter } = await import("react-router");
const act: <T>(cb: () => T) => T = (React as any).act;
const { useInboxStore } = await import("../../../store/inboxStore");
const { EntityFixtureContext } = await import("../../../lib/entityDisplay");
const { CastCommandBlock } = await import("../blocks/castBlocks");

const TARGET = "targetconv".padEnd(32, "0");
const BODY = "Sidebar classification audit is yours now";

test("Resend puts the failed message into the target session and the card says it was resent", () => {
  // The two store writes a send makes: the bubble in the target, then the dispatch.
  const bubbles: unknown[][] = [];
  const sent: unknown[][] = [];
  useInboxStore.setState({
    addOptimisticMessage: (...args: unknown[]) => { bubbles.push(args); return "client-1"; },
    sendMessage: (...args: unknown[]) => { sent.push(args); },
  } as any);
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  const fixtures = { jx79znx: { type: "session" as const, entity: { _id: TARGET, short_id: "jx79znx", title: "Sidebar audit" } } };
  act(() => root.render(
    <MemoryRouter>
      <EntityFixtureContext.Provider value={fixtures}>
        <CastCommandBlock
          tool={{ id: "t1", name: "Bash", input: JSON.stringify({ command: `cast send jx79znx "${BODY}"` }) }}
          result={{ tool_use_id: "t1", content: "Exit code 1\nError: session jx79znx not found", is_error: true }}
        />
      </EntityFixtureContext.Provider>
    </MemoryRouter>,
  ));
  const button = host.querySelector("[data-cc-resend]") as HTMLButtonElement;
  expect(button.textContent).toBe("Resend");
  act(() => { button.click(); });

  expect(bubbles).toEqual([[TARGET, BODY]]);
  expect(sent).toEqual([[TARGET, BODY, undefined, "client-1"]]);
  const after = host.querySelector("[data-cc-resend]") as HTMLButtonElement;
  expect(after.textContent).toBe("Resent");
  expect(after.disabled).toBe(true);
  act(() => root.unmount());
  host.remove();
});
