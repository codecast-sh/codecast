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

const DELETES = /\b(?:rmSync|rmdirSync|unlinkSync|ftruncateSync|truncateSync|rmTree)\(|\bpromises\.(?:rm|rmdir|unlink|truncate)\(|\bfsp\.(?:rm|rmdir|unlink|truncate)\(|\brm -r?f\b|"rm", "-rf"|update-ref.*-d\b|"session", "delete"/;
/** The question itself, on the line. */
const ASKS = /\bmayDelete\(|\bdropRecordFile(?:Async)?\(|!keep\b|!held\(\)/;

/** Folders and files whose every deletion counts. A log opened with "w" is one too, and its file is here for it. */
const AREAS = ["logRotation.ts", "supervision.ts", "statusSpool.ts", "envCases.ts", "daemon.ts", "run", "claudeSdk", "computer", "ciRun", "browser/engineReap.ts",
  "imsg/service.ts", "tempFiles.ts", "triggerRunFiles.ts", "tmux.ts", "lineDeployRunner.ts", "workflow/runResume.ts", "taskContextHook.ts", "workspace/dev.ts", "agents/runtime.ts", "browser/instance.ts", "sim/record.ts",
  "agentReviewsHost.ts", "momentsHost.ts", "land/levelConflicts.ts", "cloud/placementProgress.ts", "checkBun.ts",
  "temporaryLocalFiles.ts", "temporaryOpencode.ts", "temporaryCleanup.ts"];

/** A clean-up by age, size or number names one of these on the deletion's line or the two above it. */
const BY_AGE = /mtimeMs|KEEP|TTL|RETENTION|LIMIT|\bslice\(/;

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
    ["loginFlowMetaPath()", 1, "which sign-in waits in the pane, as another takes the pane over"],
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
    ["renameSync(f, path.join(aside", 1, "clearResults asks first, and moves them aside on a held host"],
    ["rmSync(f, { force: true });", 2, "which host to pass over for a while"],
  ],
  "ciRun/run.ts": [
    ['rm -rf "$CHECKOUT_PATH"', 1, "a job's checkout, as actions/checkout does"],
    ["rm -rf \"$__k\"", 1, "a job's key, as it ends"],
    ["rmSync(scratch", 2, "a run's own scratch folder at its end"],
  ],
  "tempFiles.ts": [["fs.rmSync(file, { force: true, recursive: true });", 1, "sweepTempDir asks before it starts, and for each entry on the line before"]],
  "tmux.ts": [
    ["ocketPath, { force: true })", 4, "a socket"],
    ["plan.plistPath", 1, "a job file launchd has read"],
  ],
  "workflow/runResume.ts": [["process.pid) fs.unlinkSync(file)", 2, "a pid file"]],
  "workspace/dev.ts": [["devStateDir(checkout), `${name}.json`", 1, "which dev server runs"]],
  "imsg/service.ts": [["messagesServiceStatePath()", 1, "which service runs"]],
  "agents/runtime.ts": [
    ["if (existsSync(path)) rmSync(path)", 1, "a file the caller names"],
    ["recursive, force: recursive", 1, "a folder the caller names"],
    ["promptFile", 1, "text on its way into an agent"],
  ],
  "browser/instance.ts": [
    ["statePath()", 1, "which browser runs"],
    ["path.join(userDataDir, name)", 1, "a browser's own lock"],
  ],
  "sim/record.ts": [
    ["statePath(udid)", 2, "which recording runs"],
    ["fs.rmSync(tmp", 1, "a copy that did not finish"],
  ],
  "momentsHost.ts": [["fs.rmSync(file", 1, "pruneHostMoments asks before it starts"]],
  "land/levelConflicts.ts": [
    ["statSync(f).mtimeMs < cutoff", 1, "pruneStale asks before it starts"],
    ["if (walk(dir))", 1, "pruneStale asks before it starts"],
    ["mergeDir(gitDir)", 2, "merge files of a checkout that is level again"],
    ["level-conflicts.json", 1, "merge files of a checkout that is level again"],
    ["fs.rmSync(out", 1, "a merge file being made"],
    ["fs.rmSync(tmp", 1, "a folder this call made"],
  ],
  "cloud/placementProgress.ts": [["fs.rmSync(path.join(dir, old.f)", 1, "savePlacementTimings asks on the way"]],
  "checkBun.ts": [["RESULT_KEEP_MS) fs.rmSync(old", 1, "writeBunResult asks on the way"]],
  "temporaryLocalFiles.ts": [["fs.unlinkSync(file);", 1, "removeFile asks first and again right before this"]],
  "temporaryOpencode.ts": [['"session", "delete", id', 1, "deleteOpencodeSession asks first and again right before this"]],
  "browser/engineReap.ts": [
    ["sock|pid|port|lock", 1, "what the browser's helper needed to run"],
    ["        fs.rmSync(dir, { recursive: true, force: true });", 1, "copies already asked about as they were listed"],
  ],
};

/** The same, for clean-ups by age, size or number anywhere else in the CLI. */
const LISTED_BY_AGE: typeof LISTED = {
  "browser/cloudHost.ts": [["LOCK_STALE_MS", 1, "a lock"]],
  "climb/base.ts": [["path.dirname(index)", 1, "a folder this call made"]],
  "cloud/hostTools.ts": [
    ['rm -rf "$tmp"', 2, "a download"],
    ['rm -rf "$HOME/.local/node-', 1, "an installed tool, replaced"],
  ],
  "cloud/syncRequests.ts": [["fs.rmSync(tmp", 1, "a folder this call made"]],
  "codexThreadHome.ts": [["STALE_PART_MS", 1, "a copy that did not finish"]],
  "deviceTokenHeal.ts": [["fs.rmSync(lock", 1, "a lock"]],
  "hosts/providers/namespaceProvision.ts": [["RUN_LIMIT_FILES", 1, "a setting"]],
  "imsg/run.ts": [["KEEP_MS", 1, "an empty file per sent message, no content"]],
  "land/attribute.ts": [["CACHE_KEEP_MS", 1, "a cache, made again on a miss"]],
  "lineTry.ts": [["promptFile", 1, "text on its way into an agent"]],
  "lockFile.ts": [["ticket", 1, "a place in a lock's queue"]],
  "remote/recordsCounts.ts": [["fs.rmSync(sending()", 1, "three counts the server has taken, no content"]],
  "secrets/inject.ts": [["LEGACY_TEMP_MS", 1, "credentials"]],
  "sessionTransfer.ts": [["STALE_STAGING_MS", 1, "a copy that did not finish"]],
  "spawnParents.ts": [["KEEP_MS", 1, "who started a session, no content"]],
  "stableContext.ts": [["maxAge", 1, "a cache, made again on a miss"]],
  "treeSnapshot.ts": [["STALE_INDEX_LOCK_MS", 1, "a lock"]],
  "workflow/mergeScratch.ts": [["fs.rmSync(claim", 1, "a claim"]],
  "workspace/portReservations.ts": [["fs.rmSync(claim", 1, "a claim"]],
};

const isSource = (f: string) => f.endsWith(".ts") && !/\.test(?:util|kit)?\.ts$/.test(f) && !/(?:^|\/)(?:testing|fixtures|__fixtures__)\//.test(f);
const files = AREAS.flatMap((a) => a.endsWith(".ts") ? [a] : (fs.readdirSync(path.join(SRC, a), { recursive: true }) as string[]).filter(isSource).map((f) => `${a}/${f}`)).sort();
const deletions = (file: string) => codeLines(fs.readFileSync(path.join(SRC, file), "utf-8")).filter(({ line }) => DELETES.test(line) && !ASKS.test(line));

function expectListed(found: Array<[string, Array<{ line: string; n: number }>]>, listed: typeof LISTED): void {
  const unlisted: string[] = [];
  const counts = new Map<string, number>();
  for (const [file, lines] of found) {
    for (const { line, n } of lines) {
      const row = listed[file]?.find(([text]) => line.includes(text));
      if (row) counts.set(`${file}: ${row[0]}`, (counts.get(`${file}: ${row[0]}`) ?? 0) + 1);
      else unlisted.push(`${file}:${n}: ${line.trim()}`);
    }
  }
  expect(unlisted).toEqual([]);
  // A second line like a listed one is a new deletion, and a row with none left is stale.
  const wrong = Object.entries(listed).flatMap(([file, rows]) => rows.map(([text, want]) => ({ row: `${file}: ${text}`, want, found: counts.get(`${file}: ${text}`) ?? 0 }))).filter((r) => r.want !== r.found);
  expect(wrong).toEqual([]);
}

test("every deletion among the records asks, or is listed with why", () => {
  expectListed(files.map((f) => [f, deletions(f)]), LISTED);
});

test("a clean-up by age, size or number anywhere else asks, or is listed with why", () => {
  const rest = (fs.readdirSync(SRC, { recursive: true }) as string[]).filter((f) => isSource(f) && !/^(?:bench|test-helpers)\//.test(f) && !files.includes(f)).sort();
  expectListed(rest.map((file) => {
    const lines = codeLines(fs.readFileSync(path.join(SRC, file), "utf-8"));
    return [file, lines.filter(({ line }, i) => DELETES.test(line) && !ASKS.test(line) && lines.slice(Math.max(0, i - 2), i + 1).some((l) => BY_AGE.test(l.line)))];
  }), LISTED_BY_AGE);
});

/** Logs started empty with nothing to set aside: `file` → why. */
const NEW_LOGS: Record<string, string> = {
  "interactiveJob.ts": "in a folder this call made",
  "run/runnerSlots.ts": "the output of installing dependencies again, in the working area of runs",
  "workspace/setup.ts": "named by its time",
};

test("a log that is started over, anywhere in the CLI, is set aside first", () => {
  const over = /\bopenSync\((?:log|logPath|logFile|LOG_FILE)\b.*"w"|\bwriteFileSync\((?:log|logPath|logFile|LOG_FILE),(?!.*flag: "a")|\bcreateWriteStream\((?:log|logPath|logFile|LOG_FILE)\b(?!.*"a")/;
  const all = (fs.readdirSync(SRC, { recursive: true }) as string[]).filter((f) => isSource(f) && !/^(?:bench|test-helpers)\//.test(f)).sort();
  const found = new Set<string>();
  for (const file of all) {
    const lines = codeLines(fs.readFileSync(path.join(SRC, file), "utf-8"));
    lines.forEach(({ line, n }, i) => {
      if (!over.test(line)) return;
      if (NEW_LOGS[file]) return void found.add(file);
      if (!lines.slice(Math.max(0, i - 3), i).some((l) => /\bdropRecordFile\(|renameSync\(log\b/.test(l.line))) throw new Error(`${file}:${n} starts a log over without setting the last one aside (startLogOver does)`);
    });
  }
  expect([...found].sort()).toEqual(Object.keys(NEW_LOGS).sort());
});

test("a station script's logs are kept before it runs again", () => {
  // Every place that runs one keeps its logs first (keepStationLogs).
  const runs = /"-c", (?:expandScriptVars\(|script\])/;
  const runners = (fs.readdirSync(SRC, { recursive: true }) as string[]).filter((f) => isSource(f) && /expandScriptVars/.test(fs.readFileSync(path.join(SRC, f), "utf-8")) && runs.test(fs.readFileSync(path.join(SRC, f), "utf-8"))).sort();
  expect(runners).toEqual(["lineReplay.ts", "workflow/commandStation.ts", "workflow/resumeFailed.ts", "workflow/runWorktree.ts"]);
  for (const f of runners) expect([f, fs.readFileSync(path.join(SRC, f), "utf-8").match(/^ +keepStationLogs\(/gm)?.length]).toEqual([f, 1]);
  // It finds a log by its name in the script, so a script may send output only to a log of the run's folder it names,
  // or to a variable the script sets to one.
  const repo = path.resolve(SRC, "../../..");
  const scripts = [path.join(SRC, "workflow/templates"), path.join(repo, ".codecast/flows")].flatMap((d) => (fs.readdirSync(d, { recursive: true }) as string[]).filter((f) => /\.(?:sh|cast)$/.test(f)).map((f) => path.join(d, f)));
  let seen = 0;
  for (const file of scripts) {
    for (const [line, target] of fs.readFileSync(file, "utf-8").replaceAll('\\"', '"').matchAll(/(?<![>&=-])>\s*"?([^\s">&;|)]*(?:\.(?:log|out)\b|(?<=[$_{])log\b)[^\s">&;|)]*)/g)) {
      seen++;
      expect([path.basename(file), line, /^\$(?:d|dir|run_dir)\/[\w.-]+\.(?:log|out)$|^\$\{scratch_log\}$/.test(target!)]).toEqual([path.basename(file), line, true]);
    }
  }
  expect(seen).toBeGreaterThan(15);
});

test("the clean-ups that ask once still ask before their first deletion", () => {
  for (const [file, fn] of [["daemon.ts", "sweepStatusLineStamps"], ["run/records.ts", "pruneRecords"], ["computer/screenshotFile.ts", "sweepScreenshots"], ["tempFiles.ts", "sweepTempDir"], ["momentsHost.ts", "pruneHostMoments"], ["land/levelConflicts.ts", "pruneStale"], ["cloud/placementProgress.ts", "savePlacementTimings"], ["checkBun.ts", "writeBunResult"], ["ciRun/executor.ts", "sweepStaleHomes"], ["ciRun/executor.ts", "reapWhenGone"], ["ciRun/host.ts", "clearResults"], ["temporaryLocalFiles.ts", "removeFile"], ["temporaryOpencode.ts", "deleteOpencodeSession"], ["temporaryCleanup.ts", "appendCleanupLog"]] as const) {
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
