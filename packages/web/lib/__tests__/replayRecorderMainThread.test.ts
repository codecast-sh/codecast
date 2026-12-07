// The error replay recorder (@platform/analytics/replay, started by
// lib/analytics.ts) must never hold the page's main thread for long. Replay
// rp-36143 (ct-106602) showed /inbox stalled for two and a half minutes:
// a 396 ms `#document.onpointermove` frame, which is the recorder's own
// listener waking rrweb, whose full page snapshot runs inside that handler,
// and 0.4-1.8 s timer frames, which match uploadDom serializing one
// multi-megabyte snapshot in a single task (it yields only between events).
//
// Both tests drive the real recorder with a stand-in for rrweb, so they test
// the recorder's scheduling, not rrweb itself. The fix belongs in the
// canonical @platform/analytics package; platform/packages is its mirror.
//
// Run: cd packages/web && bun test lib/__tests__/replayRecorderMainThread.test.ts
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { CodecastErrorItem, CodecastSink } from "@platform/analytics/codecast";
import { DOM_IDLE_MS, startReplay, type DomEvent, type ReplayRecorder, type StartDomRecording } from "@platform/analytics/replay";
import { closeDomWindow } from "../../test-helpers/domGlobals";

let dom: import("jsdom").JSDOM;
let recorder: ReplayRecorder | null = null;
const GLOBALS = ["window", "document", "history", "location", "XMLHttpRequest"] as const;
const saved: Record<string, unknown> = {};
let clock = 0;
const timers: Array<{ fn: () => void; ms: number; done?: boolean }> = [];

const until = async (cond: () => boolean, ms = 5000) => {
  const end = Date.now() + ms;
  while (!cond() && Date.now() < end) await new Promise((r) => setTimeout(r, 5));
};

function fakeSink(scrubUrl: (s: string) => string) {
  const listeners = new Set<(item: CodecastErrorItem) => void>();
  const sink = {
    endpoint: "https://ingest.test/cli/ingest",
    ingestKey: "cc_ing_x",
    stopped: false,
    pending: 0,
    onError: (fn: (item: CodecastErrorItem) => void) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    setReplayId: () => {},
    scrubUrl,
    replay: () => {},
    signReplayChunk: async () => ({ upload_url: "https://r2.test/chunk" }),
    captureError: (error: unknown) => {
      const item: CodecastErrorItem = { type: "error", message: (error as Error).message, at: clock };
      for (const l of listeners) l(item);
    },
  } as unknown as CodecastSink;
  return sink;
}

const puts: Array<{ kind: string }> = [];
const uploadFetch = (async (_url: string, _init: RequestInit = {}) => {
  puts.push({ kind: "put" });
  return new Response(null, { status: 200 });
}) as unknown as typeof fetch;

function start(loadDomRecorder: () => Promise<StartDomRecording>, sink: CodecastSink) {
  recorder = startReplay({
    sink,
    replayDom: "onError",
    loadDomRecorder,
    now: () => clock,
    random: () => 0.5,
    fetch: uploadFetch,
    setTimeout: (fn, ms) => (timers.push({ fn, ms }), timers.length),
    clearTimeout: (h) => {
      const t = timers[(h as number) - 1];
      if (t) t.done = true;
    },
  });
  return recorder;
}

beforeEach(async () => {
  const { JSDOM } = await import("jsdom");
  dom = new JSDOM("<!doctype html><html><body><main>inbox</main></body></html>", { url: "https://local.codecast.sh/inbox" });
  for (const k of GLOBALS) {
    saved[k] = (globalThis as any)[k];
    Object.defineProperty(globalThis, k, { value: k === "window" ? dom.window : (dom.window as any)[k], configurable: true, writable: true });
  }
  clock = 1_000;
  timers.length = 0;
  puts.length = 0;
});

afterEach(() => {
  recorder?.stop();
  recorder = null;
  closeDomWindow(dom);
  for (const k of GLOBALS) Object.defineProperty(globalThis, k, { value: saved[k], configurable: true, writable: true });
});

