import type { Root } from "react-dom/client";
import { afterAll, afterEach, describe, expect, jest, mock, test } from "bun:test";

/**
 * ct-108262: a feeder must recover from a backend timeout by itself.
 *
 * When the backend stalls, Convex answers a subscription with "Function
 * execution timed out (maximum duration: 3s)". Convex treats that as terminal:
 * the result slot holds the Error until the subscription is dropped, and
 * nothing re-sends the query. useQueryNoThrow keeps the surface rendering (the
 * store paints cached rows), but unless something calls retry() the feeder
 * stays errored for the life of the window. For a query whose data rarely
 * changes (org.roles) that means stale roles until a reload.
 *
 * These tests mount the hook for real (jsdom + fake timers), faking only the
 * transport the way the Convex client behaves: a subscription's first answer
 * is the timeout, and a fresh subscription (after it was dropped) gets rows.
 */

// Other test files replace or cache this module with their own transport; see
// useQueryNoThrow.test.tsx for why both lines are needed.
mock.restore();

const { JSDOM } = await import("jsdom");
const { replaceGlobals } = await import("../../test-helpers/globals");
const { closeDomWindow } = await import("../../test-helpers/domGlobals");
const dom = new JSDOM("<!doctype html><html><body></body></html>");
const restoreGlobals = replaceGlobals({
  window: dom.window,
  document: dom.window.document,
  navigator: dom.window.navigator,
  HTMLElement: dom.window.HTMLElement,
  IS_REACT_ACT_ENVIRONMENT: true,
});

const { makeFunctionReference } = await import("convex/server");
const ROLES = makeFunctionReference<"query">("org:roles");

const timeout = new Error("[Request ID: 0f3a] Server Error\nFunction execution timed out (maximum duration: 3s)");
const missingFunction = new Error("[Request ID: e460] Server Error\nCould not find public function for 'org:roles'.");

// A Convex-like transport. Each time the query set goes from empty to holding
// the query, that is a new subscription; `answerFor(n)` says what the n-th
// subscription resolves to. Like the real client, a terminal Error sticks
// until the subscription is dropped.
let subscriptions = 0;
let wasSubscribed = false;
let answerFor: (n: number) => unknown = () => undefined;
const convexReact = await import("convex/react");
mock.module("convex/react", () => ({
  ...convexReact,
  useQueries: (queries: Record<string, unknown>) => {
    const has = Object.keys(queries).length > 0;
    if (has && !wasSubscribed) subscriptions++;
    wasSubscribed = has;
    return has ? { value: answerFor(subscriptions) } : {};
  },
}));

const { useQueryNoThrow } = await import(`${import.meta.dir}/../useQueryNoThrow.ts?timeoutRecovery`);
const { act } = await import("react");
const { createRoot } = await import("react-dom/client");

let seen: { data: unknown; error: Error | undefined } = { data: undefined, error: undefined };
function Feeder() {
  const { data, error } = useQueryNoThrow(ROLES, {} as any);
  seen = { data, error };
  return null;
}

let root: Root | null = null;
afterEach(() => {
  act(() => root?.unmount());
  root = null;
  jest.useRealTimers();
  subscriptions = 0;
  wasSubscribed = false;
});
afterAll(() => {
  closeDomWindow(dom);
  restoreGlobals();
});

function mountAndRun(totalMs: number) {
  jest.useFakeTimers();
  root = createRoot(document.createElement("div"));
  act(() => root!.render(<Feeder />));
  // Advance in steps so effects scheduled by a re-render get to run.
  for (let t = 0; t < totalMs; t += 1_000) act(() => jest.advanceTimersByTime(1_000));
}

describe("useQueryNoThrow after a backend timeout", () => {
  test("re-subscribes by itself within 30s and the next good answer arrives", () => {
    const roles = [{ _id: "role1", name: "Production shepherd" }];
    answerFor = (n) => (n === 1 ? timeout : roles);
    mountAndRun(30_000);
    expect(subscriptions).toBeGreaterThanOrEqual(2);
    expect(seen.error).toBeUndefined();
    expect(seen.data).toEqual(roles);
  });

  test("waits at least 2s before the first retry (no hot loop)", () => {
    answerFor = () => timeout;
    mountAndRun(1_000);
    expect(subscriptions).toBe(1);
  });

  test("a non-timeout terminal error is never retried automatically", () => {
    answerFor = () => missingFunction;
    mountAndRun(60_000);
    expect(subscriptions).toBe(1);
    expect(seen.error).toBe(missingFunction);
  });
});
