// ct-106767: when the server refuses this window's appends (another
// participant adopted the run), the window drops its room listeners and asks
// transcripts.start again as an automatic start. With the new scribe seated
// the server answers "observer", and this window stays idle instead of
// retrying refused words for a minute.
//
// The engine is wrapped through mock.module to reach the onRefused it was
// handed, so run this file under --isolate (as CI does): in a shared process
// an earlier file may have loaded transcription.ts with the real engine.
import { afterEach, expect, mock, test } from "bun:test";

const realEngine = { ...(await import("../calls/scribeEngine")) };
let lastStartOpts: any = null;
mock.module("../calls/scribeEngine", () => ({
  ...realEngine,
  createScribeEngine: () => {
    const engine = realEngine.createScribeEngine();
    return {
      ...engine,
      start: (opts: any) => {
        lastStartOpts = opts;
        return engine.start(opts);
      },
    };
  },
}));
const { getScribeStatus, startScribe, stopScribe } = await import("../calls/transcription");

afterEach(() => stopScribe());

function emptyRoom() {
  const listeners = new Set<string>();
  return {
    listeners,
    localParticipant: { identity: "ua", name: "Ana", getTrackPublication: () => undefined },
    remoteParticipants: new Map(),
    on(ev: string) {
      listeners.add(ev);
    },
    off(ev: string) {
      listeners.delete(ev);
    },
  } as any;
}

test("a refused window asks again as an automatic start and becomes an observer", async () => {
  const starts: any[] = [];
  const convex = {
    mutation: async (_fn: unknown, args: any) => {
      if (!args.room_key) return null;
      starts.push(args);
      // First ask: this window scribes. After the takeover: somebody else does.
      return starts.length === 1 ? { transcript_id: "t1", role: "scribe" } : { transcript_id: "t1", role: "observer" };
    },
    action: async () => ({}),
  } as any;
  const room = emptyRoom();
  expect(await startScribe({ convex, room, roomKey: "dm:ua:ub" })).toBe(true);
  expect(room.listeners.size).toBeGreaterThan(0);

  lastStartOpts.onRefused("not_owner");
  for (let i = 0; i < 20; i++) await Promise.resolve();

  expect(starts).toHaveLength(2);
  expect(starts[1]).toMatchObject({ room_key: "dm:ua:ub", auto: true });
  expect(getScribeStatus().active).toBe(false);
  expect(room.listeners.size).toBe(0);
});