describe("the replay recorder never holds the main thread for long (ct-106602)", () => {
  it("a pointer move that wakes the recorder does not take the page snapshot inside the handler", async () => {
    // rrweb's record() takes its full snapshot synchronously when it starts:
    // starting it is the expensive part, so "started inside the handler" is the miss.
    let inPointerHandler = false;
    const starts: Array<{ insideHandler: boolean }> = [];
    const load = async (): Promise<StartDomRecording> => (emit) => {
      starts.push({ insideHandler: inPointerHandler });
      emit({ type: 4, timestamp: clock, data: { href: "https://local.codecast.sh/inbox", width: 800, height: 600 } } as DomEvent, false);
      emit({ type: 2, timestamp: clock, data: { node: { type: 0, childNodes: [] } } } as DomEvent, false);
      return { checkout: () => {}, stop: () => {} };
    };
    start(load, fakeSink((s) => s));
    await until(() => starts.length === 1);
    expect(starts.length).toBe(1);

    // Nobody touches the page for DOM_IDLE_MS: the recorder puts rrweb to sleep.
    clock += DOM_IDLE_MS;
    const idle = timers.filter((t) => !t.done && t.ms >= 1_000 && t.ms <= DOM_IDLE_MS).at(-1);
    expect(idle).toBeDefined();
    idle!.done = true;
    idle!.fn();

    // The person moves the pointer.
    inPointerHandler = true;
    dom.window.document.dispatchEvent(new dom.window.Event("pointermove"));
    inPointerHandler = false;

    // It must still wake (soon after, off the handler), so the replay keeps recording.
    const end = Date.now() + 3_000;
    while (starts.length < 2 && Date.now() < end) {
      for (const t of timers) if (!t.done && t.ms < 1_000) (t.done = true), t.fn();
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(starts.length).toBe(2);
    expect(starts[1].insideHandler).toBe(false);
  });

  it("shipping a kept recording whose page snapshot is 5 MB never runs 50 ms without yielding", async () => {
    // A heavy page's full snapshot as rrweb serializes it: one event, many
    // nodes, most strings holding a "/" so the app's URL scrub runs on each.
    const node = (i: number) => ({
      type: 2,
      id: i,
      tagName: "a",
      attributes: { class: `row row-${i} flex items-center gap-2`, href: `/inbox/session/jx${i.toString(36)}abcdef/message/${i}` },
      childNodes: [{ type: 3, id: i + 1_000_000, textContent: `Session ${i}: fix /api/sync/${i} before the deploy` }],
    });
    const children: unknown[] = [];
    for (let i = 0; i < 26_000; i++) children.push(node(i));
    const snapshot = { type: 2, timestamp: 2, data: { node: { type: 0, id: 0, childNodes: [{ type: 2, id: -1, tagName: "body", attributes: {}, childNodes: children }] }, initialOffset: { top: 0, left: 0 } } };
    const snapshotBytes = JSON.stringify(snapshot).length;
    expect(snapshotBytes).toBeGreaterThan(5 * 1024 * 1024);

    const load = async (): Promise<StartDomRecording> => (emit) => {
      emit({ type: 4, timestamp: 1, data: { href: "https://local.codecast.sh/inbox", width: 800, height: 600 } } as DomEvent, false);
      emit(snapshot as unknown as DomEvent, false);
      return { checkout: () => {}, stop: () => {} };
    };

    // Each call of the URL scrub is serialization work; a page task (a
    // setTimeout(0) ticker) running between two calls is a yield. The longest
    // stretch of scrub calls with no page task between them is the longest
    // the page waited on the recorder's serialization.
    let lastTick = 0;
    let stretchStart = -1;
    let lastWork = -1;
    let longest = 0;
    let callsInStretch = 0;
    let mostCalls = 0;
    let totalCalls = 0;
    let ticking = true;
    const endStretch = () => {
      if (stretchStart >= 0) longest = Math.max(longest, lastWork - stretchStart);
      mostCalls = Math.max(mostCalls, callsInStretch);
      stretchStart = -1;
      callsInStretch = 0;
    };
    const tick = () => {
      endStretch();
      lastTick = performance.now();
      if (ticking) setTimeout(tick, 0);
    };
    const scrubUrl = (s: string) => {
      const t = performance.now();
      if (stretchStart < 0) stretchStart = t;
      lastWork = t;
      callsInStretch++;
      totalCalls++;
      return s.replace(/\/meet\/[^/?#]+/g, "/meet/:token");
    };
    const sink = fakeSink(scrubUrl);
    start(load, sink);
    await until(() => (recorder?.domEvents ?? 0) >= 2);
    expect(recorder!.domEvents).toBe(2);

    setTimeout(tick, 0);
    // An error keeps the recording, which ships the held page capture.
    sink.captureError(new Error("boom"));
    await until(() => puts.length >= 2 && (recorder?.domEvents ?? 1) === 0, 20_000);
    ticking = false;
    await new Promise((r) => setTimeout(r, 5));
    endStretch();
    void lastTick;

    expect(totalCalls).toBeGreaterThan(50_000);
    // Machine-independent: the page gets a turn inside the snapshot's own
    // serialization. Today one event is one task, so a single stretch covers
    // every scrub call (on the person's machine that task ran 0.4-1.8 s).
    expect(mostCalls).toBeLessThan(totalCalls / 2);
    // And in time: no stretch of that work runs past a long task's 50 ms.
    expect(Math.round(longest)).toBeLessThanOrEqual(50);
  }, 30_000);
});
