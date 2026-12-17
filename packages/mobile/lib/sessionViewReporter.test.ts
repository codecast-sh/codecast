import { expect, test } from "bun:test";
import { VIEW_HEARTBEAT_MS, createSessionViewReporter } from "./sessionViewReporter";

function harness() {
  const sent: Array<string | null> = [];
  const intervals = new Map<number, () => void>();
  let next = 1;
  const reporter = createSessionViewReporter({
    send: (v) => sent.push(v),
    setInterval: (fn, ms) => {
      expect(ms).toBe(VIEW_HEARTBEAT_MS);
      intervals.set(next, fn);
      return next++;
    },
    clearInterval: (h) => intervals.delete(h as number),
  });
  const beat = () => [...intervals.values()].forEach((fn) => fn());
  return { reporter, sent, beat, intervals };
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
