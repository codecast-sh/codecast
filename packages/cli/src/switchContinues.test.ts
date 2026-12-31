import { expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { QUEUE_START_SPACING_MS, RESUME_BURST_SPACING_MS, type QueueSample } from "@codecast/shared/contracts";
import { HELD_RECHECK_MS, QUEUE_ENTRY_MAX_AGE_MS, SWITCH_DRAIN_INTERVAL_MS, SwitchContinueQueue, type SwitchPark } from "./switchContinues.js";

import { waitingForRestart } from "./ccFleetState.js";

test("the heartbeat sees only the sessions still waiting for room", async () => {
  const queue = host().make();
  queue.start();
  try {
    queue.offer(offers(["a", "b"]));
    expect(waitingForRestart()).toEqual(["a", "b"]);
    await queue.drain();
    expect(waitingForRestart()).toEqual(["b"]);
  } finally {
    queue.stop();
  }
  expect(waitingForRestart()).toEqual([]);
});

const GB = 1024 ** 3;

function host(file?: string) {
  const state = {
    now: 1_800_000_000_000,
    parks: new Map<string, SwitchPark>(),
    held: new Set<string>(),
    restarts: [] as string[],
    memoryAvailable: 40 * GB,
    sent: [] as string[],
    startedAt: [] as number[],
    // What each resumed process takes once it has loaded (0: memory never moves).
    perResume: 0,
  };
  const make = () => new SwitchContinueQueue({
    now: () => state.now,
    deviceId: () => "mac",
    sample: async (): Promise<QueueSample> => ({ at: state.now, memoryTotal: 64 * GB, memoryAvailable: state.memoryAvailable, memoryAvailableIsEstimate: false, pressure: "normal" }),
    parkOf: (id) => state.parks.get(id) ?? { owed: true, mark: `limit:${id}` },
    restart: async (id) => { state.restarts.push(id); return state.held.has(id) ? "local-timer" : null; },
    enqueue: async (id) => { state.sent.push(id); state.startedAt.push(state.now); state.memoryAvailable -= state.perResume; return true; },
    log: () => {},
    file,
  });
  return { state, make };
}

const offers = (ids: string[]) => ids.map((id) => ({ conversationId: id, clientId: `c-${id}` }));

// The daemon's drain timer, on the test's clock.
async function tick(h: ReturnType<typeof host>, q: SwitchContinueQueue, forMs: number) {
  for (const end = h.state.now + forMs; h.state.now < end;) {
    h.state.now += SWITCH_DRAIN_INTERVAL_MS;
    await q.drain();
  }
}

test("a roomy host starts the next continue as soon as a sample after the last start shows room", async () => {
  const h = host();
  const q = h.make();
  const ids = Array.from({ length: 250 }, (_, i) => `s${i}`);
  q.offer(offers(ids));
  await q.drain();
  const began = h.state.now;
  await tick(h, q, QUEUE_START_SPACING_MS);
  // Faster than one start per 2 minutes, and never closer than the provider's resume pace.
  expect(h.state.sent.length).toBeGreaterThanOrEqual(QUEUE_START_SPACING_MS / RESUME_BURST_SPACING_MS);
  for (let i = 1; i < h.state.startedAt.length; i++) expect(h.state.startedAt[i] - h.state.startedAt[i - 1]).toBeGreaterThanOrEqual(RESUME_BURST_SPACING_MS);
  while (q.waiting.length) await tick(h, q, SWITCH_DRAIN_INTERVAL_MS);
  expect(h.state.sent).toHaveLength(250);
  // 250 sessions: one start per resume pace, about an hour and a half.
  expect(h.state.now - began).toBeLessThanOrEqual(250 * (RESUME_BURST_SPACING_MS + SWITCH_DRAIN_INTERVAL_MS));
});

test("a host whose memory fills as sessions resume stops at the floor by itself and holds there", async () => {
  const h = host();
  const q = h.make();
  // 40 GB free of 64, each resume takes 6 GB: room (16 GB free) lasts five starts.
  h.state.perResume = 6 * GB;
  q.offer(offers(Array.from({ length: 20 }, (_, i) => `s${i}`)));
  await q.drain();
  await tick(h, q, 30 * 60_000);
  expect(h.state.sent).toHaveLength(5);
  expect(h.state.memoryAvailable).toBeLessThan(16 * GB);
  // Two sessions finish and free their memory: the queue goes on.
  h.state.memoryAvailable += 12 * GB;
  await tick(h, q, 5 * 60_000);
  expect(h.state.sent.length).toBeGreaterThan(5);
});

test("a restarted daemon takes up the waiting continues one at a time, never as a burst", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "switch-continues-"));
  try {
    const h = host(path.join(dir, "queue.json"));
    const before = h.make();
    expect(before.offer(offers(["a", "b", "c", "d"]))).toEqual({ queued: 4, finished: 0, already: 0, continues: ["a", "b", "c", "d"] });
    expect(await before.drain()).toBe(1);

    const after = h.make();
    expect(after.waiting).toEqual(["b", "c", "d"]);
    // Inside the spacing of the start before the restart: nothing goes out.
    expect(await after.drain()).toBe(0);
    // A switch re-sent after the restart adds nothing it already holds or sent.
    expect(after.offer(offers(["a", "b"]))).toEqual({ queued: 0, finished: 0, already: 2, continues: [] });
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
  expect(q.offer(offers(["a"]))).toEqual({ queued: 0, finished: 0, already: 1, continues: [] });
  // It resumed and hit a limit again: a new park, owed a new continue.
  h.state.parks.set("a", { owed: true, mark: "limit:a:2" });
  expect(q.offer(offers(["a"]))).toEqual({ queued: 1, finished: 0, already: 0, continues: ["a"] });
  expect(await q.drain()).toBe(1);
  expect(h.state.sent).toEqual(["a", "a"]);
});

