// ct-106468: the inbox froze for ~400 ms inside `#document.onpointermove`
// (rp-36143 at 8:09:43, a 396 ms script frame) while the person only moved
// the mouse. The page recorder is set the way production sets it
// (codecast.json `replay.dom: "onError"`), and the recording was kept by a
// freeze. Its DOM capture sleeps after DOM_IDLE_MS without input, and the next
// pointer move wakes it from inside that pointer handler, which makes rrweb
// take a full snapshot of the whole page right there, on the input path.
//
// The stand-in for rrweb below costs what a snapshot costs (150 ms, less than
// the ~400 ms the inbox paid). The pointer handler must stay cheap: whatever
// a wake does, it does not run a snapshot inside the person's input.
//
// Run: cd packages/web && bun test lib/__tests__/replayPointerMoveCost.test.ts
import { afterEach, beforeEach, expect, test } from "bun:test";
import type { JSDOM } from "jsdom";
import { closeDomWindow } from "../../test-helpers/domGlobals";
import type { DomEvent, ReplayRecorder, StartDomRecording } from "@platform/analytics/replay";

const SNAPSHOT_MS = 150;
const HANDLER_BUDGET_MS = 50;

let dom: JSDOM;
let recorder: ReplayRecorder | null = null;
const GLOBALS = ["window", "document", "history", "location", "Event"] as const;
const saved: Record<string, unknown> = {};
let clock = 1_000;
const timers: Array<{ fn: () => void; ms: number }> = [];
const idle: Array<() => void> = [];

function busy(ms: number) {
  const end = performance.now() + ms;
  while (performance.now() < end) {
    // the page walk rrweb's full snapshot does
  }
}

// rrweb's record(): starting it takes a full snapshot, synchronously.
function slowDom() {
  const state = { starts: 0 };
  const load = async (): Promise<StartDomRecording> => (emit: (e: DomEvent, isCheckout: boolean) => void) => {
    state.starts++;
    busy(SNAPSHOT_MS);
    emit({ type: 4, timestamp: clock, data: { href: "https://local.codecast.sh/inbox", width: 1400, height: 900 } }, false);
    emit({ type: 2, timestamp: clock, data: { node: {} } }, false);
    return {
      checkout: () => busy(SNAPSHOT_MS),
      stop: () => {},
    };
  };
  return { load, state };
}

const sink = {
  endpoint: "https://ingest.test/cli/ingest",
  ingestKey: "cc_ing_x",
  stopped: false,
  pending: 0,
  onError: () => () => {},
  setReplayId: () => {},
  scrubUrl: (text: string) => text,
  replay: () => {},
  // Uploads are not what this measures: every sign request fails.
  signReplayChunk: async () => null,
} as never;

beforeEach(async () => {
  const { JSDOM } = await import("jsdom");
  dom = new JSDOM("<!doctype html><html><body><main>inbox</main></body></html>", { url: "https://local.codecast.sh/inbox" });
  for (const k of GLOBALS) {
    saved[k] = (globalThis as any)[k];
    (globalThis as any)[k] = k === "window" ? dom.window : (dom.window as any)[k];
  }
  // A browser has requestIdleCallback and jsdom does not; the recorder runs
  // idle work at once without it. Idle callbacks queue here and never run:
  // in a browser they land in a later task, not inside the input.
  saved.requestIdleCallback = (globalThis as any).requestIdleCallback;
  (globalThis as any).requestIdleCallback = (fn: () => void) => (idle.push(fn), idle.length);
  idle.length = 0;
  clock = 1_000;
  timers.length = 0;
});

afterEach(() => {
  recorder?.stop();
  recorder = null;
  for (const k of GLOBALS) (globalThis as any)[k] = saved[k];
  (globalThis as any).requestIdleCallback = saved.requestIdleCallback;
  closeDomWindow(dom);
});

const until = async (cond: () => boolean, ms = 3000) => {
  const end = Date.now() + ms;
  while (!cond() && Date.now() < end) await new Promise((r) => setTimeout(r, 10));
};

test("the first pointer move after an idle stretch runs no page snapshot inside the pointer handler", async () => {
  const { startReplay, DOM_IDLE_MS } = await import("@platform/analytics/replay");
  const domRec = slowDom();
  recorder = startReplay({
    sink,
    replayDom: "onError", // packages/web/codecast.json
    now: () => clock,
    random: () => 0.5,
    fetch: (async () => new Response(null, { status: 200 })) as unknown as typeof fetch,
    setTimeout: (fn, ms) => (timers.push({ fn, ms }), timers.length),
    clearTimeout: () => {},
    loadDomRecorder: domRec.load,
  });
  await until(() => domRec.state.starts > 0);
  expect(domRec.state.starts).toBe(1);

  // A freeze kept the recording, as at the start of rp-36143.
  recorder.keep("freeze");
  expect(recorder.keptFor).toContain("freeze");

  // Nobody touches the page for DOM_IDLE_MS: the capture goes to sleep.
  clock += DOM_IDLE_MS;
  for (const t of timers.splice(0).filter((t) => t.ms >= 1_000 && t.ms <= DOM_IDLE_MS)) t.fn();

  // The person moves the mouse over the inbox.
  const began = performance.now();
  dom.window.document.dispatchEvent(new dom.window.Event("pointermove"));
  const handlerMs = performance.now() - began;
  // Microtasks queued by the handler still run inside the same input task.
  for (let i = 0; i < 5; i++) await Promise.resolve();

  // Both together, so a failure names the snapshot and what it cost the handler.
  expect({ snapshotsInsideHandler: domRec.state.starts - 1, handlerOverBudget: handlerMs >= HANDLER_BUDGET_MS, handlerMs: Math.round(handlerMs) }).toMatchObject({
    snapshotsInsideHandler: 0,
    handlerOverBudget: false,
  });
});
