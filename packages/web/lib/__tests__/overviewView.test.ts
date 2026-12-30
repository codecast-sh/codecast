// What the session overview says, decided from the written row and the live
// records beside it: a line written earlier never outlives what happened since.
import { describe, expect, test } from "bun:test";
import { askerLabel, newAsksSince, overviewView, stepTime, type NarrativeRow, type NarrativeStep } from "../overviewView";

const at = (n: number) => ({ message_id: `m${n}`, at: n });
const step = (n: number, more: Partial<NarrativeStep> = {}): NarrativeStep => ({ ask: `Ask ${n}`, asked: { ...at(n), from: "person" }, outcome: "Done so far", shown: at(n + 1), end: "done", ...more });
const row = (steps: NarrativeStep[], more: Partial<NarrativeRow> = {}): NarrativeRow => ({ status: "ready", covered_at: 100, narrative: { goal: "Ship it", headline: "Shipped", detail: "Tests pass", needs: "Pick a name", now: at(9), steps }, ...more });
const ask = { id: "m200", at: 200, text: "Also rename it" };

describe("overviewView", () => {
  test("the state is the session's own, whatever the words say", () => {
    expect(overviewView({ row: row([step(1)]), workState: "needs_input", newAsks: [], waiting: 0 }).status).toBe("needs_you");
    expect(overviewView({ row: null, workState: "working", newAsks: [], waiting: 0 })).toMatchObject({ body: "writing", status: "working" });
  });
  test("what it needs gives way to a live question and to a message sent since", () => {
    const base = { row: row([step(1)]), workState: "done" as const };
    expect(overviewView({ ...base, newAsks: [], waiting: 0 }).needs).toBe("Pick a name");
    expect(overviewView({ ...base, newAsks: [], waiting: 1 }).needs).toBe("");
    expect(overviewView({ ...base, newAsks: [ask], waiting: 0 }).needs).toBe("");
  });
  test("a step tells its story, and one written before stories tells its result", () => {
    const story = [{ ...at(2), text: "The cause was a stale key." }, { ...at(3), text: "It is fixed." }];
    const view = overviewView({ row: row([step(1, { story }), step(5)]), workState: null, newAsks: [], waiting: 0 });
    expect(view.about).toBe("Ship it");
    expect(view.steps.map((s) => s.story)).toEqual([story, [{ ...at(6), text: "Done so far" }]]);
    expect(view.left).toEqual([]);
  });
  test("messages left out of a very long session are marked where they fall", () => {
    const of = (skipped?: { from: number; to: number }) => overviewView({ row: row([step(1), step(30)], { skipped }), workState: null, newAsks: [], waiting: 0 }).gap;
    expect(of({ from: 5, to: 25 })).toEqual({ from: 5, to: 25, before: 1 });
    expect(of()).toBeUndefined();
  });
  test("until the server has said there is none, the lesser view is not drawn", () => {
    expect(overviewView({ row: undefined, workState: "done", newAsks: [], waiting: 0, answer: "asking" })).toMatchObject({ body: "asking", status: "done" });
    expect(overviewView({ row: row([step(1)]), workState: null, newAsks: [], waiting: 0, answer: "asking" }).body).toBe("ready");
    expect(overviewView({ row: undefined, workState: "done", newAsks: [], waiting: 0, answer: "silent" }).body).toBe("unknown");
  });
  test("an earlier overview stays while the next is written or after it failed", () => {
    for (const status of ["pending", "failed"] as const) expect(overviewView({ row: row([step(1)], { status }), workState: null, newAsks: [], waiting: 0 }).body).toBe("ready");
    expect(overviewView({ row: { status: "failed" }, workState: null, newAsks: [], waiting: 0 }).body).toBe("none");
    expect(overviewView({ row: { status: "pending" }, workState: null, newAsks: [], waiting: 0 }).body).toBe("writing");
  });
});

describe("newAsksSince", () => {
  const m = (n: number, content: string, more = {}) => ({ _id: `m${n}`, role: "user", content, timestamp: n, ...more });
  test("only what a person typed after the overview, oldest first", () => {
    const messages = [m(90, "before"), m(110, "first"), m(120, "reply", { role: "assistant" }), m(130, "a tool's answer", { tool_results: [{}] }), m(140, "from a program", { queued: "program" }), m(150, "second   line\nhere")];
    expect(newAsksSince(messages, 100).map((a) => a.text)).toEqual(["first", "second   line\nhere"]);
  });
  test("nothing before a first overview, and a long message comes whole", () => {
    expect(newAsksSince([m(1, "hi")], undefined)).toEqual([]);
    const long = "x".repeat(900);
    expect(newAsksSince([1, 2, 3, 4].map((n) => m(n, n === 4 ? long : `ask ${n}`)), 0).map((a) => a.text)).toEqual(["ask 1", "ask 2", "ask 3", long]);
  });
});

test("a step's time is the clock today and the day before that", () => {
  const now = new Date(2026, 5, 20, 15, 0).getTime();
  expect(stepTime(new Date(2026, 5, 20, 9, 5).getTime(), "en-US", now)).toMatch(/9:05/);
  expect(stepTime(new Date(2026, 5, 19, 9, 5).getTime(), "en-US", now)).toBe("Jun 19");
});

test("the asker is named only when it was not the reader", () => {
  const who = { meId: "me", ownerId: "me", nameOf: (id: string) => ({ sam: "Sam" })[id] };
  expect(askerLabel({ ...at(1), from: "person" }, who)).toBeNull();
  expect(askerLabel({ ...at(1), from: "person", by: "sam" }, who)).toEqual({ name: "Sam" });
  expect(askerLabel({ ...at(1), from: "person", by: "gone" }, who)).toEqual({ kind: "someone" });
  expect(askerLabel({ ...at(1), from: "session" }, who)).toEqual({ kind: "session" });
  expect(askerLabel({ ...at(1), from: "person" }, { ...who, meId: "sam", ownerId: "sam" })).toBeNull();
});
