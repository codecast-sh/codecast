// Nothing starts a Slack huddle recording untold (sd-7532): a huddle codecast
// can post in starts and is announced; one it cannot find asks first; a
// notice that fails shows on the recording.
import { beforeEach, describe, expect, mock, test } from "bun:test";

let startResult: string | null = "t1";
let starts = 0;
const untoldIds: string[] = [];
const real = { ...(await import("./recorder")) };
mock.module("./recorder", () => ({
  ...real,
  startRecording: async () => {
    starts++;
    return startResult;
  },
  markHuddleUntold: (id: string) => untoldIds.push(id),
}));
const { startOfferedRecording, watchNotice } = await import("./recordingNotice");
const { HUDDLE_ASK } = await import("./recordingAsk");

type Fake = { huddle: any; announce: () => Promise<any>; states: Array<string | null> };
function fakeConvex(f: Partial<Fake>) {
  const states = [...(f.states ?? ["posted"])];
  return {
    query: async (_ref: any, args: any) => ("transcript_id" in args ? (states.length > 1 ? states.shift() : states[0]) : f.huddle === "hang" ? new Promise(() => {}) : f.huddle),
    mutation: async () => (f.announce ? f.announce() : { posted: true }),
  };
}

beforeEach(() => {
  startResult = "t1";
  starts = 0;
  untoldIds.length = 0;
});

describe("startOfferedRecording for a Slack huddle", () => {
  test("a huddle codecast can tell starts and is announced", async () => {
    const out = await startOfferedRecording(fakeConvex({ huddle: { huddle_id: "h1", channel_name: "general" } }), "slack");
    expect(out).toEqual({ kind: "started", transcriptId: "t1", announcedIn: "general" });
    expect(starts).toBe(1);
  });
  test("a huddle it cannot find asks and starts nothing", async () => {
    expect(await startOfferedRecording(fakeConvex({ huddle: null }), "slack")).toEqual({ kind: "ask", question: HUDDLE_ASK });
    expect(starts).toBe(0);
  });
  test("a lookup that never answers asks rather than waits", async () => {
    expect(await startOfferedRecording(fakeConvex({ huddle: "hang" }), "slack")).toEqual({ kind: "ask", question: HUDDLE_ASK });
    expect(starts).toBe(0);
  }, 10_000);
  test("once the person confirmed, it starts without a lookup", async () => {
    expect((await startOfferedRecording(fakeConvex({ huddle: "hang" }), "slack", true)).kind).toBe("started");
    expect(starts).toBe(1);
  });
});

describe("watchNotice", () => {
  const fast = { waitMs: 50, pollMs: 5, untold: (id: string) => untoldIds.push(id) };
  test("a posted notice leaves the recording alone", async () => {
    expect(await watchNotice(fakeConvex({ states: ["pending", "posted"] }), "t1", "h1", fast)).toBe(true);
    expect(untoldIds).toEqual([]);
  });
  test("an announcement that fails, a notice Slack refused, or no answer in time marks it untold", async () => {
    expect(await watchNotice(fakeConvex({ announce: () => Promise.reject(new Error("no")) }), "t1", "h1", fast)).toBe(false);
    expect(await watchNotice(fakeConvex({ states: ["failed"] }), "t2", "h1", fast)).toBe(false);
    expect(await watchNotice(fakeConvex({ states: ["pending"] }), "t3", "h1", fast)).toBe(false);
    expect(untoldIds).toEqual(["t1", "t2", "t3"]);
  });
  test("with no connection, an announcement or a status check that never answers still marks it untold", async () => {
    const never = () => new Promise<any>(() => {});
    expect(await watchNotice(fakeConvex({ announce: never }), "t1", "h1", fast)).toBe(false);
    expect(await watchNotice({ query: never, mutation: async () => ({ posted: true }) }, "t2", "h1", fast)).toBe(false);
    expect(untoldIds).toEqual(["t1", "t2"]);
  });
});
