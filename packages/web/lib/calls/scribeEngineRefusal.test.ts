import { expect, test } from "bun:test";
import { createScribeEngine } from "./scribeEngine";

// ct-106767 / eg-6168: a window that lost the scribe seat (another participant
// adopted the run) kept appending, and every append threw on the server and
// came back every second for a minute. The server now answers with a refusal;
// the engine must stand down on it rather than queue the words for retry, and
// keep the transcript live, since it is somebody else's to write now.

function harness(appendAnswer: () => Promise<unknown>) {
  const calls: string[] = [];
  const convex = {
    mutation: async (_fn: unknown, args: any) => {
      if (args.segments) {
        calls.push("append");
        return appendAnswer();
      }
      if (args.room_key) {
        calls.push("start");
        return { transcript_id: "t1", role: "scribe" };
      }
      calls.push("other");
      return null;
    },
    action: async () => ({}),
  };
  let events: any = null;
  let closed = 0;
  const open = (o: any) => {
    events = o.events;
    return { speaking: false, finish: async () => {}, close: () => void closed++ };
  };
  return { calls, convex, open, say: (text: string) => events.onUtterance({ text, t0: 0, t1: 500 }), closed: () => closed };
}

async function settle() {
  for (let i = 0; i < 10; i++) await Promise.resolve();
}

for (const reason of ["not_owner", "ended"] as const) {
  test(`a refused append (${reason}) stands the run down and tells its owner, without ending the transcript`, async () => {
    const h = harness(async () => ({ refused: reason }));
    const refused: string[] = [];
    const engine = createScribeEngine();
    await engine.start({ convex: h.convex, roomKey: "dm:ua:ub", onRefused: (r) => refused.push(r) });
    engine.attachPcm("local:mic", h.open, "ua", "Ana");

    h.say("still talking");
    await settle();

    expect(refused).toEqual([reason]);
    expect(engine.getStatus()).toMatchObject({ active: false, transcriptId: null, trackCount: 0, error: null });
    expect(h.closed()).toBe(1);
    // One append, no transcripts.stop: the run is not this window's to end.
    expect(h.calls).toEqual(["start", "append"]);
  });
}

test("a dropped append keeps the run going and its words for the next tick", async () => {
  const h = harness(async () => {
    throw new Error("network down");
  });
  let refused = 0;
  const engine = createScribeEngine();
  await engine.start({ convex: h.convex, roomKey: "dm:ua:ub", onRefused: () => refused++ });
  engine.attachPcm("local:mic", h.open, "ua", "Ana");

  h.say("still talking");
  await settle();

  expect(refused).toBe(0);
  expect(engine.getStatus()).toMatchObject({ active: true, transcriptId: "t1", trackCount: 1 });
  // The retry is the gap watcher's: stop gives the queued words one last try.
  await engine.stop({ keepLive: true });
  expect(h.calls).toEqual(["start", "append", "append"]);
});
