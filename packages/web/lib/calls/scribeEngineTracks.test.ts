import { afterAll, expect, mock, test } from "bun:test";

// The pipe is the network edge; record which tracks pipes open on and close.
const opened: { track: unknown; closed: boolean }[] = [];
const real = { ...(await import("./asrPipe")) };
mock.module("./asrPipe", () => ({
  ...real,
  openAsrPipe: (opts: { track: unknown }) => {
    const rec = { track: opts.track, closed: false };
    opened.push(rec);
    return { speaking: false, finish: async () => {}, close: () => void (rec.closed = true) };
  },
}));
const { createScribeEngine, failedRetryMs } = await import("./scribeEngine");
import { getFunctionName } from "convex/server";
import { api } from "@codecast/convex/convex/_generated/api";
import { SCRIBE_BEAT_MS } from "@codecast/shared/contracts";

const convex = {
  mutation: async () => ({ transcript_id: "t1", role: "scribe" }),
  action: async () => ({}),
};

// A device change restarts the scribe's own mic in place: same publication and
// key, a new MediaStreamTrack, the old one stopped. The pipe must move to the
// new track, or the scribe's voice drops out of the transcript for the rest of
// the huddle (Cam's lines in cl-202, cl-203 and cl-209).
test("attaching a key with a new track replaces the pipe on the old one", async () => {
  const engine = createScribeEngine();
  await engine.start({ convex, roomKey: "room" });
  const before = { id: "a", readyState: "live" } as unknown as MediaStreamTrack;
  const after = { id: "b", readyState: "live" } as unknown as MediaStreamTrack;

  engine.attach("local:TR_1", before, "u1", "Cam");
  engine.attach("local:TR_1", before, "u1", "Cam");
  expect(opened).toHaveLength(1);

  engine.attach("local:TR_1", after, "u1", "Cam");
  expect(opened).toHaveLength(2);
  expect(opened[0]).toEqual({ track: before, closed: true });
  expect(opened[1]).toEqual({ track: after, closed: false });
  expect(engine.getStatus().trackCount).toBe(1);
  await engine.stop({ keepLive: true });
});

// The phone has no MediaStreamTrack: it hands the engine an opener for a PCM
// session. Its words go out under the speaker it was attached as, like a track's.
test("attachPcm opens one pipe per opener and attributes its words", async () => {
  const appended: any[] = [];
  const phoneConvex = {
    mutation: async (_fn: unknown, args: any) => {
      if (args.segments) appended.push(...args.segments);
      return { transcript_id: "t2", role: "scribe" };
    },
    action: async () => ({}),
  };
  const engine = createScribeEngine();
  await engine.start({ convex: phoneConvex, roomKey: "dm:u1" });
  let events: any = null;
  let opens = 0;
  const open = (o: any) => {
    opens++;
    events = o.events;
    return { speaking: false, finish: async () => {}, close: () => {} };
  };
  engine.attachPcm("local:mic", open, "u1", "Cam");
  engine.attachPcm("local:mic", open, "u1", "Cam");
  expect(opens).toBe(1);
  expect(engine.getStatus().trackCount).toBe(1);

  events.onUtterance({ text: "hello", t0: 0, t1: 500 });
  await Promise.resolve();
  expect(appended).toEqual([{ speaker_id: "u1", speaker_name: "Cam", text: "hello", t0: 0, t1: 500 }]);
  await engine.stop({ keepLive: true });
});

test("finishPipe keeps a pipe's last words, then detaches it", async () => {
  const appended: string[] = [];
  const c = {
    mutation: async (_fn: unknown, args: any) => {
      if (args.segments) appended.push(...args.segments.map((x: any) => x.text));
      return { transcript_id: "t3", role: "scribe" };
    },
    action: async () => ({}),
  };
  const engine = createScribeEngine();
  await engine.start({ convex: c, roomKey: "dm:u1" });
  engine.attachPcm("local:mic", (o: any) => ({
    speaking: false,
    finish: async () => o.events.onUtterance({ text: "said before mute", t0: 0, t1: 1 }),
    close: () => {},
  }), "u1", "Cam");
  await engine.finishPipe("local:mic");
  await Promise.resolve();
  expect(appended).toEqual(["said before mute"]);
  expect(engine.getStatus().trackCount).toBe(0);
  await engine.stop({ keepLive: true });
});

