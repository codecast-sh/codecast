/**
 * The mark of a check that only waits (ct-116989): taking it stops the check, and one that has started cannot be
 * taken. The asks run in processes of their own, on the real queue.
 */
import { afterEach, beforeEach, expect, test, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { checkHome, listQueue } from "./check.js";
import { checkElsewhere, type ElsewhereDeps } from "./checkElsewhere.js";
import { QueueMark } from "./stationQueue.js";
import { isolateCodecastDir, type IsolatedCodecastDir } from "./test-helpers/codecastDir.js";
import { pollUntil } from "./test-helpers/pollUntil.js";
import { takeQueued } from "./workflow/queuedStop.js";

let isolation: IsolatedCodecastDir;
let dir: string;
let file: string;
const running: Array<{ kill: (signal?: number) => void }> = [];
beforeEach(() => {
  isolation = isolateCodecastDir("station-queue-");
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "station-queue-files-"));
  file = path.join(dir, "mark");
  fs.mkdirSync(checkHome(), { recursive: true });
});
afterEach(() => {
  for (const p of running.splice(0)) p.kill(9);
  isolation.restore();
  fs.rmSync(dir, { recursive: true, force: true });
});
const there = () => fs.existsSync(file);

test("the mark is there only while all of the check waits", () => {
  const m = new QueueMark(file);
  const leave = m.wait();
  expect(there()).toBe(true);
  const worked = m.work()!;
  expect(there()).toBe(false);
  worked();
  worked();
  expect(there()).toBe(true);
  expect([leave(), there(), leave()]).toEqual([true, false, true]);
  // Started before it queued: a host has the other half of the ask.
  const host = m.work()!;
  const again = m.wait();
  expect(there()).toBe(false);
  expect(again()).toBe(true);
  host();
  expect(there()).toBe(false);
});

test("once taken, nothing of the check may start, and the mark does not come back", () => {
  const m = new QueueMark(file);
  const leave = m.wait();
  expect(takeQueued(file)).toEqual({ what: "typecheck", passed: [] });
  expect(takeQueued(file)).toBeNull();
  expect(leave()).toBe(false);
  expect(m.work()).toBeNull();
  m.wait();
  expect(there()).toBe(false);
});

test("a pass left running keeps the mark away for the rest of the ask, and the mark names what had passed", () => {
  const m = new QueueMark(file);
  m.pass("cli");
  m.pass("web");
  const leave = m.wait();
  expect(fs.readFileSync(file, "utf-8")).toBe("typecheck\ncli web\n");
  leave();
  m.leftRunning(["convex"]);
  m.wait();
  expect([there(), [...m.onHost]]).toEqual([false, ["convex"]]);
});

test("a check nobody gave a mark starts as ever", () => {
  const m = new QueueMark(undefined);
  expect(m.wait()()).toBe(true);
  expect(m.work()).not.toBeNull();
});

/** One ask for `project` on a machine with one watcher slot; its watcher stays mid-pass until the ask's process ends. */
function ask(project: string, mark?: string) {
  const script = path.join(dir, `${project}.ts`);
  const from = (f: string) => JSON.stringify(path.join(import.meta.dir, f));
  fs.writeFileSync(script, `
    import * as fs from "node:fs";
    import { startWhenSlotFrees, watchDir, watcherIdentity, writeWatchState } from ${from("check.ts")};
    watcherIdentity.matches = () => true;
    const start = (root, target) => {
      fs.writeFileSync(${JSON.stringify(path.join(dir, `${project}.started`))}, String(fs.existsSync(${JSON.stringify(file)})));
      writeWatchState(watchDir(root, target.name), { pid: process.pid, project: target.name, tsconfig: "x", root, startedAt: Date.now(), inProgress: true, askedAt: Date.now() });
    };
    await startWhenSlotFrees({ name: ${JSON.stringify(project)}, tsconfig: "x" }, "/tree", { start, note: () => {}, kill: () => {}, maxWatchers: 1, deadline: Date.now() + 90_000, queueWaitMs: 90_000 })
      .catch((err) => { console.log(err.kind + ": " + err.message); process.exit(3); });
    await Bun.sleep(90_000);
  `);
  const p = Bun.spawn([process.execPath, script], { stdout: "pipe", stderr: "inherit", env: { ...process.env, CAST_CHECK_COLD_BUILDS: "16", CAST_QUEUE_MARK: mark ?? "" } });
  running.push(p);
  return p;
}
const started = (project: string) => fs.existsSync(path.join(dir, `${project}.started`));

