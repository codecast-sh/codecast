// Every deletion codecast makes among its records (logs, `cast run` folders, session files, browser session folders,
// pictures, CI homes, test values) asks recordHold.ts first, or is listed here with why it may go on a held machine.
//
// When this fails on your code: delete the file through dropRecordFile, or ask mayDelete before you do. List the line
// only when what it deletes is no record: a socket, a lock, a pid file, a download, the working area of a run that is
// going on, or something a person or agent asked to have deleted.

import { expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { codeLines } from "../test-helpers/sourceRegion.js";

const SRC = path.resolve(import.meta.dir, "..");

const DELETES = /\b(?:rmSync|rmdirSync|unlinkSync|ftruncateSync|truncateSync|rmTree)\(|\bpromises\.(?:rm|rmdir|unlink|truncate)\(|\brm -r?f\b|"rm", "-rf"|update-ref.*-d\b/;
/** The question itself, on the line. */
const ASKS = /\bmayDelete\(|\bdropRecordFile(?:Async)?\(|!keep\b|!held\(\)/;

/** Folders and files whose every deletion counts. */
const AREAS = ["logRotation.ts", "supervision.ts", "statusSpool.ts", "envCases.ts", "daemon.ts", "run", "claudeSdk", "computer", "ciRun", "browser/engineReap.ts"];

/** `file` → [text on the line, how many such lines, why]. */
const LISTED: Record<string, Array<[string, number, string]>> = {
  "supervision.ts": [
    ['rm -f "\\$copy"', 1, "a copy of a log that did not finish; the log itself is whole"],
    ['rm -f "\\$WEDGED_FILE"', 2, "a flag the watchdog sets and clears"],
    ['rm -rf "\\$WORK"', 7, "the folder of a download"],
  ],
  "envCases.ts": [["const cleanup = ", 1, "the run's own values, at its end"]],
  "daemon.ts": [
    ["fs.rmSync(dest,", 1, "a folder this call made and could not finish"],
    ["LOG_QUEUE_FILE", 1, "lines waiting to be sent, read back into memory"],
    ["hookPortFile", 1, "the port of a daemon that is gone"],
    ["heldClaimsFile", 1, "a list of what this process holds, now empty"],
    ["loginUrlPath()", 2, "a sign-in address that is used up"],
    ["mintUrlPath()", 3, "a sign-in address that is used up"],
    ["tmpFile", 2, "text on its way into a terminal"],
    ["fs.rmSync(file, { force: true });", 1, "a picture kept in another format"],
    ["scriptPath", 1, "a hook script this call wrote and takes back"],
    ["CRASH_FILE", 1, "a counter set back to nothing"],
    ["VERSION_FILE", 1, "which version runs, gone as it stops"],
    ["BUILD_FILE", 2, "which build runs, gone as it stops"],
    ["fs.rmSync(out,", 1, "a folder this call made"],
    ["await fs.promises.unlink(filePath);", 1, "status line stamps: sweepStatusLineStamps asks before it starts"],
  ],
  "run/client.ts": [
    ["fs.rmSync(tmp,", 3, "outputs being fetched; the host keeps them"],
    ["fs.rmSync(tgz,", 1, "outputs being fetched; the host keeps them"],
    ["fs.rmSync(lock,", 2, "a lock"],
    ["update-ref -d", 1, "only on a host with no never-touch list"],
  ],
  "run/hostRunner.ts": [
    ["if (age > 5000) fs.rmSync(dir", 1, "a lock"],
    ["try { return fn(); } finally", 1, "a lock"],
    ["age > 10_000)) fs.rmSync(dir", 1, "a lock"],
    ["try { return await fn(); } finally", 1, "a lock"],
    ["try { fs.rmSync(dir", 1, "rmTree itself; its callers are counted"],
    ["update-ref\", \"-d\", ref]", 1, "gc, which returned before this on a held host"],
    ["rmTree(path.join(depsRoot, k))", 1, "gc, which returned before this on a held host"],
    [".install.log", 1, "gc, which returned before this on a held host"],
    ["path.join(pendingDir, f)", 1, "gc, which returned before this on a held host"],
    ["leaseFile(id)", 1, "the lease of a run that is over"],
    ['"sudo", ["-n", "rm", "-rf"', 1, "rmTree itself; its callers are counted"],
    ["full !== process.argv[1]", 1, "the loop over old runners is empty on a held host"],
    ["rmTree(bare)", 2, "a broken mirror of origin, cloned again"],
    ["fs.rmSync(alternates", 1, "a pointer to objects now copied"],
    ["else rmTree(dir)", 1, "a held host set the folder aside on the line before"],
    ["      fs.rmSync(dir, { recursive: true, force: true });", 1, "the folder this submit made a moment ago, refused"],
  ],
  "run/runnerSlots.ts": [
    ["const drop = ", 1, "a dependency tree whose install did not finish"],
    ["findNodeModules(slot)", 1, "the working area of runs"],
    ["fs.rmSync(target", 2, "the working area of runs"],
    ["fs.rmSync(slot", 1, "the working area of runs"],
    ["rmTree(", 4, "the working area of runs"],
  ],
  "run/records.ts": [
    ["fs.rmSync(recordFile(r.id)", 1, "pruneRecords asks before it starts"],
    ["fs.rmSync(path.join(runsDir(), r.id)", 1, "pruneRecords asks before it starts"],
  ],
  "run/transport.ts": [['rm -f "$R.$$"', 1, "a program that did not arrive whole"]],
  "claudeSdk/client.ts": [["fs.rmSync(paths.plist", 1, "a job file launchd has read"]],
  "claudeSdk/host.ts": [
    ["fs.rmSync(paths.socket", 2, "a socket"],
    ["fs.rmSync(paths.plist", 1, "a job file launchd has read"],
  ],
  "computer/client.ts": [
    ["fs.rmSync(socketDir", 4, "a socket's folder"],
    ["fs.rmSync(tokenPath", 1, "a token that opens a socket"],
    ["fs.rmSync(dir,", 1, "a socket's folder"],
  ],
  "computer/helperApp.ts": [
    ["fs.rmSync(target", 1, "the installed helper, replaced"],
    ["fs.rmSync(tarPath", 1, "a download"],
  ],
  "computer/instance.ts": [["instancePath()", 1, "which helper runs"]],
  "computer/permissions.ts": [["fs.rmSync(tempDir", 1, "a folder this call made"]],
  "computer/remoteServe.ts": [["fs.rmSync(file", 1, "which helper runs"]],
  "computer/screenshotFile.ts": [["SCREENSHOT_TTL_MS) fs.rmSync(file", 1, "sweepScreenshots asks before it starts"]],
  "ciRun/cache.ts": [["e.lastModified < week", 1, "a cache, made again on a miss"]],
  "ciRun/command.ts": [
    ["for (const stale of", 1, "a results folder the caller named, used again"],
    ["not_triggered", 1, "a results folder with no results"],
    ["rmSync(jobFile", 1, "the hand-over to the runner"],
  ],
  "ciRun/executor.ts": [
    ["rmSync(this.home", 1, "the working area of runs"],
    ["rmSync(envFile", 1, "a job's secrets, as it ends"],
    ['rm -rf -- "$d"', 1, "the working area of runs"],
    ["rmSync(workDir", 1, "the working area of runs"],
    ["rmSync(this.state", 1, "the working area of runs"],
    ["rmSync(tmp", 2, "a tool being unpacked"],
    ['"rm", "-rf"', 1, "a run's own HOME at its end; sweepStaleHomes, the other caller, asks"],
    ['exec rm -rf -- "$2"', 1, "reapWhenGone asks before it starts"],
  ],
  "ciRun/host.ts": [
    ["rmSync(file, ", 1, "a lock"],
    ["rmSync(got.file", 1, "a lock"],
    ["rmSync(f, { force: true });", 2, "which host to pass over for a while"],
  ],
  "ciRun/run.ts": [
    ['rm -rf "$CHECKOUT_PATH"', 1, "a job's checkout, as actions/checkout does"],
    ["rm -rf \"$__k\"", 1, "a job's key, as it ends"],
    ["rmSync(scratch", 2, "a run's own scratch folder at its end"],
  ],
  "browser/engineReap.ts": [
    ["sock|pid|port|lock", 1, "what the browser's helper needed to run"],
    ["        fs.rmSync(dir, { recursive: true, force: true });", 1, "copies already asked about as they were listed"],
  ],
};

const isSource = (f: string) => f.endsWith(".ts") && !/\.test(?:util)?\.ts$/.test(f) && !/(?:^|\/)(?:testing|fixtures|__fixtures__)\//.test(f);
const files = AREAS.flatMap((a) => a.endsWith(".ts") ? [a] : (fs.readdirSync(path.join(SRC, a), { recursive: true }) as string[]).filter(isSource).map((f) => `${a}/${f}`)).sort();
const deletions = (file: string) => codeLines(fs.readFileSync(path.join(SRC, file), "utf-8")).filter(({ line }) => DELETES.test(line) && !ASKS.test(line));

test("every deletion among the records asks, or is listed with why", () => {
  const unlisted: string[] = [];
  const counts = new Map<string, number>();
  for (const file of files) {
    for (const { line, n } of deletions(file)) {
      const row = LISTED[file]?.find(([text]) => line.includes(text));
      if (row) counts.set(`${file}: ${row[0]}`, (counts.get(`${file}: ${row[0]}`) ?? 0) + 1);
      else unlisted.push(`${file}:${n}: ${line.trim()}`);
    }
  }
  expect(unlisted).toEqual([]);
  // A second line like a listed one is a new deletion, and a row with none left is stale.
  const wrong = Object.entries(LISTED).flatMap(([file, rows]) => rows.map(([text, want]) => ({ row: `${file}: ${text}`, want, found: counts.get(`${file}: ${text}`) ?? 0 }))).filter((r) => r.want !== r.found);
  expect(wrong).toEqual([]);
});

test("the clean-ups that ask once still ask before their first deletion", () => {
  for (const [file, fn] of [["daemon.ts", "sweepStatusLineStamps"], ["run/records.ts", "pruneRecords"], ["computer/screenshotFile.ts", "sweepScreenshots"], ["ciRun/executor.ts", "sweepStaleHomes"], ["ciRun/executor.ts", "reapWhenGone"]] as const) {
    const src = fs.readFileSync(path.join(SRC, file), "utf-8");
    const from = src.indexOf(`function ${fn}(`);
    const body = src.slice(from, src.indexOf("\n}\n", from));
    const asks = body.search(/\bmayDelete\b/);
    expect([file, fn, from > 0, asks > 0 && asks < (body.search(DELETES) + 1 || body.length)]).toEqual([file, fn, true, true]);
  }
});

test("a test that runs a sweep of the shared temp folder has a temp folder of its own", () => {
  const sweeps = /\bwithCaseFile\(|\breapEngineOrphans\(|new LocalExecutor\([^,()]*\)/;
  const tests = (fs.readdirSync(SRC, { recursive: true }) as string[]).filter((f) => f.endsWith(".test.ts") && f !== path.relative(SRC, import.meta.path));
  const shared = tests.filter((f) => { const s = fs.readFileSync(path.join(SRC, f), "utf-8"); return sweeps.test(s) && !s.includes("ownTempFolder()"); });
  expect(shared).toEqual([]);
});
