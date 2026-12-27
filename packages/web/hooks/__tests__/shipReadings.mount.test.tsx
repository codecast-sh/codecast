// The Deploys page's polled readings (useShipPulse, useMergeQueues): kept in the store, so a revisit draws the last one
// before anything is answered; a first read is "asking" until it comes, and only a refused one is "failed".
import { afterAll, beforeEach, expect, mock, test } from "bun:test";
import { act } from "react";
import { JSDOM } from "jsdom";
import { replaceGlobals } from "../../test-helpers/globals";
import { closeDomWindow } from "../../test-helpers/domGlobals";

const dom = new JSDOM("<!doctype html><html><body></body></html>");
const restoreGlobals = replaceGlobals({ window: dom.window, document: dom.window.document, navigator: dom.window.navigator, HTMLElement: dom.window.HTMLElement, Element: dom.window.Element, Node: dom.window.Node, Event: dom.window.Event, IS_REACT_ACT_ENVIRONMENT: true });

let answer: () => Promise<unknown>;
const client = { query: () => answer(), action: () => answer() };
const convexReact = await import("convex/react");
mock.module("convex/react", () => ({ ...convexReact, useConvex: () => client, useConvexAuth: () => ({ isLoading: false, isAuthenticated: true }) }));

const { createRoot } = await import("react-dom/client");
const { useInboxStore } = await import("../../store/inboxStore");
const { useShipPulse } = await import("../useShipPulse");
const { useMergeQueues } = await import("../useMergeQueues");

afterAll(() => { restoreGlobals(); closeDomWindow(dom); });
beforeEach(() => useInboxStore.setState({ shipReadings: {} } as any));

/** Mounts a hook, and gives every value it rendered. */
async function draw<T>(use: () => T) {
  const seen: T[] = [];
  const Probe = () => { seen.push(use()); return null; };
  const root = createRoot(document.createElement("div"));
  await act(async () => root.render(<Probe />));
  return { seen, last: () => seen[seen.length - 1]!, unmount: () => act(() => root.unmount()) };
}
const never = () => new Promise(() => {});

test("signs of life: asking, then read, and there at once on the next visit", async () => {
  answer = async () => ({ at: 5, runs: [{ run_id: "r" }] });
  const first = await draw(() => useShipPulse("team:t1" as any));
  expect(first.seen[0]).toEqual({ pulse: null, asking: true, failed: false });
  expect(first.last()).toMatchObject({ pulse: { runs: [{ run_id: "r" }] }, asking: false, failed: false });
  first.unmount();
  answer = never;
  const again = await draw(() => useShipPulse("team:t1" as any));
  expect(again.seen[0]!.pulse!.runs).toHaveLength(1);
  again.unmount();
  const other = await draw(() => useShipPulse("team:t2" as any));
  expect(other.last()).toEqual({ pulse: null, asking: true, failed: false });
  other.unmount();
});

test("each new answer replaces the one before it, for both readings", async () => {
  for (const n of [1, 2, 3]) {
    answer = async () => ({ at: 5, runs: [{ run_id: `r${n}` }] });
    const life = await draw(() => useShipPulse("team:t1" as any));
    expect(life.last().pulse!.runs.map((r) => r.run_id)).toEqual([`r${n}`]);
    life.unmount();
  }
  for (const r of [{ state: "unread", at: 5, why: "GitHub answered 500" }, { state: "none", at: 5 }, { state: "read", queue: { at: 5, entries: [], landed: [], of: 0, worked_until: null } }, { state: "read", queue: { at: 5, entries: [], landed: [], of: 3, worked_until: null } }]) {
    answer = async () => r;
    const line = await draw(() => useMergeQueues(["acme/app"]));
    const got = line.last().queues.get("acme/app") as any;
    expect([got.state, got.queue?.of]).toEqual([r.state, (r as any).queue?.of]);
    line.unmount();
  }
});

test("a refused ask is failed, no longer asking, and keeps the last reading", async () => {
  answer = async () => ({ at: 5, runs: [] });
  (await draw(() => useShipPulse("team:t1" as any))).unmount();
  answer = async () => { throw new Error("no such function"); };
  const lost = await draw(() => useShipPulse("team:t1" as any));
  expect(lost.last()).toMatchObject({ pulse: { runs: [] }, asking: false, failed: true });
  lost.unmount();
});

test("merge queues: absent while first asked for, unread once refused, and there at once on the next visit", async () => {
  answer = never;
  const waiting = await draw(() => useMergeQueues(["Acme/App"]));
  expect([waiting.last().asking, waiting.last().queues.size]).toEqual([true, 0]);
  waiting.unmount();
  answer = async () => { throw new Error("down"); };
  const lost = await draw(() => useMergeQueues(["Acme/App"]));
  const first = lost.last().queues.get("acme/app") as any;
  expect(first).toMatchObject({ state: "unread", why: "Codecast could not be asked" });
  lost.unmount();
  // A queue nobody has read is as old as the last refusal, never the first.
  await Bun.sleep(5);
  const still = await draw(() => useMergeQueues(["Acme/App"]));
  expect((still.last().queues.get("acme/app") as any).at).toBeGreaterThan(first.at);
  still.unmount();
  answer = async () => ({ state: "none", at: 5 });
  (await draw(() => useMergeQueues(["Acme/App"]))).unmount();
  answer = never;
  const again = await draw(() => useMergeQueues(["acme/app"]));
  expect(again.seen[0]!.queues.get("acme/app")).toMatchObject({ state: "none" });
  again.unmount();
});
