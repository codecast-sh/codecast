/**
 * Asks that need a new watcher, in processes of their own, against a capacity.lock that other starts keep busy or that
 * cannot be created. A landing ended on it: one watcher start after another on a loaded host kept the lock past the one
 * 60 s wait an ask gave it, and the ask failed as a broken tool (70) minutes before its queue deadline (ct-116828).
 */

import { afterEach, beforeEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { checkHome, listQueue, queueDir, watchDir, writeRanks } from "./check.js";
import { CheckFailure, summarize, type FailureKind } from "./checkOutcome.js";
import { REFUSED_HERE } from "./checkElsewhere.js";
import { EXIT_BUSY, EXIT_INFRA } from "./infraExit.js";
import { isolateCodecastDir, type IsolatedCodecastDir } from "./test-helpers/codecastDir.js";
import { pollUntil } from "./test-helpers/pollUntil.js";

let isolation: IsolatedCodecastDir;
let scripts: string;
const running: Array<{ kill: (signal?: number) => void }> = [];
beforeEach(() => {
  isolation = isolateCodecastDir("check-capacity-lock-");
  scripts = fs.mkdtempSync(path.join(os.tmpdir(), "capacity-lock-scripts-"));
  fs.mkdirSync(checkHome(), { recursive: true });
});
afterEach(() => {
  for (const p of running.splice(0)) p.kill(9);
  fs.chmodSync(checkHome(), 0o755);
  isolation.restore();
  fs.rmSync(scripts, { recursive: true, force: true });
});

const from = (file: string) => JSON.stringify(path.join(import.meta.dir, file));
const startsLog = () => path.join(scripts, "starts");
/** Each start in order: its project, and how many watchers it saw live. */
const starts = () => (fs.existsSync(startsLog()) ? fs.readFileSync(startsLog(), "utf-8").trim().split("\n") : []);
const capacityLock = () => path.join(checkHome(), "capacity.lock");

/** A process that holds capacity.lock for `holdMs`, as a slow watcher start does, and has it when this resolves. */
async function slowHolder(holdMs: number) {
  const script = path.join(scripts, "holder.ts");
  fs.writeFileSync(script, `
    import { acquireFileLock } from ${from("lockFile.ts")};
    const release = await acquireFileLock(process.argv[2]!, { describe: "cast check watcher start" });
    await Bun.sleep(Number(process.argv[3]));
    release();
  `);
  running.push(Bun.spawn([process.execPath, script, capacityLock(), String(holdMs)], { stdout: "ignore", stderr: "inherit" }));
  await pollUntil(() => fs.existsSync(capacityLock()), "the holder to take the lock", { ms: 20_000 });
}

type Ended = { started?: boolean; kind?: FailureKind; message?: string; ms: number };
/** One ask in its own process, for a machine of two watcher slots unless `o` says. Its watcher takes `upMs` to come up. */
async function ask(project: string, o: { queueWaitMs: number; capacityTryMs?: number; maxWatchers?: number; conversation?: string }, upMs = 300): Promise<Ended> {
  const script = path.join(scripts, `${project}.ts`);
  fs.writeFileSync(script, `
    import * as fs from "node:fs";
    import { listWatchers, startWhenSlotFrees, watchDir, watcherIdentity, writeWatchState } from ${from("check.ts")};
    // The stand-in watchers are this test's own pids.
    watcherIdentity.matches = () => true;
    const project = ${JSON.stringify(project)};
    const began = Date.now();
    const start = (root, target) => {
      fs.appendFileSync(${JSON.stringify(startsLog())}, project + " " + listWatchers().length + "\\n");
      setTimeout(() => writeWatchState(watchDir(root, target.name), { pid: ${process.pid}, project, tsconfig: "x", root, startedAt: Date.now(), inProgress: true, askedAt: Date.now() }), ${upMs});
    };
    const end = (r) => { console.log(JSON.stringify({ ...r, ms: Date.now() - began })); process.exit(0); };
    await startWhenSlotFrees({ name: project, tsconfig: "x" }, "/tree", { start, note: () => {}, kill: () => {}, maxWatchers: 2, deadline: Date.now() + 60_000, ...${JSON.stringify(o)} })
      .then((started) => end({ started }), (err) => end({ kind: err.kind, message: err.message }));
  `);
  const p = Bun.spawn([process.execPath, script], { stdout: "pipe", stderr: "inherit", env: { ...process.env, CAST_CHECK_COLD_BUILDS: "16" } });
  running.push(p);
  return JSON.parse(await new Response(p.stdout).text());
}
const exitOf = (e: Ended) => summarize([{ project: "convex", failure: new CheckFailure(e.message!, e.kind!) }]).exit;

test("asks behind a slow start try the lock again, and still never take more than the free slots", async () => {
  await slowHolder(4_000);
  const ended = await Promise.all(["a", "b", "c"].map((p) => ask(p, { queueWaitMs: 12_000, capacityTryMs: 500 })));
  expect(ended.filter((e) => e.started)).toHaveLength(2);
  expect(ended.filter((e) => !e.started).map((e) => e.kind)).toEqual(["busy"]);
  expect(starts().map((l) => l.split(" ")[1])).toEqual(["0", "1"]);
}, 90_000);

// Why capacity.lock is held until the watcher is up: until it writes its state file nothing counts it, and the queue's
// order alone does not keep the slot, since a better-ranked ask can come to the front meanwhile.
test("an ask that comes to the front while another's watcher is starting does not take the same slot", async () => {
  writeRanks({ first: 1 });
  const slow = ask("slow", { queueWaitMs: 20_000, maxWatchers: 1 }, 5_000);
  await pollUntil(() => starts().length === 1, "the first start", { ms: 20_000 });
  const ranked = await ask("ranked", { queueWaitMs: 7_000, capacityTryMs: 500, maxWatchers: 1, conversation: "first" });
  expect((await slow).started).toBe(true);
  expect(ranked.kind).toBe("busy");
  expect(starts()).toEqual(["slow 0"]);
}, 90_000);

test("asks that never get the lock end as a full queue does, which a deploy sends to another host", async () => {
  await slowHolder(60_000);
  const ended = await Promise.all([ask("a", { queueWaitMs: 3_000, capacityTryMs: 500 }), ask("b", { queueWaitMs: 3_000 })]);
  // Only the first in line tries for the lock, so the other names it only if it got to the front.
  expect(ended.filter((e) => /still queued after \d+s: other asks kept the lock it needs to start \(.*has held .*capacity\.lock for \d+s/.test(e.message!)).length).toBeGreaterThan(0);
  for (const e of ended) {
    expect(e.kind).toBe("busy");
    expect(exitOf(e)).toBe(EXIT_BUSY);
    expect(REFUSED_HERE.has(e.kind!)).toBe(true);
    expect(e.ms).toBeGreaterThanOrEqual(3_000);
  }
  expect(listQueue()).toEqual([]);
}, 90_000);

// Root writes anywhere, so the directory refuses nothing.
test.skipIf(process.getuid?.() === 0)("a typecheck home that cannot be written ends the ask promptly, saying so", async () => {
  fs.mkdirSync(queueDir(), { recursive: true });
  fs.mkdirSync(watchDir("/tree", "a"), { recursive: true });
  fs.chmodSync(checkHome(), 0o555);
  const e = await ask("a", { queueWaitMs: 30_000 });
  expect(e.message).toMatch(/capacity\.lock cannot be created: EACCES/);
  expect(e.kind).toBe("infra");
  expect(exitOf(e)).toBe(EXIT_INFRA);
  expect(e.ms).toBeLessThan(15_000);
}, 60_000);