// A dropped pipe reopens a second later, but not on a mic its caller has
// closed in the meantime (a phone muted in that second).
test("attachPcm's alive gates the reopen after a drop", async () => {
  const c = { mutation: async () => ({ transcript_id: "t4", role: "scribe" }), action: async () => ({}) };
  const engine = createScribeEngine();
  await engine.start({ convex: c, roomKey: "dm:u1" });
  let opens = 0;
  let events: any = null;
  let micOpen = true;
  engine.attachPcm("local:mic", (o: any) => {
    opens++;
    events = o.events;
    return { speaking: false, finish: async () => {}, close: () => {} };
  }, "u1", "Cam", () => micOpen);
  events.onDropped();
  micOpen = false;
  await new Promise((r) => setTimeout(r, 1_100));
  expect(opens).toBe(1);
  expect(engine.getStatus().trackCount).toBe(0);
  await engine.stop({ keepLive: true });
});

// The reviewer's repro, with no `alive` from the caller: a pipe finished on
// purpose during its reopen wait stays finished.
test("a pipe finished during its reopen wait is not reopened", async () => {
  const c = { mutation: async () => ({ transcript_id: "t5", role: "scribe" }), action: async () => ({}) };
  const engine = createScribeEngine();
  await engine.start({ convex: c, roomKey: "dm:u1" });
  let opens = 0;
  let events: any = null;
  engine.attachPcm("local:mic", (o: any) => {
    opens++;
    events = o.events;
    return { speaking: false, finish: async () => {}, close: () => {} };
  }, "u1", "Cam");
  events.onDropped();
  await engine.finishPipe("local:mic");
  await new Promise((r) => setTimeout(r, 1_100));
  expect(opens).toBe(1);
  expect(engine.getStatus().trackCount).toBe(0);
  await engine.stop({ keepLive: true });
});

// A recognizer refused once (a mint that failed after a drop) used to leave
// that person out for the rest of the huddle, while everyone else's lines and
// the lease carried on. It is tried again, each refusal waiting longer, and a
// look at the room in the meantime neither jumps the wait nor doubles the pipe.
test("a refused pipe is opened again after a wait that grows, until its words come", async () => {
  const realSetTimeout = globalThis.setTimeout;
  const waits: { fn: () => void; ms: number }[] = [];
  (globalThis as any).setTimeout = (fn: () => void, ms: number) => waits.push({ fn, ms });
  const engine = createScribeEngine();
  try {
    await engine.start({ convex, roomKey: "room" });
    let opens = 0;
    let events: any = null;
    const open = (o: any) => {
      opens++;
      events = o.events;
      return { speaking: false, finish: async () => {}, close: () => {} };
    };
    const attach = () => engine.attachPcm("local:mic", open, "u1", "Cam");
    attach();
    events.onFailed("refused");
    expect(engine.getStatus()).toMatchObject({ trackCount: 0, error: "refused" });
    attach();
    expect(opens).toBe(1);

    waits[0]!.fn();
    expect(opens).toBe(2);
    events.onFailed("refused");
    waits[1]!.fn();
    expect(opens).toBe(3);
    expect(waits.map((w) => w.ms)).toEqual([failedRetryMs(1), failedRetryMs(2)]);
    expect(failedRetryMs(2)).toBeGreaterThan(failedRetryMs(1));
    expect(failedRetryMs(50)).toBe(60_000);

    events.onUtterance({ text: "back", t0: 0, t1: 1 });
    expect(engine.getStatus()).toMatchObject({ trackCount: 1, error: null });
    events.onFailed("refused");
    expect(waits[2]!.ms).toBe(failedRetryMs(1));
    // The run ended while it waited: nothing opens behind it.
    await engine.stop({ keepLive: true });
    waits[2]!.fn();
    expect(opens).toBe(3);
  } finally {
    globalThis.setTimeout = realSetTimeout;
  }
});

