import { expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { QUEUE_START_SPACING_MS, type QueueSample } from "@codecast/shared/contracts";
import { SwitchContinueQueue, type SwitchPark } from "./switchContinues.js";

const GB = 1024 ** 3;

function host(file?: string) {
  const state = {
    now: 1_800_000_000_000,
    parks: new Map<string, SwitchPark>(),
    memoryAvailable: 40 * GB,
    sent: [] as string[],
  };
  const make = () => new SwitchContinueQueue({
    now: () => state.now,
    deviceId: () => "mac",
    sample: (): QueueSample => ({ at: state.now, memoryTotal: 64 * GB, memoryAvailable: state.memoryAvailable, memoryAvailableIsEstimate: false, pressure: "normal" }),
    parkOf: (id) => state.parks.get(id) ?? { owed: true, mark: `limit:${id}` },
    enqueue: async (id) => { state.sent.push(id); return true; },
    log: () => {},
    file,
  });
  return { state, make };
}

const offers = (ids: string[]) => ids.map((id) => ({ conversationId: id, clientId: `c-${id}` }));

test("a restarted daemon takes up the waiting continues one at a time, never as a burst", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "switch-continues-"));
  try {
    const h = host(path.join(dir, "queue.json"));
    const before = h.make();
    expect(before.offer(offers(["a", "b", "c", "d"]))).toEqual({ queued: 4, finished: 0, already: 0 });
    expect(await before.drain()).toBe(1);

    const after = h.make();
    expect(after.waiting).toEqual(["b", "c", "d"]);
    // Inside the spacing of the start before the restart: nothing goes out.
    expect(await after.drain()).toBe(0);
    // A switch re-sent after the restart adds nothing it already holds or sent.
    expect(after.offer(offers(["a", "b"]))).toEqual({ queued: 0, finished: 0, already: 2 });
    for (let i = 0; i < 3; i++) {
      h.state.now += QUEUE_START_SPACING_MS;
      expect(await after.drain()).toBe(1);
    }
    expect(h.state.sent).toEqual(["a", "b", "c", "d"]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a session answered while it waited is dropped; one that parks again later is continued again", async () => {
  const h = host();
  const q = h.make();
  q.offer(offers(["a", "b"]));
  expect(await q.drain()).toBe(1);
  h.state.parks.set("b", { owed: false, why: "turn finished" });
  h.state.now += QUEUE_START_SPACING_MS;
  expect(await q.drain()).toBe(0);
  expect(q.waiting).toEqual([]);

  // a's continue went out, but its transcript has not moved: the same park.
  expect(q.offer(offers(["a"]))).toEqual({ queued: 0, finished: 0, already: 1 });
  // It resumed and hit a limit again: a new park, owed a new continue.
  h.state.parks.set("a", { owed: true, mark: "limit:a:2" });
  expect(q.offer(offers(["a"]))).toEqual({ queued: 1, finished: 0, already: 0 });
  expect(await q.drain()).toBe(1);
  expect(h.state.sent).toEqual(["a", "a"]);
});

test("short memory holds the queue until room comes back", async () => {
  const h = host();
  const q = h.make();
  h.state.memoryAvailable = 4 * GB;
  q.offer(offers(["a"]));
  expect(await q.drain()).toBe(0);
  h.state.now += 10 * QUEUE_START_SPACING_MS;
  expect(await q.drain()).toBe(0);
  h.state.memoryAvailable = 40 * GB;
  expect(await q.drain()).toBe(1);
});

test("a follower's continue waits out its store re-read", async () => {
  const h = host();
  const q = h.make();
  q.offer([{ conversationId: "f", clientId: "c-f", waitMs: 40_000 }]);
  expect(await q.drain()).toBe(0);
  h.state.now += 40_000;
  expect(await q.drain()).toBe(1);
});

// The daemon's reader for a switched session (daemon.ts switchParkOf), run on real transcripts.
test("a switched session is owed a continue on a limit banner or an open turn, and nothing once it answered", async () => {
  const { readFileSync } = await import("node:fs");
  const { functionBlock } = await import("./test-helpers/sourceRegion.js");
  const { classifyTranscriptTail, jsonlTailApiError, readFileTailSync } = await import("./daemon.js");
  const source = readFileSync(new URL("./daemon.ts", import.meta.url), "utf8");
  const code = new Bun.Transpiler({ loader: "ts" }).transformSync(functionBlock(source, "switchParkOf").text);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "switch-park-"));
  const line = (o: object) => JSON.stringify(o);
  const prompt = line({ type: "user", message: { role: "user", content: "critique this ad" } });
  const transcripts: Record<string, string> = {
    banner: [prompt, line({ type: "assistant", isApiErrorMessage: true, message: { role: "assistant", stop_reason: "stop_sequence", content: [{ type: "text", text: "You've hit your session limit · resets 3pm" }] } })].join("\n"),
    // The usage-limit dialog is TUI-only: the transcript just stops after the prompt.
    dialog: prompt,
    answered: [prompt, line({ type: "assistant", message: { role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text: "Here is the critique." }] } })].join("\n"),
  };
  try {
    for (const [id, text] of Object.entries(transcripts)) fs.writeFileSync(path.join(dir, `${id}.jsonl`), text + "\n");
    const parkOf = new Function("fs", "findSessionFile", "readFileTailSync", "jsonlTailApiError", "classifyTranscriptTail", "buildReverseConversationCache", "readConversationCache", `${code}; return switchParkOf;`)(
      fs, (id: string) => (transcripts[id] ? { path: path.join(dir, `${id}.jsonl`) } : null), readFileTailSync, jsonlTailApiError, classifyTranscriptTail, () => ({}), () => ({}),
    ) as (conv: string, session?: string) => SwitchPark;
    expect(parkOf("c1", "banner")).toMatchObject({ owed: true });
    expect(parkOf("c2", "dialog")).toMatchObject({ owed: true });
    expect(parkOf("c3", "answered")).toEqual({ owed: false, why: "turn finished" });
    expect(parkOf("c4", "gone")).toEqual({ owed: false, why: "no transcript on this machine" });
    // The same park keeps its mark; an appended turn moves it.
    const before = parkOf("c1", "banner");
    fs.appendFileSync(path.join(dir, "banner.jsonl"), transcripts.banner + "\n");
    const after = parkOf("c1", "banner");
    expect(before.owed && after.owed && before.mark !== after.mark).toBe(true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