test("an entry waiting past its age is dropped, in the running queue and at a restart days later", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "switch-continues-age-"));
  try {
    const h = host(path.join(dir, "queue.json"));
    h.state.memoryAvailable = 4 * GB;
    const q = h.make();
    q.offer(offers(["a", "b"]));
    h.state.now += QUEUE_ENTRY_MAX_AGE_MS / 2;
    q.offer(offers(["c"]));
    h.state.now += QUEUE_ENTRY_MAX_AGE_MS / 2;
    h.state.memoryAvailable = 40 * GB;
    expect(await q.drain()).toBe(1);
    expect(h.state.sent).toEqual(["c"]);

    q.offer(offers(["d"]));
    h.state.now += 3 * 24 * 60 * 60_000;
    expect(h.make().waiting).toEqual([]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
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

test("a held session never blocks the others, survives a daemon restart, and is continued only after its process stops", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "switch-continues-held-"));
  try {
    const h = host(path.join(dir, "queue.json"));
    h.state.held.add("a");
    // The switch's report names a held session too: its continue still goes out under this switch.
    expect(h.make().offer([{ ...offers(["a"])[0], held: true }, ...offers(["b"])]).continues).toEqual(["a", "b"]);
    const q = h.make();
    expect(await q.drain()).toBe(1);
    expect(h.state.sent).toEqual(["b"]);
    expect(h.state.restarts).toEqual([]);
    await tick(h, q, 3 * HELD_RECHECK_MS);
    // Asked once per recheck, not on every drain.
    expect(h.state.restarts).toEqual(["a", "a", "a"]);
    expect(h.state.sent).toEqual(["b"]);
    expect(q.waiting).toEqual(["a"]);
    h.state.held.clear();
    await tick(h, q, HELD_RECHECK_MS);
    expect(h.state.sent).toEqual(["b", "a"]);
    expect(q.waiting).toEqual([]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a held session that finished by itself is left alone", async () => {
  const h = host();
  const q = h.make();
  q.offer([{ ...offers(["a"])[0], held: true }]);
  h.state.parks.set("a", { owed: false, why: "turn finished" });
  await tick(h, q, HELD_RECHECK_MS);
  expect(h.state.restarts).toEqual([]);
  expect(q.waiting).toEqual([]);
});

test("a session asked for by name goes out next, whether it already waits or is new", async () => {
  const h = host();
  const q = h.make();
  q.offer(offers(["a", "b", "c"]));
  expect(q.offer(offers(["c"]), { first: true })).toMatchObject({ queued: 0, already: 1 });
  expect(q.waiting).toEqual(["c", "a", "b"]);
  expect(q.offer(offers(["d"]), { first: true })).toMatchObject({ queued: 1, continues: ["d"] });
  // An automatic check naming a waiting session leaves the order alone.
  q.offer(offers(["b"]));
  expect(q.waiting).toEqual(["d", "c", "a", "b"]);
  await tick(h, q, 4 * RESUME_BURST_SPACING_MS + 4 * SWITCH_DRAIN_INTERVAL_MS);
  expect(h.state.sent).toEqual(["d", "c", "a", "b"]);
});

test("a session waiting for its continue is not marked completed; once it left the queue it is", async () => {
  const { functionBlock } = await import("./test-helpers/sourceRegion.js");
  const source = fs.readFileSync(new URL("./daemon.ts", import.meta.url), "utf8");
  const code = new Bun.Transpiler({ loader: "ts" }).transformSync(functionBlock(source, "markDeadSessionCompleted").text);
  const completed: string[] = [];
  const mark = new Function("waitingForRestart", "log", "logConvexFailure", "sendAgentStatus", "forgetStatusFile", `${code}; return markDeadSessionCompleted;`)(
    waitingForRestart, () => {}, () => {}, () => {}, () => {},
  );
  const sync = { markSessionCompleted: async (id: string) => { completed.push(id); } };
  const q = host().make();
  q.start();
  try {
    q.offer(offers(["a"]));
    mark(sync, "a", "s-a", "stale");
    mark(sync, "b", "s-b", "stale");
    expect(completed).toEqual(["b"]);
    await q.drain();
    mark(sync, "a", "s-a", "stale");
    expect(completed).toEqual(["b", "a"]);
  } finally {
    q.stop();
  }
  // The watchdog's sweep skips it before it would revive it, too.
  const sweep = source.slice(source.indexOf("await stationHandsFirstForRevive(await readAgentStatusFiles()"));
  expect(sweep.indexOf("waitingForRestart().includes(convId)")).toBeGreaterThan(0);
  expect(sweep.indexOf("waitingForRestart().includes(convId)")).toBeLessThan(sweep.indexOf("reviveMidWorkSession("));
});

// The daemon's reader for a switched session (daemon.ts switchParkOf), run on real transcripts.
test("a switched session is owed a continue on a limit banner or an open turn, and nothing once it answered", async () => {
  const { readFileSync } = await import("node:fs");
  const { functionBlock } = await import("./test-helpers/sourceRegion.js");
  const { tailTurnFinished, readFileTailSync } = await import("./daemon.js");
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
    const parkOf = new Function("fs", "newestSessionFile", "findSessionFile", "readFileTailSync", "tailTurnFinished", "buildReverseConversationCache", "readConversationCache", `${code}; return switchParkOf;`)(
      // The disk answers for one session the index has not met yet, as just after a daemon start.
      fs, (id: string) => (id === "unindexed" ? { path: path.join(dir, "banner.jsonl") } : null), (id: string) => (transcripts[id] ? { path: path.join(dir, `${id}.jsonl`) } : null), readFileTailSync, tailTurnFinished, () => ({}), () => ({}),
    ) as (conv: string, session?: string) => SwitchPark;
    expect(parkOf("c1", "banner")).toMatchObject({ owed: true });
    expect(parkOf("c2", "dialog")).toMatchObject({ owed: true });
    expect(parkOf("c3", "answered")).toEqual({ owed: false, why: "turn finished" });
    expect(parkOf("c5", "unindexed")).toMatchObject({ owed: true });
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
