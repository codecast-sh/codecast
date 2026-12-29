/**
 * `cast check` answered stale (exit 75) forever on two kinds of leftover
 * (ct-113399): a watcher built on a tree that was since replaced at the same
 * path, and the build info a watcher stopped to make room left behind, which
 * --fresh did not clear. Watchers here are stand-ins: a process named like
 * one, and states written the way a real watcher writes them.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { isolateCodecastDir, type IsolatedCodecastDir } from "./test-helpers/codecastDir.js";
import { pollUntil } from "./test-helpers/pollUntil.js";
import * as check from "./check.js";
import { buildInfoPath, checkProject, outputPath, readWatchState, watchDir, watcherIdentity, writeWatchState, type CheckProject, type WatchState } from "./check.js";
import { seedBuildInfo } from "./checkSeed.js";
import { tscFileVersion } from "./tscFileVersion.js";
import { machineMemoryProbe, readPeaks } from "./watcherMemory.js";
import { isPidAlive } from "./workspace/chrome.js";

let isolation: IsolatedCodecastDir;
const realIdentity = watcherIdentity.matches;
const realMemory = machineMemoryProbe.read;
const realTotal = machineMemoryProbe.totalBytes;
const scratch: string[] = [];
const procs: Array<ReturnType<typeof Bun.spawn>> = [];

beforeEach(() => {
  isolation = isolateCodecastDir("cast-check-stale-");
  watcherIdentity.matches = (command, pid) => pid === process.pid || realIdentity(command, pid);
  machineMemoryProbe.read = () => ({ availableBytes: 64 * 2 ** 30, swapUsedBytes: 0, swapTotalBytes: 0 });
  machineMemoryProbe.totalBytes = () => 128 * 2 ** 30;
});
afterEach(() => {
  for (const p of procs.splice(0)) p.kill(9);
  for (const d of scratch.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  isolation.restore();
  watcherIdentity.matches = realIdentity;
  machineMemoryProbe.read = realMemory;
  machineMemoryProbe.totalBytes = realTotal;
});

const project: CheckProject = { name: "app", tsconfig: "app/tsconfig.json" };

function makeTree(): string {
  const parent = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "check-stale-")));
  scratch.push(parent);
  const root = path.join(parent, "tree");
  fs.mkdirSync(path.join(root, "app"), { recursive: true });
  fs.writeFileSync(path.join(root, project.tsconfig), "{}\n");
  fs.writeFileSync(path.join(root, "app/a.ts"), "export const a = 1;\n");
  return root;
}

/** A live process that passes for a watcher, as `ps` reads it. */
async function standInWatcher(root: string): Promise<number> {
  const p = Bun.spawn(["bash", "-c", `exec -a 'codecast check-watch ${root} app x' sleep 60`]);
  procs.push(p);
  await pollUntil(() => /check-watch/.test(spawnSync("ps", ["-o", "command=", "-p", String(p.pid)], { encoding: "utf-8" }).stdout ?? ""), "the stand-in watcher to start");
  return p.pid;
}

/** The state a watcher writes as its pass finishes clean, built on the tree at `root` as it is now. */
function finishedState(root: string, pid: number): WatchState {
  const treeId = check.treeIdentity?.(root, project.tsconfig) ?? undefined;
  return { pid, project: project.name, tsconfig: project.tsconfig, root, treeId, startedAt: Date.now(), inProgress: false, finishedAt: Date.now(), firstFinishedAt: Date.now(), errors: 0 };
}

/** A start that writes a new watcher's finished pass, recording whether build info was there for it to reuse. */
function recordingStart(root: string) {
  const seen = { starts: 0, buildInfoAtStart: [] as boolean[], seeded: [] as boolean[] };
  const start = (_root: string, p: CheckProject) => {
    const dir = watchDir(root, p.name);
    seen.starts++;
    seen.seeded.push(seedBuildInfo(root, p.name) !== null);
    seen.buildInfoAtStart.push(fs.existsSync(buildInfoPath(dir)));
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(outputPath(dir), "\n");
    writeWatchState(dir, finishedState(root, process.pid));
  };
  return { seen, start };
}

