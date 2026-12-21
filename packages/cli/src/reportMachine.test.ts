// The daemon's resource report (systemResources reportMachine): it carries the
// typecheck asks waiting here, keeps the ranks an accepted answer hands back
// for the queue to serve by (checkCapacity ranks.json), and still reports to a
// server from before waiting asks existed.
import { afterEach, beforeEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import type { MachineResourceSnapshot } from "@codecast/shared/contracts";
import { isolateCodecastDir, type IsolatedCodecastDir } from "./test-helpers/codecastDir.js";
import { queueDir, ranksPath, readRanks, writeRanks } from "./checkCapacity.js";
import { reportMachine } from "./systemResources.js";
import { SyncService } from "./syncService.js";

let isolation: IsolatedCodecastDir;
beforeEach(() => { isolation = isolateCodecastDir("cast-report-machine-"); });
afterEach(() => isolation.restore());

const machine = (): MachineResourceSnapshot => ({
  version: 1, deviceId: "mac", platform: "darwin", collectionDurationMs: 1, limitations: [], processes: [], groups: [], omittedProcessCount: 0,
  sample: { at: Date.now(), memoryTotal: 1, memoryAvailable: 1, memoryAvailableIsEstimate: true, load1: 0, logicalCpus: 1, pressure: "normal", governor: "calm" },
});
const sync = (answer: (snapshot: MachineResourceSnapshot) => unknown) => {
  const sent: MachineResourceSnapshot[] = [];
  const s = Object.create(SyncService.prototype) as SyncService;
  (s as any).mutate = async (_name: string, args: { snapshot: MachineResourceSnapshot }) => {
    sent.push(structuredClone(args.snapshot));
    return answer(args.snapshot);
  };
  return { s, sent };
};
const ask = (project: string, at: number, conversation?: string) => {
  fs.mkdirSync(queueDir(), { recursive: true });
  fs.writeFileSync(`${queueDir()}/${project}.json`, JSON.stringify({ pid: process.pid, root: "/tree", project, at, ...(conversation ? { conversation } : {}) }));
};

test("the report carries the waiting asks in served order, and an accepted answer's ranks become the queue's", async () => {
  ask("cli", 1, "convA");
  ask("web", 2, "convB");
  writeRanks({ convB: 1 });
  const { s, sent } = sync(() => ({ accepted: true, ranks: { convA: 1, convB: 2 } }));
  await reportMachine(s, machine());
  expect(sent[0].waitingJobs).toEqual([
    { kind: "typecheck", project: "web", conversationId: "convB", at: 2 },
    { kind: "typecheck", project: "cli", conversationId: "convA", at: 1 },
  ]);
  expect(Object.fromEntries(readRanks()!)).toEqual({ convA: 1, convB: 2 });
});

test("an accepted answer with no ranks (the feature off, an older server) clears them; a throttled one leaves them", async () => {
  writeRanks({ convA: 1 });
  await reportMachine(sync(() => ({ accepted: false, background_sessions: [] })).s, machine());
  expect(readRanks()).not.toBeNull();
  const { s, sent } = sync(() => ({ accepted: true, background_sessions: [] }));
  await reportMachine(s, machine());
  expect(fs.existsSync(ranksPath())).toBe(false);
  // Nothing waiting: the field stays off the report.
  expect("waitingJobs" in sent[0]).toBe(false);
});

test("a server from before waiting asks (and the governor) still takes the report, without them", async () => {
  ask("cli", 1);
  const { s, sent } = sync((snap) => {
    if (snap.waitingJobs) throw new Error("Object contains extra field `waitingJobs` that is not in the validator.");
    if (snap.sample.governor) throw new Error("Object contains extra field `governor` that is not in the validator.");
    return { accepted: true };
  });
  expect(await reportMachine(s, machine())).toEqual({ accepted: true });
  expect(sent.at(-1)!.waitingJobs).toBeUndefined();
  expect(sent.at(-1)!.sample.governor).toBeUndefined();
});
