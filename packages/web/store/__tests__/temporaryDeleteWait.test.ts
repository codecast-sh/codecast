import { afterEach, beforeEach, describe, expect, it, jest, mock } from "bun:test";

// What a press of Delete now tells the person while it waits (store/temporaryDelete settledDeleteNow): nothing is sent while the
// connection is down, a wait with no connection says what it waits for, and a wait the server could no longer accept ends.
const said: string[] = [];
mock.module("sonner", () => ({ toast: Object.assign((m: string) => { said.push(m); }, { error: () => {}, success: () => {} }) }));
const { DELETE_NOW_GIVE_UP_MS, DELETE_NOW_SLOW_MS, setDeleteNowRefusalReporter, settleDeleteNowAnswer, settledDeleteNow, stampOf, serverTimeNow } = await import("../temporaryDelete");

const ID = "k57temporarywait000000000000000000";
const never = () => new Promise<never>(() => {});
const settledWith: unknown[] = [];
const storeOf = (ask: () => Promise<any>) => ({ deleteTemporaryNow: ask, settleDeleteNow: (_id: string, o: unknown) => { settledWith.push(o); } });
const outcomeOf = (p: Promise<unknown>) => p.then((v) => ({ ok: v }), (e: Error) => ({ err: e.message }));

describe("a Delete now that waits", () => {
  beforeEach(() => { said.length = 0; settledWith.length = 0; jest.useFakeTimers(); });
  afterEach(() => { jest.useRealTimers(); setDeleteNowRefusalReporter(null); });

  it("is not sent at all while the connection is down", async () => {
    let asked = 0;
    const out = await outcomeOf(settledDeleteNow(storeOf(async () => { asked++; return null; }), ID, () => false));
    expect(out).toEqual({ err: "Delete now needs a connection" });
    expect(asked).toBe(0);
    expect(settledWith).toEqual([]);
  });

  it("with the connection gone after the press, tells after a few seconds what it waits for, and ends when the server could no longer take it", async () => {
    let up = true;
    const p = outcomeOf(settledDeleteNow(storeOf(never), ID, () => up));
    jest.advanceTimersByTime(DELETE_NOW_SLOW_MS - 10);
    expect(said).toEqual([]);
    up = false;
    jest.advanceTimersByTime(20);
    expect(said).toEqual(["Waiting for a connection. Delete now goes through only if it returns within a few seconds"]);
    expect(settledWith).toEqual([]);
    jest.advanceTimersByTime(DELETE_NOW_GIVE_UP_MS);
    expect(await p).toEqual({ err: "Delete now needs a connection" });
    // The paint comes back with the end of the wait.
    expect(settledWith).toEqual([{ status: "stale" }]);
  });

  it("a wait whose connection is up says nothing about one: the server is slow, and the press is still waiting", async () => {
    const p = outcomeOf(settledDeleteNow(storeOf(never), ID, () => true));
    jest.advanceTimersByTime(DELETE_NOW_SLOW_MS + 10);
    expect(said).toEqual([]);
    jest.advanceTimersByTime(DELETE_NOW_GIVE_UP_MS);
    expect(await p).toEqual({ err: "Delete now needs a connection" });
  });

  it("an answer inside the limit is the press's answer", async () => {
    let answer: (v: unknown) => void = () => {};
    const p = outcomeOf(settledDeleteNow(storeOf(() => new Promise((r) => { answer = r; })), ID, () => true));
    jest.advanceTimersByTime(DELETE_NOW_GIVE_UP_MS - 1000);
    answer({ status: "expired", rev: 2 });
    expect(await p).toEqual({ ok: { status: "expired", rev: 2 } });
    expect(settledWith).toEqual([]);
  });

  it("the refusal that comes when the connection returns is not told a second time to a person who was told", async () => {
    const told: string[] = [];
    setDeleteNowRefusalReporter((o) => { told.push(o.status); });
    const store = { ...storeOf(never), sessions: {}, settleAckedLocks: () => {} };
    const p = outcomeOf(settledDeleteNow(store, ID, () => true));
    jest.advanceTimersByTime(DELETE_NOW_GIVE_UP_MS + 10);
    expect(await p).toEqual({ err: "Delete now needs a connection" });
    // The server answers the write the Convex client sent again: too old.
    settleDeleteNowAnswer(store as any, ID, { status: "stale", rev: 1 });
    expect(told).toEqual([]);
    // A refusal for a press nobody waits on and nobody was told about (a page reloaded since) is told once.
    settleDeleteNowAnswer(store as any, ID, { status: "stale", rev: 1 });
    expect(told).toEqual(["stale"]);
  });
});

describe("a press names its own time in the server's clock", () => {
  it("is the reading the server gave plus what passed since, whatever the machine's own clock says", () => {
    const stamp = { serverNow: 5_000_000, wall: 100, mono: 1000 };
    const realNow = Date.now;
    const realPerf = performance.now;
    try {
      Date.now = () => 100 + 7_000;
      performance.now = () => 1000 + 6_000;
      expect(serverTimeNow(stamp)).toBe(5_007_000);
      // A laptop that slept: the wall clock moved on, the monotonic one stood still. The press is not younger for it.
      performance.now = () => 1000 + 10;
      expect(serverTimeNow(stamp)).toBe(5_007_000);
      // A wall clock set back never makes a press older than it is by the other clock, nor younger than the monotonic one says.
      Date.now = () => 100 - 3_000;
      performance.now = () => 1000 + 2_000;
      expect(serverTimeNow(stamp)).toBe(5_002_000);
    } finally { Date.now = realNow; performance.now = realPerf; }
    expect(stampOf(7).serverNow).toBe(7);
  });
});