describe("a tree replaced at the same path", () => {
  test("retires the watcher built on the old tree, and keeps one built on the tree that is there", async () => {
    const root = makeTree();
    const dir = watchDir(root, project.name);
    const pid = await standInWatcher(root);
    writeWatchState(dir, finishedState(root, pid));
    fs.writeFileSync(outputPath(dir), "\n");
    const { seen, start } = recordingStart(root);

    // The same tree: the running watcher answers.
    expect(await checkProject(project, root, { start, budgetMs: 10_000 })).toMatchObject({ started: false, errors: 0 });
    expect(seen.starts).toBe(0);

    // mv T T.old && cp -a T.old T: every path the same, every directory new.
    fs.renameSync(root, `${root}.old`);
    expect(spawnSync("cp", ["-a", `${root}.old`, root]).status).toBe(0);
    const notes: string[] = [];
    const r = await checkProject(project, root, { start, budgetMs: 10_000, note: (l) => notes.push(l) });
    expect(r.started).toBe(true);
    expect(seen.starts).toBe(1);
    expect(isPidAlive(pid)).toBe(false);
    expect(notes.join("\n")).toContain("replaced");
  });

  test("the watcher's own check sees the replacement, so it exits without waiting for an ask", () => {
    const root = makeTree();
    expect(typeof check.treeStillHere).toBe("function");
    const id = check.treeIdentity(root, project.tsconfig)!;
    expect(check.treeStillHere(root, project.tsconfig, id)).toBe(true);
    fs.renameSync(root, `${root}.old`);
    expect(spawnSync("cp", ["-a", `${root}.old`, root]).status).toBe(0);
    expect(check.treeStillHere(root, project.tsconfig, id)).toBe(false);
    expect(check.watcherExit({ startedAt: Date.now(), inProgress: false, askedAt: Date.now() }, check.treeStillHere(root, project.tsconfig, id))).toBe("gone");
    // A watcher from before identities were recorded is judged by its tsconfig alone, as before.
    expect(check.treeStillHere(root, project.tsconfig, undefined)).toBe(true);
    fs.rmSync(path.join(root, project.tsconfig));
    expect(check.treeStillHere(root, project.tsconfig, undefined)).toBe(false);
  });
});

function leftovers(root: string): string {
    const dir = watchDir(root, project.name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(buildInfoPath(dir), JSON.stringify({ fileNames: ["../old.ts"], fileInfos: ["0".repeat(64)] }));
    fs.writeFileSync(path.join(dir, "disk-versions.json"), "{}");
    fs.writeFileSync(outputPath(dir), "old.ts(1,1): error TS2305: Module has no exported member 'x'.\n");
    return dir;
}

/** A bin folder whose tsc finishes one clean pass, after printing the NODE_OPTIONS it was given into the pass's output. */
function fakeTsc(root: string): string {
  const bin = path.join(root, "bin");
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, "tsc"), "#!/bin/sh\necho \"$NODE_OPTIONS\"\necho 'Found 0 errors. Watching for file changes.'\nexec sleep 60\n", { mode: 0o755 });
  return bin;
}

test("a watcher runs tsc with the heap its project is given in check.toml, and its state and peaks say so", async () => {
  const root = makeTree();
  fs.mkdirSync(path.join(root, ".codecast"));
  fs.writeFileSync(path.join(root, ".codecast/check.toml"), `[projects]\napp = "${project.tsconfig}"\n[heap_gb]\napp = 12\n`);
  const bin = fakeTsc(root);
  const dir = watchDir(root, project.name);
  const w = Bun.spawn([process.execPath, "-e", `await (await import(${JSON.stringify(path.join(import.meta.dir, "check.ts"))})).runWatcher(${JSON.stringify(root)}, "app", ${JSON.stringify(project.tsconfig)})`],
    { env: { ...process.env, NODE_OPTIONS: "", PATH: `${bin}:${process.env.PATH}` }, stdout: "ignore", stderr: "ignore" });
  procs.push(w);
  await pollUntil(() => !!readWatchState(dir)?.finishedAt, "the watcher's first pass");
  expect(fs.readFileSync(outputPath(dir), "utf-8").trim()).toBe("--max-old-space-size=12288");
  expect(readWatchState(dir)!.heapMb).toBe(12288);
  expect(readPeaks(check.repoOf(root), "app").at(-1)!.heapMb).toBe(12288);
  w.kill("SIGTERM");
  await w.exited;
}, 20_000);

