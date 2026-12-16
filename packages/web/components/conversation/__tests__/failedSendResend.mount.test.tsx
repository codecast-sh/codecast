// ct-112275: a `cast send` that failed offers the person Resend when the
// transcript holds the whole message. Pressing it puts that message, headed by
// the session that wrote it, into the target session at once (an optimistic
// bubble there, as the composer's own send does) through the store's send
// path, and the card says it was resent. A send the server held on purpose
// (the target was killed) and a target that is killed now offer no Resend:
// a person's message would restart it in one bare click.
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

const SOURCE = "jx75tq0".padEnd(32, "0");
const RESENT = `Resending a message from jx75tq0 that did not go through:\n\n${BODY}`;
const FIXTURES = {
  jx79znx: { type: "session" as const, entity: { _id: TARGET, short_id: "jx79znx", title: "Sidebar audit", status: "active", inbox_killed_at: null } },
  jx7dead: { type: "session" as const, entity: { _id: "deadconv".padEnd(32, "0"), short_id: "jx7dead", title: "Stopped", status: "active", inbox_killed_at: 1 } },
};
// The real case: the server held the send because its target was killed.
const HELD = "Exit code 1\nNot sent. jx79znx was killed. Sending would restart it and load its whole context (about 204k tokens, 20% of its context window) before it reads your message. If it owns work this message changes, send again with --wake.\nYour message is kept. To send it after all: cast send --wake jx79znx - < /x/held-sends/jx79znx-1.txt";

function FailedSend({ target = "jx79znx", output = "Exit code 1\nError: daemon did not answer" }: { target?: string; output?: string }) {
  return (
    <CastCommandBlock
      tool={{ id: `t-${target}-${output.length}`, name: "Bash", input: JSON.stringify({ command: `cast send ${target} "${BODY}"` }) }}
      result={{ tool_use_id: "t1", content: output, is_error: true }}
      conversationId={SOURCE as any}
    />
  );
}

function mount(copies: number, card: React.ReactElement = <FailedSend />) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  act(() => root.render(
    <MemoryRouter>
      <EntityFixtureContext.Provider value={FIXTURES}>
        {Array.from({ length: copies }, (_, i) => <React.Fragment key={i}>{card}</React.Fragment>)}
      </EntityFixtureContext.Provider>
    </MemoryRouter>,
  ));
  const buttons = () => Array.from(host.querySelectorAll("[data-cc-resend]")) as HTMLButtonElement[];
  return { host, buttons, done: () => { act(() => root.unmount()); host.remove(); } };
}

test("Resend puts the failed message, naming the session that wrote it, into the target session once, and every copy of the card says it was resent", () => {
  // The two store writes a send makes: the bubble in the target, then the dispatch.
  const bubbles: unknown[][] = [];
  const sent: unknown[][] = [];
  useInboxStore.setState({
    addOptimisticMessage: (...args: unknown[]) => { bubbles.push(args); return "client-1"; },
    sendMessage: (...args: unknown[]) => { sent.push(args); },
  } as any);

  // The card beside the closed receipt and the one inside the opened receipt
  // are two instances of the same failed call.
  const both = mount(2);
  expect(both.buttons().map((b) => b.textContent)).toEqual(["Resend", "Resend"]);
  act(() => { both.buttons()[0].click(); });

  expect(bubbles).toEqual([[TARGET, RESENT]]);
  expect(sent).toEqual([[TARGET, RESENT, undefined, "client-1"]]);
  expect(both.buttons().map((b) => [b.textContent, b.disabled])).toEqual([["Resent", true], ["Resent", true]]);

  // A press on the other copy, however it arrives, sends nothing more.
  act(() => { both.buttons()[1].click(); });
  expect(sent.length).toBe(1);
  both.done();

  // A copy drawn later (scrolled back into view, the receipt reopened, a reload
  // from the persisted client state) still reads Resent.
  const later = mount(1);
  expect(later.buttons().map((b) => [b.textContent, b.disabled])).toEqual([["Resent", true]]);
  later.done();
  expect(sent.length).toBe(1);
});

test("a send held because its target was killed says why and offers no Resend", () => {
  const held = mount(1, <FailedSend output={HELD} />);
  expect(held.host.querySelector("[data-cc-failed-send-reason]")?.textContent).toStartWith("Not sent. jx79znx was killed.");
  expect(held.buttons()).toEqual([]);
  held.done();
});

test("a failed send to a session that is killed now offers no Resend", () => {
  const killed = mount(1, <FailedSend target="jx7dead" />);
  expect(killed.host.querySelector("[data-cc-failed-send-reason]")?.textContent).toBe("Error: daemon did not answer");
  expect(killed.buttons()).toEqual([]);
  killed.done();
});