test("an ask in the machine's queue holds the mark until its watcher starts, and one whose mark was taken never starts", async () => {
  const first = ask("first");
  await pollUntil(() => started("first"), "the first watcher", { ms: 40_000 });
  const second = ask("second", file);
  await pollUntil(there, "the queued ask's mark", { ms: 40_000 });
  expect(listQueue().map((t) => t.project)).toEqual(["second"]);
  expect(takeQueued(file)).toEqual({ what: "typecheck", passed: [] });
  // The slot frees after the mark was taken: the ask reaches its turn and does not start.
  first.kill(9);
  expect(await second.exited).toBe(3);
  expect(await new Response(second.stdout).text()).toContain("busy: the second typecheck was stopped while it was queued");
  expect(started("second")).toBe(false);
  expect(listQueue()).toEqual([]);
  // One whose mark nobody took starts, with its mark gone by then.
  const third = ask("third", file);
  await pollUntil(() => started("third"), "the third watcher", { ms: 40_000 });
  expect(fs.readFileSync(path.join(dir, "third.started"), "utf-8")).toBe("false");
  third.kill(9);
}, 120_000);

test("a stopped ask leaves the queue with its process, and its program keeps its age there for the next round", async () => {
  ask("first");
  await pollUntil(() => started("first"), "the first watcher", { ms: 40_000 });
  const second = ask("second", file);
  await pollUntil(there, "the queued ask's mark", { ms: 40_000 });
  const at = listQueue()[0]!.at;
  // As the runner stops a station: TERM, then KILL, since a TERM that lands as the ask lets go of a lock is lost (lockFile.ts).
  second.kill(15);
  const kill = setTimeout(() => second.kill(9), 1_000);
  await second.exited;
  clearTimeout(kill);
  expect(listQueue()).toEqual([]);
  ask("second");
  await pollUntil(() => listQueue().length === 1, "the next ask in the queue", { ms: 40_000 });
  expect(listQueue()[0]!.at).toBe(at);
}, 120_000);

test("a check a host runs is work: the mark is away for as long as it takes, and stays away when its pass outlived the wait", async () => {
  for (const [code, after, left] of [[0, true, []], [124, false, []], [75, false, ["web"]], [75, true, ["cli"]]] as Array<[number, boolean, string[]]>) {
    const mark = new QueueMark(file);
    const leave = mark.wait();
    expect(there()).toBe(true);
    let during = true;
    const deps: ElsewhereDeps = {
      mark,
      hosts: async () => [{ id: "i-a", info: { host: "h", cpus: 4, memAvailGb: 60, memTotalGb: 64, diskFreeGb: 80, load1: 0, active: 0, queued: 0, slots: 2 } }],
      refusal: () => null, adopt: async () => ({}), note: () => {}, retire: async () => {},
      run: async () => { during = there(); return { code, left }; },
    };
    expect((await checkElsewhere(["web"], 8, deps)).exit).toBe(code === 0 ? 0 : 2);
    expect([during, there()]).toEqual([false, after]);
    // What the host passed is named to whoever stops the rest.
    if (after) expect(takeQueued(file)!.passed).toEqual(code === 0 ? ["web"] : []);
    leave();
  }
});

test("the mark appears whole: it is never there before its words are", () => {
  const seen: string[] = [];
  const write = fs.writeFileSync;
  const spy = spyOn(fs, "writeFileSync").mockImplementation(((to: any, ...rest: any[]) => { seen.push(String(to)); (write as any)(to, ...rest); }) as any);
  try { new QueueMark(file).wait(); } finally { spy.mockRestore(); }
  expect(seen).toEqual([`${file}.new`]);
  expect(fs.readFileSync(file, "utf-8")).toBe("typecheck\n\n");
  expect(fs.existsSync(`${file}.new`)).toBe(false);
});