describe("--fresh", () => {
  test("an ask waiting on the watcher another --fresh stops follows the new one and gets its answer", async () => {
    const root = makeTree();
    const dir = watchDir(root, project.name);
    const pid = await standInWatcher(root);
    writeWatchState(dir, { ...finishedState(root, pid), inProgress: true, finishedAt: undefined, firstFinishedAt: undefined });
    const { seen, start: startNow } = recordingStart(root);
    // A real watcher takes a moment to write its state, and the waiting ask sees none meanwhile.
    const start = (r: string, p: CheckProject) => void setTimeout(() => startNow(r, p), 1_000);
    let waiting = false;
    const first = checkProject(project, root, { start, budgetMs: 15_000, onUp: () => { waiting = true; } });
    await pollUntil(() => waiting, "the first ask to wait on the watcher");
    const second = checkProject(project, root, { start, fresh: true, budgetMs: 15_000 });
    expect((await Promise.all([first, second])).map((r) => r.errors)).toEqual([0, 0]);
    expect(isPidAlive(pid)).toBe(false);
    expect(seen.starts).toBe(1);
  }, 20_000);

  test("after a watcher was stopped to make room, the next one starts without the build info it left", async () => {
    const root = makeTree();
    const dir = leftovers(root);
    // Eviction removed the state file and left everything else.
    expect(readWatchState(dir)).toBeNull();
    const { seen, start } = recordingStart(root);
    const r = await checkProject(project, root, { start, fresh: true, budgetMs: 10_000, unseenGraceMs: 1_000 });
    expect(r.started).toBe(true);
    expect(seen.buildInfoAtStart).toEqual([false]);
    expect(fs.existsSync(path.join(dir, "disk-versions.json"))).toBe(false);
  });

  test("with a watcher running, it is stopped and its successor starts without its build info", async () => {
    const root = makeTree();
    const dir = leftovers(root);
    const pid = await standInWatcher(root);
    writeWatchState(dir, finishedState(root, pid));
    const { seen, start } = recordingStart(root);
    const r = await checkProject(project, root, { start, fresh: true, budgetMs: 10_000, unseenGraceMs: 1_000 });
    expect(r.started).toBe(true);
    expect(isPidAlive(pid)).toBe(false);
    expect(seen.buildInfoAtStart).toEqual([false]);
  });

  test("a worktree's next watcher builds cold rather than seed itself again from the main checkout's pass", async () => {
    const main = makeTree();
    const git = (cwd: string, ...a: string[]) => expect(spawnSync("git", ["-C", cwd, ...a], { encoding: "utf-8" }).status).toBe(0);
    git(main, "init", "-q", "-b", "main");
    git(main, "-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "base");
    const root = path.join(path.dirname(main), "wt");
    git(main, "worktree", "add", "-q", "--detach", root);
    fs.mkdirSync(path.join(root, "app"), { recursive: true });
    fs.writeFileSync(path.join(root, project.tsconfig), "{}\n");
    leftovers(main);
    const { seen, start } = recordingStart(root);
    await checkProject(project, root, { start, fresh: true, budgetMs: 10_000, unseenGraceMs: 1_000 });
    expect(seen.seeded).toEqual([false]);
    expect(seen.buildInfoAtStart).toEqual([false]);
    // Only the one start after --fresh: later watchers seed as before.
    fs.rmSync(watchDir(root, project.name), { recursive: true, force: true });
    const [mainDir, file] = [watchDir(main, project.name), path.join(main, "app/a.ts")];
    fs.copyFileSync(file, path.join(root, "app/a.ts"));
    fs.writeFileSync(buildInfoPath(mainDir), JSON.stringify({ fileNames: [path.relative(mainDir, file)], fileInfos: [tscFileVersion(fs.readFileSync(file))] }));
    expect(seedBuildInfo(root, project.name)).toBe(main);
  });
});

describe("an ask about to answer stale", () => {
  test("without --fresh, restarts the watcher once from the files alone and answers from the new one", async () => {
    const root = makeTree();
    const dir = leftovers(root);
    const pid = await standInWatcher(root);
    // A watcher answering from build info the disk disagrees with, and tsc starting no pass to fix it.
    writeWatchState(dir, finishedState(root, pid));
    const { seen, start } = recordingStart(root);
    const notes: string[] = [];
    const r = await checkProject(project, root, { start, budgetMs: 10_000, unseenGraceMs: 300, note: (l) => notes.push(l) });
    expect(r).toMatchObject({ started: true, errors: 0 });
    expect(seen.starts).toBe(1);
    expect(seen.buildInfoAtStart).toEqual([false]);
    expect(isPidAlive(pid)).toBe(false);
    expect(notes.join("\n")).toContain("restarting it from the files alone");
  });

  test("a watcher stopped from outside logs that as its reason, but leaves an eviction's own line last", async () => {
    const root = makeTree();
    const bin = path.join(root, "bin");
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, "tsc"), "#!/bin/sh\necho 'Found 0 errors. Watching for file changes.'\nexec sleep 60\n", { mode: 0o755 });
    const dir = watchDir(root, project.name);
    for (const evicted of [false, true]) {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.mkdirSync(dir, { recursive: true });
      const log = fs.openSync(check.logPath(dir), "a");
      const w = Bun.spawn([process.execPath, "-e", `await (await import(${JSON.stringify(path.join(import.meta.dir, "check.ts"))})).runWatcher(${JSON.stringify(root)}, "app", ${JSON.stringify(project.tsconfig)})`],
        { env: { ...process.env, PATH: `${bin}:${process.env.PATH}` }, stdout: log, stderr: log });
      procs.push(w);
      // A finished pass is heard only once the watcher waits on its tsc, with its signal handlers in place.
      await pollUntil(() => { const s = readWatchState(dir); return s?.pid === w.pid && !!s.finishedAt; }, "the watcher's first pass");
      if (evicted) fs.appendFileSync(check.logPath(dir), `${check.EVICTED_LINE} (cap 1)\n`);
      w.kill("SIGTERM");
      await w.exited;
      fs.closeSync(log);
      expect(check.lastLogLine(dir)).toStartWith(evicted ? check.EVICTED_LINE : "stopped by SIGTERM from outside");
    }
  }, 20_000);

  test("a tsc that dies at once keeps its own reason, though launchd then signals the watcher as it unloads the job", async () => {
    const root = makeTree();
    const bin = path.join(root, "bin");
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, "tsc"), "#!/bin/sh\necho 'FATAL ERROR: Allocation failed - JavaScript heap out of memory' >&2\nexit 134\n", { mode: 0o755 });
    const dir = watchDir(root, project.name);
    fs.mkdirSync(dir, { recursive: true });
    const log = fs.openSync(check.logPath(dir), "a");
    // The signal launchd sends, sent here at the point it arrives: after the watcher is done, before it has exited.
    const w = Bun.spawn([process.execPath, "-e", `await (await import(${JSON.stringify(path.join(import.meta.dir, "check.ts"))})).runWatcher(${JSON.stringify(root)}, "app", ${JSON.stringify(project.tsconfig)}); process.kill(process.pid, "SIGTERM"); setInterval(() => {}, 1000)`],
      { env: { ...process.env, PATH: `${bin}:${process.env.PATH}` }, stdout: log, stderr: log });
    procs.push(w);
    await w.exited;
    fs.closeSync(log);
    expect(check.lastLogLine(dir)).toStartWith("tsc ran out of memory on app");
    expect(check.watcherDeath("app", dir, "died").kind).toBe("heap");
  }, 20_000);

  test("a watcher still stale after its restart is reported stale, and restarted only once", async () => {
    const root = makeTree();
    leftovers(root);
    // Each start leaves a watcher whose pass names a file that is not on disk: tsc cannot watch this tree.
    let starts = 0;
    const ours = new Set<number>();
    watcherIdentity.matches = (command, pid) => ours.has(pid) || realIdentity(command, pid);
    const start = (_root: string, p: CheckProject) => {
      starts++;
      const w = Bun.spawn(["sleep", "60"]);
      procs.push(w);
      ours.add(w.pid);
      leftovers(root);
      writeWatchState(watchDir(root, p.name), finishedState(root, w.pid));
    };
    const err = await checkProject(project, root, { start, budgetMs: 10_000, unseenGraceMs: 300 }).catch((e) => e);
    expect(err.kind).toBe("stale");
    expect(starts).toBe(2);
  });
});
