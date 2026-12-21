/**
 * A watcher the kernel kills mid-pass (ct-112182): the ask ends as the
 * machine's (no-room, exit 2, "Not checked here"), with the host's numbers,
 * rather than 70, which told the asker to ask again and rebuild the same
 * multi-GB program on the same short machine.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawn, type ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { isolateCodecastDir, type IsolatedCodecastDir } from "./test-helpers/codecastDir.js";
import { machineMemoryProbe, recordPeak } from "./watcherMemory.js";
import { CheckFailure, deathKind, isMemoryDeath, summarize } from "./checkOutcome.js";
import { memoryDeath } from "./repoNeed.js";
import { evalCondition } from "./workflow/condition.js";
import { checkProject, COLD_BUILDS_ENV, logPath, watchDir, watcherIdentity, withRoomNow, writeWatchState } from "./check.js";

const GB = 2 ** 30;
const margin = 2 * GB;
const root = "/tree";
let isolation: IsolatedCodecastDir;
let child: ChildProcess | null = null;
const realIdentity = watcherIdentity.matches;
const realMemory = machineMemoryProbe.read;
const realPlatform = machineMemoryProbe.platform;
const realTotal = machineMemoryProbe.totalBytes;
const realColdBuilds = process.env[COLD_BUILDS_ENV];
beforeEach(() => {
  process.env[COLD_BUILDS_ENV] = "16";
  isolation = isolateCodecastDir("cast-check-memdeath-");
  machineMemoryProbe.platform = "linux";
  // The 7.6 GB machine the kill line names, so the margin admission keeps free is the 2 GB floor on any host.
  machineMemoryProbe.totalBytes = () => 7.63 * GB;
  machineMemoryProbe.read = () => ({ availableBytes: margin + 3 * GB, swapUsedBytes: 0, swapTotalBytes: 0 });
});
afterEach(() => {
  child?.kill("SIGKILL");
  child = null;
  isolation.restore();
  watcherIdentity.matches = realIdentity;
  machineMemoryProbe.read = realMemory;
  machineMemoryProbe.platform = realPlatform;
  machineMemoryProbe.totalBytes = realTotal;
  if (realColdBuilds === undefined) delete process.env[COLD_BUILDS_ENV];
  else process.env[COLD_BUILDS_ENV] = realColdBuilds;
});

// The line the watcher logs when its tsc dies of SIGKILL with the kernel's OOM counter moved (check.ts, runWatcher).
const killedLine = memoryDeath({ what: "the cli typecheck (tsc)", killed: true, oomBefore: 1, oomAfter: 2, totalBytes: 7.63 * GB, freeBytes: 0.3 * GB })!;

const checkCast = fs.readFileSync(path.join(import.meta.dir, "workflow/templates/check.cast"), "utf-8");
const route = (exit: number) => ["failed", "unjudged"].filter((to) => evalCondition(new RegExp(`verify -> ${to} \\[condition="([^"]+)"\\]`).exec(checkCast)![1]!, { outcome: "failure", "verify.exit_code": String(exit), "line.commands.check": "cast ws check" }));

describe("a watcher the kernel kills mid-pass", () => {
  test("its asker ends as the machine's, exit 2, with the host's numbers and the size it died at; nothing is started again", async () => {
    // A live watcher on its first pass, as codecast-browser's cli watchers were when the kernel took them.
    child = spawn("sleep", ["60"], { stdio: "ignore" });
    const pid = child.pid!;
    watcherIdentity.matches = (command, p) => p === pid || realIdentity(command, p);
    const dir = watchDir(root, "cli");
    writeWatchState(dir, { pid, project: "cli", tsconfig: "x", root, startedAt: Date.now(), inProgress: true, askedAt: Date.now() });
    fs.writeFileSync(logPath(dir), `watcher ${pid} started (${new Date().toISOString()})\n`);
    let starts = 0;
    const ask = checkProject({ name: "cli", tsconfig: "x" }, root, { budgetMs: 60_000, queueWaitMs: 1_500, start: () => { starts++; }, note: () => {} }).catch((e) => e);
    setTimeout(() => {
      // What the watcher does on its tsc's SIGKILL: the reason line, and a peak that starts the learning over.
      process.kill(pid, "SIGKILL");
      fs.appendFileSync(logPath(dir), `tsc exited (SIGKILL); its last lines:\n${killedLine}\n`);
      recordPeak(root, "cli", { at: Date.now(), bytes: 5 * GB, outcome: "oom", root });
    }, 300);
    const err = (await ask) as CheckFailure;
    expect(err).toBeInstanceOf(CheckFailure);
    expect(err.kind).toBe("no-room");
    expect(err.message).toContain("the cli typecheck watcher died: the cli typecheck (tsc) was killed by the kernel's out-of-memory killer: this machine has 7.6 GB of memory, 0.3 GB free now");
    expect(err.message).toMatch(/; now with every watcher stopped this machine could give a new one 3\.0 GB \(.* available, .* held by watchers, 2\.0 GB kept free\) and the cli typecheck needs 5\.0 GB \(what it reached when memory last killed it\)$/);
    const { exit, hint } = summarize([{ project: "cli", failure: err }]);
    expect(exit).toBe(2);
    expect(hint).toMatch(/^this machine could not check cli, so the change has no verdict here/);
    expect(route(exit)).toEqual(["unjudged"]);
    expect(starts).toBe(0);

    // Asked again at once, it waits for memory to hold 5 GB and refuses rather than rebuild into the same kill.
    const again = (await checkProject({ name: "cli", tsconfig: "x" }, root, { budgetMs: 60_000, queueWaitMs: 1_500, start: () => { starts++; }, note: () => {} }).catch((e) => e)) as CheckFailure;
    expect(again.kind).toBe("no-room");
    expect(starts).toBe(0);
    // The asker gives a killed watcher DEAD_GRACE_MS (5 s) before calling it dead.
  }, 30_000);

  test("a bun check run killed by memory is the machine's too, and on a Mac the watcher's own line stands alone", () => {
    const bunKilled = memoryDeath({ what: "the web typecheck (bun check)", killed: true, oomBefore: undefined, oomAfter: undefined })!;
    expect(deathKind(killedLine)).toBe("no-room");
    expect(deathKind(bunKilled)).toBe("no-room");
    expect(isMemoryDeath(bunKilled)).toBe(true);
    expect(isMemoryDeath("tsc exited (code 1)")).toBe(false);
    machineMemoryProbe.platform = "darwin";
    const mac = new CheckFailure(`the cli typecheck watcher died: ${killedLine}`, "no-room");
    expect(withRoomNow(mac, root, "cli")).toBe(mac);
    expect(summarize([{ project: "cli", failure: mac }]).exit).toBe(2);
  });

  test("a death that is not memory's still asks again, as before", () => {
    expect(summarize([{ project: "cli", failure: new CheckFailure("the cli typecheck watcher died: tsc exited (code 1)", "died") }]).exit).toBe(70);
    expect(route(70)).toEqual(["failed"]);
  });
});