test("one voice's recovery leaves another's refusal, and a report of lost lines, on show", async () => {
  const engine = createScribeEngine();
  await engine.start({ convex, roomKey: "room" });
  const events: Record<string, any> = {};
  // A new opener is a new source, so attaching again skips the wait.
  const attach = (key: string) =>
    engine.attachPcm(key, (o: any) => {
      events[key] = o.events;
      return { speaking: false, finish: async () => {}, close: () => {} };
    }, key, key);
  const words = { text: "back", t0: 0, t1: 1 };
  attach("a");
  attach("b");
  events.a.onFailed("refused");
  events.b.onFailed("refused");
  attach("a");
  events.a.onUtterance(words);
  expect(engine.getStatus().error).toBe("refused");
  attach("b");
  events.b.onUtterance(words);
  expect(engine.getStatus().error).toBeNull();

  events.a.onFailed("refused");
  events.b.onError("2 line(s) never reached the transcript");
  attach("a");
  events.a.onUtterance(words);
  expect(engine.getStatus().error).toBe("2 line(s) never reached the transcript");

  // The refused voice left the room: its refusal goes with it.
  events.a.onFailed("refused");
  engine.detach("a");
  expect(engine.getStatus().error).toBeNull();
  await engine.stop({ keepLive: true });
});

afterAll(() => mock.restore());

// The lease: the huddle scribe beats while it has a recognizer open, so a
// client that stops transcribing (its every pipe failed, or the call moved to
// a device that never scribes) lets the lease lapse and somebody adopts.
test("a leased run beats only while a recognizer is open", async () => {
  const realSetInterval = globalThis.setInterval;
  let tick: (() => void) | null = null;
  (globalThis as any).setInterval = (fn: () => void) => ((tick = fn), 1);
  const realNow = Date.now;
  let now = 1_000_000;
  Date.now = () => now;
  const beats: string[] = [];
  const leaseConvex = {
    mutation: async (fn: unknown, args: any) => {
      if (getFunctionName(fn as any) === getFunctionName(api.transcriptLease.scribeBeat)) beats.push(args.transcript_id);
      return { transcript_id: "t3", role: "scribe" };
    },
    action: async () => ({}),
  };
  try {
    const engine = createScribeEngine();
    await engine.start({ convex: leaseConvex, roomKey: "channel:ch1", lease: true });
    const step = (ms: number) => { now += ms; tick!(); };

    step(SCRIBE_BEAT_MS);
    expect(beats).toHaveLength(0);

    engine.attach("local:TR_9", { id: "m", readyState: "live" } as unknown as MediaStreamTrack, "u1", "Cam");
    step(1_000);
    expect(beats).toEqual(["t3"]);
    step(SCRIBE_BEAT_MS - 1_000);
    expect(beats).toHaveLength(1);
    step(1_000);
    expect(beats).toHaveLength(2);

    engine.detach("local:TR_9");
    step(SCRIBE_BEAT_MS * 3);
    expect(beats).toHaveLength(2);

    // Every recognizer refused: the retries open pipes, and none of them
    // renews the lease, so a client that can transcribe takes the room.
    let events: any = null;
    const retry = () =>
      engine.attachPcm("local:TR_9", (o: any) => {
        events = o.events;
        return { speaking: false, finish: async () => {}, close: () => {} };
      }, "u1", "Cam");
    retry();
    events.onFailed("refused");
    retry();
    step(SCRIBE_BEAT_MS * 2);
    expect(beats).toHaveLength(2);
    events.onUtterance({ text: "back", t0: 0, t1: 1 });
    step(1_000);
    expect(beats).toHaveLength(3);
    await engine.stop({ keepLive: true });

    const unleased = createScribeEngine();
    await unleased.start({ convex: leaseConvex, roomKey: "rec:x" });
    unleased.attach("local:TR_8", { id: "n", readyState: "live" } as unknown as MediaStreamTrack, "u1", "Cam");
    step(SCRIBE_BEAT_MS * 2);
    expect(beats).toHaveLength(3);
    await unleased.stop({ keepLive: true });
  } finally {
    globalThis.setInterval = realSetInterval;
    Date.now = realNow;
  }
});
