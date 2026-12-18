import { expect, test } from "bun:test";
import { VIEW_HEARTBEAT_MS, createReportTracker, createSessionViewReporter, type SessionViewReport } from "./sessionViewReporter";

function harness() {
  const sent: Array<string | null> = [];
  const hiddenFlags: boolean[] = [];
  const reports: SessionViewReport[] = [];
  const clock = { now: 1_000_000, idle: 0 };
  const intervals = new Map<number, () => void>();
  let next = 1;
  const reporter = createSessionViewReporter({
    send: (r) => {
      sent.push(r.viewing);
      hiddenFlags.push(r.hidden);
      reports.push(r);
    },
    now: () => clock.now,
    idleMs: () => clock.idle,
    setInterval: (fn, ms) => {
      expect(ms).toBe(VIEW_HEARTBEAT_MS);
      intervals.set(next, fn);
      return next++;
    },
    clearInterval: (h) => intervals.delete(h as number),
  });
  const beat = () => [...intervals.values()].forEach((fn) => fn());
  return { reporter, sent, hiddenFlags, reports, clock, beat, intervals };
}

const screenA = {};
const screenB = {};

test("opening a session reports it and repeats it while it stays on screen", () => {
  const h = harness();
  h.reporter.show(screenA, "a");
  h.beat();
  h.beat();
  expect(h.sent).toEqual(["a", "a", "a"]);
});

test("leaving the screen or backgrounding reports nothing open once, and the beat stops", () => {
  const h = harness();
  h.reporter.show(screenA, "a");
  h.reporter.hide(screenA);
  h.reporter.hide(screenA);
  h.beat();
  expect(h.sent).toEqual(["a", null]);
  expect(h.intervals.size).toBe(0);
});

test("a screen pushed on top takes the view, and the one underneath leaving never closes it", () => {
  const h = harness();
  h.reporter.show(screenA, "a");
  // B's focus can land before or after A's blur.
  h.reporter.show(screenB, "b");
  h.reporter.hide(screenA);
  h.beat();
  expect(h.sent).toEqual(["a", "b", "b"]);
  // Back to A: B leaves, A comes back.
  h.reporter.hide(screenB);
  h.reporter.show(screenA, "a");
  expect(h.sent).toEqual(["a", "b", "b", null, "a"]);
});

test("a screen that never showed a session sends nothing", () => {
  const h = harness();
  h.reporter.hide(screenA);
  expect(h.sent).toEqual([]);
});

test("a hide says whether the app went to the background", () => {
  const h = harness();
  h.reporter.show(screenA, "a");
  h.reporter.hide(screenA, true);
  h.reporter.show(screenA, "a");
  h.reporter.hide(screenA);
  expect(h.sent).toEqual(["a", null, "a", null]);
  expect(h.hiddenFlags).toEqual([false, true, false, false]);
});

test("every report carries the time since the last touch and the phone's own time", () => {
  const h = harness();
  h.reporter.show(screenA, "a");
  h.clock.now += 30_000;
  h.clock.idle = 30_000;
  h.beat();
  h.clock.now += 5_000;
  h.reporter.hide(screenA, true);
  expect(h.reports).toEqual([
    { viewing: "a", hidden: false, idleMs: 0, at: 1_000_000 },
    { viewing: "a", hidden: false, idleMs: 30_000, at: 1_030_000 },
    { viewing: null, hidden: true, idleMs: 30_000, at: 1_035_000 },
  ]);
});

test("a read after a return waits for the reports still in flight, a failed one included, and never past the limit", async () => {
  let fire: (() => void) | null = null;
  const never = () => new Promise<void>(() => {});
  const tracker = createReportTracker(3_000, never);
  let land!: () => void;
  tracker.track(new Promise<void>((resolve) => { land = resolve; }));
  let settled = false;
  const waiting = tracker.settled().then(() => { settled = true; });
  await Promise.resolve();
  expect(settled).toBe(false);
  land();
  await waiting;
  expect(settled).toBe(true);

  const failing = createReportTracker(3_000, never);
  failing.track(Promise.reject(new Error("offline"))).catch(() => {});
  await failing.settled();

  const stuck = createReportTracker(3_000, (ms) => new Promise<void>((resolve) => { expect(ms).toBe(3_000); fire = resolve; }));
  stuck.track(new Promise(() => {}));
  const late = stuck.settled();
  fire!();
  await late;
});
