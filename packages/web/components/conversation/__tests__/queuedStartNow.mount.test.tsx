// ct-106891: a session waiting in the work queue gives its conversation a way
// to start it. The line under the queued message ("Waiting to start ·
// Queued · 1st") carries a Start now button that is visible without hovering
// (desktop and touch alike), and pressing it calls the work queue's existing
// startNow mutation for this conversation, through the same store action
// /resources uses (startQueuedNow) or the mutation itself. Start now on /resources is visible
// without hovering its row too.
// Run: bun test components/conversation/__tests__/queuedStartNow.mount.test.tsx
import { replaceGlobals } from "../../../test-helpers/globals";
import { afterAll, expect, mock, test } from "bun:test";
import { JSDOM } from "jsdom";
import { readFileSync } from "node:fs";
import { join } from "node:path";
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

// Every mutation call the component makes, by function name, whichever path it takes.
const calls: Array<{ name: string; args: any }> = [];
const fnName = (ref: any): string => {
  try { return String((ref && (ref._name ?? ref[Symbol.for("functionName")])) ?? require("convex/server").getFunctionName(ref)); } catch { return String(ref); }
};
const convexReact = await import("convex/react");
mock.module("convex/react", () => ({
  ...convexReact,
  useQuery: () => undefined,
  useQueries: () => ({}),
  useMutation: (ref: any) => async (args: any) => { calls.push({ name: fnName(ref), args }); return { device: null }; },
  useAction: () => async () => undefined,
  useConvex: () => ({
    query: async () => null,
    mutation: async (ref: any, args: any) => { calls.push({ name: fnName(ref), args }); return { device: null }; },
    connectionState: () => ({ isWebSocketConnected: true }),
    subscribeToConnectionState: () => () => {},
  }),
}));
mock.module("next/link", () => ({
  default: ({ href, children, ...props }: any) => <a href={href} {...props}>{children}</a>,
}));

const React = await import("react");
const { createRoot } = await import("react-dom/client");
const { MemoryRouter } = await import("react-router");
const act: <T>(cb: () => T) => T = (React as any).act;
const { useInboxStore } = await import("../../../store/inboxStore");
const { UserPrompt } = await import("../blocks/turnBlocks");

const CONV = "queuedconv".padEnd(32, "0");

test("the waiting line under a queued message offers a visible Start now that calls workQueue.startNow", async () => {
  useInboxStore.setState({
    sessions: { [CONV]: { _id: CONV, session_id: "s-q", agent_type: "claude_code", title: "Queued", message_count: 0, updated_at: Date.now(), start_queue_key: 7 } },
    conversations: {},
    pending: {},
    pendingMessages: {},
    workQueuePlaces: { [CONV]: 1 },
    // The store action /resources presses (hooks/useWorkQueue.ts), which rides workQueue.startNow.
    startQueuedNow: async (id: string) => { calls.push({ name: "workQueue:startNow", args: { id } }); return { device: null }; },
  } as any);
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  act(() => root.render(
    <MemoryRouter><UserPrompt content="please review" timestamp={Date.now()} messageId="pm-1" conversationId={CONV as any} isPending /></MemoryRouter>,
  ));
  const line = host.querySelector("[data-testid=pending-message-waiting-to-start]");
  expect(line?.textContent).toContain("Queued · 1st");
  const startNow = [...line!.querySelectorAll("button")].find((b) => /start now/i.test(b.textContent ?? ""));
  expect(startNow, "the waiting line has no Start now button").toBeDefined();
  const cls = startNow!.className;
  expect(cls).not.toMatch(/(^|\s)opacity-0(\s|$)/);
  expect(cls).not.toContain("group-hover:opacity");
  await act(async () => { startNow!.click(); });
  expect(calls.some((c) => /workQueue[:.]startNow/.test(c.name) && c.args?.id === CONV), `calls: ${JSON.stringify(calls)}`).toBe(true);
  act(() => root.unmount());
  host.remove();
});

test("Start now on /resources is visible without hovering its row", () => {
  const src = readFileSync(join(import.meta.dir, "../../resources/WorkQueue.tsx"), "utf8");
  const at = src.search(/>\s*Start now\s*</);
  expect(at).toBeGreaterThan(-1);
  const open = src.lastIndexOf("<button", at);
  const button = src.slice(open, at);
  expect(button).not.toMatch(/\sopacity-0[\s"]/);
  expect(button).not.toContain("group-hover:opacity-100");
});

test("the waiting line says which machine it waits on and why, for each condition", () => {
  const GB = 1024 ** 3;
  const cases: Array<[any, string]> = [
    [{ device_id: "d1", name: "jb-m5-max", why: "memory", free: 9 * GB }, "jb-m5-max has 9 GB free, needs 16 GB"],
    [{ device_id: "d1", name: "jb-m5-max", why: "pressure", free: 30 * GB }, "jb-m5-max is under memory pressure"],
    [{ device_id: "d1", name: "jb-m5-max", why: "spacing", free: 30 * GB }, "another session just started on jb-m5-max"],
  ];
  for (const [waiting, words] of cases) {
    useInboxStore.setState({
      sessions: { [CONV]: { _id: CONV, session_id: "s-q", agent_type: "claude_code", title: "Queued", message_count: 0, updated_at: Date.now(), start_queue_key: 7 } },
      workQueuePlaces: { [CONV]: 2 },
      workQueue: { rows: [{ id: CONV, place: 2, waiting }], machines: [{ device_id: "d1", name: "jb-m5-max" }] },
    } as any);
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    act(() => root.render(
      <MemoryRouter><UserPrompt content="please review" timestamp={Date.now()} messageId="pm-1" conversationId={CONV as any} isPending /></MemoryRouter>,
    ));
    const line = host.querySelector("[data-testid=pending-message-waiting-to-start]");
    expect(line?.textContent).toContain("Queued · 2nd");
    expect(host.querySelector("[data-testid=pending-message-wait-reason]")?.textContent).toBe(` · ${words}`);
    act(() => root.unmount());
    host.remove();
  }
});
