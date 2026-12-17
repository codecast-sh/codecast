// After a sync-host takeover (ct-112518) every host feeder answers at once.
// Their applies must not land in one synchronous piece: each takes its own
// macrotask, waits for a pause in typing (never past its cap), and the
// newest answer of a feed is the one applied. A window that is not taking
// over (cold start, solo) applies synchronously as before.

import type { Root } from "react-dom/client";
import { afterAll, afterEach, beforeEach, expect, mock, test } from "bun:test";
import { act } from "react";
import { JSDOM } from "jsdom";
import { replaceGlobals } from "../../test-helpers/globals";
import { closeDomWindow } from "../../test-helpers/domGlobals";

mock.restore();
const convexReact = await import("convex/react");
mock.module("convex/react", () => ({ ...convexReact, useConvexAuth: () => ({ isAuthenticated: true, isLoading: false }) }));

const dom = new JSDOM("<!doctype html><html><body></body></html>", { pretendToBeVisual: true, url: "http://localhost/" });
const restoreGlobals = replaceGlobals({ window: dom.window, document: dom.window.document, navigator: dom.window.navigator });
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const { createRoot } = await import("react-dom/client");
const { useConvexSync } = await import(`${import.meta.dir}/../useConvexSync.ts?fresh-takeover`);
const { noteInputForTests } = await import("../../lib/inputQuiet");
const { beginTakeoverPacing, resetTakeoverPacingForTests, TAKEOVER_MAX_DEFER_MS } = await import("../../lib/takeoverPacing");

afterAll(() => {
  mock.module("convex/react", () => convexReact);
  closeDomWindow(dom);
  restoreGlobals();
});

const FEEDS = 30;
const applied: Array<{ feed: number; value: number }> = [];
// Applies that ran in the same task as the one before them: no microtask
// checkpoint (so no task boundary, so no input) came between the two.
let sameTask = 0;
let taskOpen = false;
function Feed({ feed, value }: { feed: number; value: number }) {
  useConvexSync(value, (v: number) => {
    if (taskOpen) sameTask++;
    taskOpen = true;
    queueMicrotask(() => { taskOpen = false; });
    applied.push({ feed, value: v });
  });
  return null;
}
function Feeders({ value }: { value: number }) {
  return <>{Array.from({ length: FEEDS }, (_, i) => <Feed key={i} feed={i} value={value} />)}</>;
}

let root: Root;
beforeEach(() => {
  resetTakeoverPacingForTests();
  applied.length = 0;
  sameTask = 0;
  taskOpen = false;
  const host = dom.window.document.createElement("div");
  dom.window.document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => { root.unmount(); });
  resetTakeoverPacingForTests();
});

const turn = () => new Promise((r) => setTimeout(r, 0));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

test("without a takeover every feed applies in the commit that mounts it", async () => {
  await act(async () => { root.render(<Feeders value={1} />); });
  expect(applied).toHaveLength(FEEDS);
});

test("after a takeover the feeds' first answers land one per macrotask", async () => {
  beginTakeoverPacing();
  await act(async () => { root.render(<Feeders value={1} />); });
  expect(applied).toHaveLength(0);
  const deadline = Date.now() + 5_000;
  while (applied.length < FEEDS && Date.now() < deadline) await act(async () => { await turn(); });
  expect(applied).toHaveLength(FEEDS);
  expect(sameTask).toBe(0);
});

test("a feed that answers again while queued applies only its newest answer", async () => {
  beginTakeoverPacing();
  await act(async () => { root.render(<Feed feed={0} value={1} />); });
  await act(async () => { root.render(<Feed feed={0} value={2} />); });
  await act(async () => { await sleep(20); });
  expect(applied).toEqual([{ feed: 0, value: 2 }]);
});

test("while the person types the queue waits for a pause, never past its cap", async () => {
  beginTakeoverPacing();
  noteInputForTests();
  const typing = setInterval(noteInputForTests, 50);
  const start = Date.now();
  await act(async () => { root.render(<Feeders value={1} />); });
  await act(async () => { await sleep(300); });
  expect(applied).toHaveLength(0);
  await act(async () => { await sleep(TAKEOVER_MAX_DEFER_MS + 300); });
  clearInterval(typing);
  // Leave the keys quiet for whatever file runs next in this process.
  await sleep(450);
  // Past the cap the queue drains even through typing, still one per turn.
  expect(applied).toHaveLength(FEEDS);
  expect(Date.now() - start).toBeGreaterThanOrEqual(TAKEOVER_MAX_DEFER_MS);
});
