// ct-102769: the inbox recovery poll applies its whole-list fetch the moment
// the one-shot query answers, inside the WebSocket message that delivered it.
// That apply re-places every session and wakes every subscriber (the same
// bulk work the live feed's coalesced flush holds for a pause in typing), so
// on a busy account it blocked the page for 250-340 ms every 25-45 s, and one
// such frame landed as the person clicked into the composer (rp-28347).
//
// The contract (lib/inputQuiet.ts, the typing budget): background bulk work
// waits for a pause in typing, never longer than its cap, and loses nothing.
// The live feed keeps it (useConvexSync.typingDefer.mount.test.tsx); this
// checks the recovery poll's apply keeps it too.
//
// Run: bun test hooks/__tests__/useSyncInboxSessions.recoveryTypingDefer.mount.test.tsx
import type { Root } from "react-dom/client";
import { afterAll, expect, jest, mock, test } from "bun:test";
import { JSDOM } from "jsdom";
import { replaceGlobals } from "../../test-helpers/globals";
import { closeDomWindow } from "../../test-helpers/domGlobals";

const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { pretendToBeVisual: true, url: "http://localhost/" });
const restoreGlobals = replaceGlobals({ window: dom.window, document: dom.window.document, navigator: dom.window.navigator });
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const { getFunctionName } = await import("convex/server");
const nameOf = (ref: unknown) => { try { return getFunctionName(ref as any); } catch { return String(ref); } };

// The one-shot recovery read of the inbox list answers with one session the
// store has not seen. Every live subscription stays pending, so nothing live
// refreshes the list and the recovery poll fires once it reads as stale.
const RECOVERED_ID = "conv_recovered";
const recoveredRow = { _id: RECOVERED_ID, session_id: "s-recovered", updated_at: Date.now(), message_count: 3, agent_type: "claude_code" };
const probeReads: string[] = [];
const noop = () => {};
const client = {
  query: async () => undefined,
  mutation: async () => undefined,
  action: async () => undefined,
  watchQuery: (ref: unknown, args: any) => ({
    onUpdate: () => noop,
    localQueryResult: () => {
      const name = nameOf(ref);
      if (args && "_probe" in args) {
        probeReads.push(name);
        if (name === "conversations:listInboxSessions") return { sessions: [recoveredRow], hidden_count: 0, truncated: false };
      }
      return undefined;
    },
    journal: () => undefined,
  }),
  connectionState: () => ({ isWebSocketConnected: true, hasInflightRequests: false, hasEverConnected: true, connectionCount: 1, connectionRetries: 0, timeOfOldestInflightRequest: null, inflightMutations: 0, inflightActions: 0 }),
  subscribeToConnectionState: () => noop,
  setAuth: noop,
  clearAuth: noop,
  close: async () => {},
  url: "https://test.convex.cloud",
};

mock.restore();
const convexReact = { ...(await import("convex/react")) };
const mutation = () => Object.assign(async () => undefined, { withOptimisticUpdate: () => mutation() });
mock.module("convex/react", () => ({
  ...convexReact,
  useConvex: () => client,
  useConvexAuth: () => ({ isAuthenticated: true, isLoading: false }),
  useConvexConnectionState: () => client.connectionState(),
  useQuery: () => undefined,
  useQueries: (queries: Record<string, unknown>) => Object.fromEntries(Object.keys(queries).map((k) => [k, undefined])),
  usePaginatedQuery: () => ({ results: [], status: "LoadingFirstPage", isLoading: true, loadMore: noop }),
  useMutation: mutation,
  useAction: () => async () => undefined,
}));

jest.useFakeTimers();

const React = await import("react");
const { act } = React;
const { createRoot } = await import("react-dom/client");
const { useSyncInboxSessions } = await import("../useSyncInboxSessions");
const { useInboxStore } = await import("../../store/inboxStore");
const { noteInputForTests, TYPING_QUIET_MS } = await import("../../lib/inputQuiet");

afterAll(() => {
  jest.useRealTimers();
  mock.module("convex/react", () => convexReact);
  closeDomWindow(dom);
  restoreGlobals();
});

function Feeders() {
  useSyncInboxSessions();
  return null;
}

// Promise work (the recovery fetch and whatever it chains) runs on microtasks,
// which fake timers leave alone. Drain them without setImmediate.
const drain = async () => { for (let i = 0; i < 200; i++) await Promise.resolve(); };
// Advance the clock in steps, with a key pressed every 60 ms while `typing`.
async function advance(ms: number, typing: boolean) {
  const step = 60;
  for (let t = 0; t < ms; t += step) {
    if (typing) noteInputForTests();
    act(() => { jest.advanceTimersByTime(step); });
    await drain();
  }
}
const applied = () => Boolean(useInboxStore.getState().sessions[RECOVERED_ID]);

test("the inbox recovery poll's apply waits for a pause in typing, then lands", async () => {
  expect(applied()).toBe(false);
  let root!: Root;
  act(() => {
    root = createRoot(dom.window.document.getElementById("root")!);
    root.render(<Feeders />);
  });
  await drain();

  // Quiet until just before the poll can fire (stale after 15 s, polled every
  // 10 s, so the first recovery read goes out at 20 s).
  await advance(19_000, false);
  expect(probeReads).not.toContain("conversations:listInboxSessions");

  // The person is typing when the poll fires and its answer arrives.
  await advance(1_200, true);
  expect(probeReads).toContain("conversations:listInboxSessions");
  // Keys are still coming: the bulk apply must not land between them.
  expect(applied()).toBe(false);

  // They pause: the recovered row lands, nothing lost (at most the 1.5 s cap
  // the live feed uses, plus the quiet window).
  await advance(TYPING_QUIET_MS + 1_600, false);
  expect(applied()).toBe(true);

  act(() => { root.unmount(); });
});
