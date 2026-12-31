// A station's processes never outlive it: not past its timeout, not past a
// cancel, not past its runner (stationProcs.ts).
import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pollUntil } from "../test-helpers/pollUntil.js";
import { isolateCodecastDir, type IsolatedCodecastDir } from "../test-helpers/codecastDir.js";
import { checkoutGone, executeCommand, liveLines, reportedOutcome, silentBoundMs } from "./commandStation";
import { parseWorkflowSource } from "./parser";
import { runWorkflow } from "./runner";
import { KILL_IF_SAME, bootTimeMs, reapDeadRunnerStations, stationRecordDir } from "./stationProcs";
import { snapshotProcessTable } from "../processTable.js";
import type { WorkflowNode } from "./types";

let home: IsolatedCodecastDir;
let tmp = "";
beforeAll(() => { home = isolateCodecastDir(); });
afterAll(() => home.restore());

const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
// A station process left after its runner ended, as /proc has it: state (Z is a
// zombie nobody reaped), parent, group and command, so a red run names its cause.
const survivors = (pids: number[]) => pids.filter(alive).map((pid) => {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf-8");
    const [state, ppid, pgid] = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    const cmd = fs.readFileSync(`/proc/${pid}/cmdline`, "utf-8").replace(/\0/g, " ").trim().slice(0, 60);
    return `${pid} state=${state} ppid=${ppid} pgid=${pgid} ${cmd}`;
  } catch {
    return `${pid} (no /proc entry)`;
  }
}).join("; ");
const pidsIn = (file: string) => (fs.existsSync(file) ? fs.readFileSync(file, "utf-8").trim().split("\n").filter(Boolean).map(Number) : []);
const strays: number[] = [];
// The production grace between TERM and KILL is 10 s; these cases need only see the KILL come.
const graceMs = 500;
afterEach(() => {
  for (const pid of strays.splice(0)) { try { process.kill(pid, "SIGKILL"); } catch {} }
  if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
  tmp = "";
});

// The script that leaked on Acme's machines, in small: a child that ignores
// TERM, a `set -m` job (a group of its own, as proof-tree.sh runs its command)
// and a setsid grandchild that ignores TERM; the last two hold the station's
// output pipe, so `close` never fires while they live. All four pids land in `pids`.
function nastyStation(id: string, extra: Partial<WorkflowNode> = {}): { node: WorkflowNode; pids: string; started: () => number[] } {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "station-procs-"));
  const pids = path.join(tmp, "pids");
  const inner = path.join(tmp, "nasty.sh");
  fs.writeFileSync(inner, [
    `echo $$ >> ${pids}`,
    `( trap '' TERM; while :; do sleep 1; done ) & echo $! >> ${pids}`,
    `set -m`,
    `( trap '' TERM; exec sleep 600 ) & echo $! >> ${pids}`,
    `set +m`,
    `perl -MPOSIX -e 'POSIX::setsid(); $SIG{TERM}="IGNORE"; sleep 600' & echo $! >> ${pids}`,
    `echo started`,
    `wait`,
  ].join("\n"));
  const node = { id, label: id, type: "command", script: `bash ${inner}`, timeout: 600, ...extra } as WorkflowNode;
  const started = () => { const p = pidsIn(pids); strays.push(...p.filter((x) => !strays.includes(x))); return p; };
  return { node, pids, started };
}

describe("a station that will not end on its own", () => {
  test("is gone entirely after its timeout, setsid and TERM-ignoring children included, and the run moves on", async () => {
    const { node, started } = nastyStation("slow", { timeout: 2 });
    const ctx: Record<string, string> = {};
    expect(await executeCommand(node, ctx, tmp, { graceMs })).toBe("failure");
    expect(ctx["slow.exit_code"]).toBe("124");
    expect(ctx["slow.output"]).toContain("timed out after 2s");
    expect(started()).toHaveLength(4);
    await pollUntil(() => !started().some(alive), "every station process ending", { ms: 15_000 });
  }, 60_000);

  test("is gone entirely once its run ends on the server, long before its timeout", async () => {
    const { node, started } = nastyStation("cancelled");
    const ctx: Record<string, string> = {};
    const t0 = Date.now();
    const ended = async () => started().length === 4;
    expect(await executeCommand(node, ctx, tmp, { ended, everyMs: 100, graceMs })).toBe("failure");
    expect(Date.now() - t0).toBeLessThan(120_000);
    expect(ctx["cancelled.output"]).toContain("stopped: the run ended");
    expect(["143", "137"]).toContain(ctx["cancelled.exit_code"]);
    await pollUntil(() => !started().some(alive), "every station process ending", { ms: 15_000 });
  }, 60_000);
});

describe("a station whose runner goes", () => {
  const runnerScript = (node: WorkflowNode) => {
    const file = path.join(tmp, "runner.ts");
    fs.writeFileSync(file, [
      `import { stopRunOnSignals } from ${JSON.stringify(path.join(import.meta.dir, "runner.ts"))};`,
      `import { executeCommand } from ${JSON.stringify(path.join(import.meta.dir, "commandStation.ts"))};`,
      `stopRunOnSignals({} as any);`,
      `await executeCommand(${JSON.stringify(node)} as any, {}, ${JSON.stringify(tmp)}, { graceMs: ${graceMs}, everyMs: 200 });`,
    ].join("\n"));
    return Bun.spawn([process.execPath, file], { cwd: tmp, stdout: "ignore", stderr: "ignore", env: { ...process.env } });
  };

  test("ends with a runner stopped by SIGTERM, TERM-ignoring and setsid processes included", async () => {
    const { node, started } = nastyStation("poll");
    const runner = runnerScript(node);
    await pollUntil(() => started().length === 4, "the station's processes starting", { ms: 15_000 });
    runner.kill("SIGTERM");
    expect(await runner.exited).toBe(143);
    await pollUntil(() => !started().some(alive), "every station process ending", { ms: 30_000 }).catch((err) => {
      throw new Error(`${err.message}; still there: ${survivors(started()) || "none"}`);
    });
    expect(fs.existsSync(path.join(stationRecordDir(), `${runner.pid}.json`))).toBe(false);
  }, 60_000);

  test("leaves a pid alone once it names another process, and KILLs it while it is the same one, whatever group it moved to", async () => {
    // A helper the runner read just before its own setsid(): its group changed, it did not (CI, Nov 25).
    const proc = Bun.spawn(["perl", "-MPOSIX", "-e", `$SIG{USR1} = sub { POSIX::setsid() }; sleep 1 while 1`], { stdout: "ignore", stderr: "ignore" });
    strays.push(proc.pid);
    await new Promise((r) => setTimeout(r, 1_100));
    const row = snapshotProcessTable().find((p) => p.pid === proc.pid)!;
    expect(row.pgid).not.toBe(proc.pid);
    process.kill(proc.pid, "SIGUSR1");
    await pollUntil(() => snapshotProcessTable().find((p) => p.pid === proc.pid)?.pgid === proc.pid, "the process moving to a group of its own", { ms: 5_000 });
    const killIfSame = (identity: string) => Bun.spawnSync(["sh", "-c", KILL_IF_SAME, "sh", "0", String(proc.pid), identity], { env: { ...process.env, LANG: "C", LC_ALL: "C" } });
    killIfSame("Thu Jan 1 00:00:00 1970");
    expect(alive(proc.pid)).toBe(true);
    killIfSame(row.startedAt!);
    expect(await proc.exited).toBe(137);
  });

  test("ends at the next station any runner starts when its runner was SIGKILLed", async () => {
    const { node, started } = nastyStation("killed");
    const runner = runnerScript(node);
    const recorded = () => { try { return JSON.parse(fs.readFileSync(path.join(stationRecordDir(), `${runner.pid}.json`), "utf-8")).groups[0].procs.map((p: { pid: number }) => p.pid); } catch { return []; } };
    await pollUntil(() => started().length === 4 && started().every((pid) => recorded().includes(pid)), "the station starting and its record naming its processes", { ms: 15_000 });
    runner.kill("SIGKILL");
    await runner.exited;
    expect(started().filter(alive)).toHaveLength(4);
    expect(await reapDeadRunnerStations(undefined, graceMs)).toHaveLength(1);
    await pollUntil(() => !started().some(alive), "every station process ending", { ms: 30_000 });
    expect(fs.existsSync(path.join(stationRecordDir(), `${runner.pid}.json`))).toBe(false);
  }, 60_000);

  test("ends what it recorded after the station's own script has exited, its group left with no leader", async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "station-procs-"));
    const pids = path.join(tmp, "pids");
    const node = { id: "orphaned", type: "command", script: `( trap '' TERM; exec sleep 600 ) & echo $! > ${pids}; sleep 3`, timeout: 600 } as WorkflowNode;
    const runner = runnerScript(node);
    const record = () => { try { return JSON.parse(fs.readFileSync(path.join(stationRecordDir(), `${runner.pid}.json`), "utf-8")).groups[0]; } catch { return null; } };
    await pollUntil(() => pidsIn(pids).length === 1 && !!record()?.procs.some((p: { pid: number }) => p.pid === pidsIn(pids)[0]), "the job starting and its record naming it", { ms: 15_000 });
    const [job] = pidsIn(pids);
    strays.push(job);
    const group: number = record().pgid;
    runner.kill("SIGKILL");
    await runner.exited;
    await pollUntil(() => !alive(group), "the station's script exiting", { ms: 15_000 });
    expect(alive(job)).toBe(true);
    expect(await reapDeadRunnerStations(undefined, graceMs)).toEqual([group]);
    await pollUntil(() => !alive(job), "the job ending", { ms: 15_000 });
  }, 60_000);
});

describe("a dead runner's record", () => {
  const deadPid = async () => { const p = Bun.spawn(["true"]); await p.exited; return p.pid; };
  const writeRecord = (runner: number, written: number, groups: unknown[]) => {
    fs.mkdirSync(stationRecordDir(), { recursive: true });
    const file = path.join(stationRecordDir(), `${runner}.json`);
    fs.writeFileSync(file, JSON.stringify({ runner, written, groups }));
    return file;
  };
  const rowOf = (pid: number) => snapshotProcessTable().find((p) => p.pid === pid);

  test("is dropped unread when it was written before this boot, though it names a live process", async () => {
    const proc = Bun.spawn(["perl", "-MPOSIX", "-e", "POSIX::setsid(); sleep 600"], { stdout: "ignore", stderr: "ignore" });
    strays.push(proc.pid);
    await pollUntil(() => rowOf(proc.pid)?.pgid === proc.pid, "the process leading a group of its own", { ms: 5_000 });
    const row = rowOf(proc.pid)!;
    const file = writeRecord(await deadPid(), bootTimeMs()! - 60_000, [{ pgid: row.pgid, at: 0, procs: [{ pid: row.pid, pgid: row.pgid, start: row.startedAt }] }]);
    expect(await reapDeadRunnerStations(undefined, graceMs)).toEqual([]);
    expect(fs.existsSync(file)).toBe(false);
    expect(alive(proc.pid)).toBe(true);
  });

  test("leaves alone a leaderless group of another program that took a recorded group id", async () => {
    // Another program's group whose leader exited, as crash handlers leave them: its id is all a stale record shares with it.
    const out = Bun.spawnSync(["perl", "-MPOSIX", "-e", `POSIX::setsid(); my $c = fork(); if (!$c) { open STDOUT, ">/dev/null"; open STDERR, ">/dev/null"; exec "sleep", "600" } print "$c\n"; exit 0`]);
    const member = Number(String(out.stdout).trim());
    strays.push(member);
    await pollUntil(() => { const r = rowOf(member); return !!r && r.pgid !== undefined && !alive(r.pgid); }, "a group whose leader has exited", { ms: 5_000 });
    const group = rowOf(member)!.pgid!;
    // The station that once had this id, as its runner recorded it before dying.
    const file = writeRecord(await deadPid(), Date.now(), [{ pgid: group, at: Date.now(), procs: [{ pid: group, pgid: group, start: "Thu Jan 1 00:00:00 1970" }] }]);
    expect(await reapDeadRunnerStations(undefined, graceMs)).toEqual([]);
    expect(fs.existsSync(file)).toBe(false);
    // The reap returns once every end it started has run its grace.
    expect(alive(member)).toBe(true);
  });
});

describe("a station that ends on its own", () => {
  test("takes the background jobs it left in its group with it", async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "station-procs-"));
    const pids = path.join(tmp, "pids");
    const node = { id: "leaves", type: "command", script: `sleep 600 >/dev/null 2>&1 & echo $! > ${pids}; echo done` } as WorkflowNode;
    const ctx: Record<string, string> = {};
    expect(await executeCommand(node, ctx, tmp, { graceMs })).toBe("success");
    strays.push(...pidsIn(pids));
    expect(ctx["leaves.output"]).toBe("done");
    await pollUntil(() => !pidsIn(pids).some(alive), "the left job ending", { ms: 15_000 });
  }, 30_000);

  test("is flagged when it prints nothing past its bound, and not cut off", async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "station-procs-"));
    const node = { id: "quiet", type: "command", script: "sleep 2; exit 3", silent: 1 } as WorkflowNode;
    const ctx: Record<string, string> = {};
    expect(await executeCommand(node, ctx, tmp, { everyMs: 100 })).toBe("failure");
    expect(ctx["quiet.exit_code"]).toBe("3");
    expect(ctx["quiet.output"]).toContain("printed nothing for");
  }, 30_000);

  test("that parks has no silence bound unless it names one, and one it names still notes", async () => {
    // A park waits on something outside it and prints at its verdict: Go live waits up to a week on a deploy.
    expect(silentBoundMs({ id: "wait", type: "command", parks: true } as WorkflowNode)).toBe(0);
    expect(silentBoundMs({ id: "check", type: "command" } as WorkflowNode)).toBe(1_800_000);
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "station-procs-"));
    const node = { id: "parked", type: "command", script: "sleep 3; echo ok", parks: true, silent: 1 } as WorkflowNode;
    const told: string[] = [];
    expect(await executeCommand(node, {}, tmp, { silent: (note) => told.push(note) })).toBe("success");
    expect(told).toHaveLength(1);
  }, 30_000);

  test("a climb station that streams its runs keeps the default bound", () => {
    const climb = parseWorkflowSource(fs.readFileSync(path.join(import.meta.dir, "templates", "climb.cast"), "utf-8"));
    for (const id of ["gauge", "screen"]) expect([id, silentBoundMs(climb.nodes.get(id)!)]).toEqual([id, 1_800_000]);
  });

  test("the shipped stations quiet by design (waits, holds, gates) are never flagged", () => {
    const templates = path.join(import.meta.dir, "templates");
    const station = (file: string, id: string) => parseWorkflowSource(fs.readFileSync(path.join(templates, file), "utf-8")).nodes.get(id)!;
    for (const [file, id] of [["deploy.cast", "wait"], ["climb.cast", "hold"], ["climb.cast", "guard"], ["climb.cast", "confirm"], ["line.cast", "ship"], ["ship.cast", "ship"]]) {
      expect([file, id, silentBoundMs(station(file, id))]).toEqual([file, id, 0]);
    }
  });

  test("that goes quiet is told while it still runs, and a success keeps the note beside its output, not in it", async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "station-procs-"));
    const done = path.join(tmp, "done");
    const node = { id: "slowok", type: "command", script: `sleep 4; touch ${done}; echo ok`, silent: 1 } as WorkflowNode;
    const told: Array<{ note: string; running: boolean }> = [];
    const ctx: Record<string, string> = {};
    // No everyMs: a bound under the 30 s tick is checked as often as it asks.
    expect(await executeCommand(node, ctx, tmp, { silent: (note) => told.push({ note, running: !fs.existsSync(done) }) })).toBe("success");
    expect(told).toHaveLength(1);
    expect(told[0].note).toMatch(/^slowok has printed nothing for \d+s; still running/);
    expect(told[0].running).toBe(true);
    expect(ctx["slowok.output"]).toBe("ok");
    expect(ctx["slowok.notes"]).toContain("printed nothing for");
  }, 30_000);
});

// Polish round 6 M1: Local CI still red after the session's turn on it goes on to the PR, and its record read ✓ success.
describe("a station that declares it carried on", () => {
  test("routes as a success and records carried; the next visit that declares nothing records success", async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "station-outcome-"));
    const ctx: Record<string, string> = {};
    const carried = { id: "lc", type: "command", script: 'echo "still red"; echo carried > "$CAST_STATION_OUTCOME"' } as WorkflowNode;
    expect(await executeCommand(carried, ctx, tmp)).toBe("success");
    expect(reportedOutcome("lc", ctx, "success")).toBe("carried");
    expect(ctx["lc.output"]).toBe("still red");
    const plain = { ...carried, script: "echo green" } as WorkflowNode;
    expect(await executeCommand(plain, ctx, tmp)).toBe("success");
    expect(reportedOutcome("lc", ctx, "success")).toBe("success");
    // A failure is a failure, whatever it declared.
    const red = { ...carried, script: 'echo carried > "$CAST_STATION_OUTCOME"; exit 1' } as WorkflowNode;
    expect(await executeCommand(red, ctx, tmp)).toBe("failure");
    expect(reportedOutcome("lc", ctx, "failure")).toBe("failure");
  }, 30_000);
});

describe("a station whose checkout is gone", () => {
  test("fails saying so, not with the spawn's bare ENOENT", async () => {
    // ct-104746: a session's worktree removed under the run it started read as `posix_spawn 'bash'` ENOENT.
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "station-checkout-"));
    const checkout = path.join(tmp, "session-tree");
    const ctx: Record<string, string> = {};
    const node = { id: "lint", label: "Lint", type: "command", script: "echo linted" } as WorkflowNode;
    expect(await executeCommand(node, ctx, checkout)).toBe("failure");
    expect(ctx["lint.output"]).toBe(`the run's checkout ${checkout} no longer exists, so Lint could not run in it`);
    // The failure edge's station reads it as `$last_error` (line-deploy's Returned passes it as `--note`).
    expect(ctx["last_error"]).toBe(ctx["lint.output"]);
    fs.mkdirSync(checkout);
    expect(checkoutGone(checkout)).toBeNull();
    expect(await executeCommand(node, ctx, checkout)).toBe("success");
    expect(ctx["lint.output"]).toBe("linted");
  }, 30_000);
});

// ct-111694: Union's Merge waits in line for the lease, writing its place to stderr as it moves, and exits 10 when its
// wait runs out. The runner's log showed none of those lines until the command exited, so the live place never showed.
describe("a station that says where it stands on stderr while it waits", () => {
  test("has each line in the runner's log as it comes, before it exits, and not again after", async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "station-stderr-"));
    const moved = path.join(tmp, "moved"), done = path.join(tmp, "done");
    const node = { id: "land__merge", label: "Merge", type: "command", timeout: 60, script: [
      `echo "waiting for the lease on example-repo: 55th in line (0m)" >&2`,
      `while [ ! -f ${moved} ]; do sleep 0.05; done`,
      `printf "waiting for the lease on example-repo: 15th in line (60m)\\n" >&2`,
      `while [ ! -f ${done} ]; do sleep 0.05; done`,
      `exit 10`,
    ].join("\n") } as WorkflowNode;
    const logged: string[] = [];
    const log = spyOn(console, "log").mockImplementation((...a: unknown[]) => { logged.push(a.map(String).join(" ")); });
    try {
      const ctx: Record<string, string> = {};
      const ran = executeCommand(node, ctx, tmp);
      const line = (place: string, mins: number) => `waiting for the lease on example-repo: ${place} in line (${mins}m)`;
      const lines = (place: string, mins: number) => logged.filter((l) => l.replace(/\x1b\[[0-9;]*m/g, "") === line(place, mins)).length;
      const said = (place: string) => lines(place, place === "55th" ? 0 : 60) > 0;
      await pollUntil(() => said("55th"), "the first place in the log while the station waits", { ms: 10_000 });
      expect(said("15th")).toBe(false);
      fs.writeFileSync(moved, "");
      await pollUntil(() => said("15th"), "the moved place in the log while the station still waits", { ms: 10_000 });
      expect(ctx["land__merge.exit_code"]).toBeUndefined();
      fs.writeFileSync(done, "");
      expect(await ran).toBe("failure");
      expect(ctx["land__merge.exit_code"]).toBe("10");
      expect(ctx["land__merge.output"]).toContain("15th in line (60m)");
      expect([lines("55th", 0), lines("15th", 60)]).toEqual([1, 1]);
    } finally {
      log.mockRestore();
      // A red run lets the script go, so no station outlives the test.
      for (const f of [moved, done]) fs.writeFileSync(f, "");
    }
  }, 30_000);

  test("stops at its cap and leaves the rest for the end, and shows a last line with no newline", () => {
    const shown: string[] = [];
    const live = liveLines((l) => shown.push(l), 40);
    live.push("15th in line\r\n14th in");
    live.push(" line\n13th");
    live.end();
    expect(shown).toEqual(["15th in line", "14th in line", "13th"]);
    expect(live.whole).toBe(true);
    const capped = liveLines((l) => shown.push(l), 40);
    shown.length = 0;
    capped.push("a".repeat(30) + "\n" + "b".repeat(30) + "\n" + "c\n");
    capped.end();
    expect(shown).toEqual(["a".repeat(30), "(more on stderr; shown when the station ends)"]);
    expect(capped.whole).toBe(false);
  });
});

// A fanout runs its branches at once (runner.ts executeFanout), so two command branches' live lines interleave.
describe("a fanout's command branches printing on stderr at once", () => {
  test("say whose each live line is", async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "station-branches-"));
    const g = parseWorkflowSource(`digraph g {
      start [shape=Mdiamond]
      checks [shape=component]
      ci [label="CI", shape=parallelogram, script="echo 'CI: 9 of 14 jobs' >&2"]
      lint [label="Lint", shape=parallelogram, script="echo 'linted 40 files' >&2"]
      read [shape=tripleoctagon]
      exit [shape=Msquare]
      start -> checks
      checks -> ci
      checks -> lint
      ci -> read
      lint -> read
      read -> exit
    }`);
    const logged: string[] = [];
    const log = spyOn(console, "log").mockImplementation((...a: unknown[]) => { logged.push(a.map(String).join(" ").replace(/\x1b\[[0-9;]*m/g, "")); });
    try {
      expect(await runWorkflow(g, { cwd: tmp })).toBe("completed");
    } finally {
      log.mockRestore();
    }
    expect(logged).toContain("[CI] CI: 9 of 14 jobs");
    expect(logged).toContain("[Lint] linted 40 files");
  }, 30_000);
});

test("a [line.commands] entry that names $run_ref gets the run's change, else its task, and never swallows the flag after it", async () => {
  const { runRefVars } = await import("./runChange");
  const command = { "line.commands.prove": `printf '[%s]' --task $run_ref --dir $run_dir` };
  const said = async (run: { changeId?: string; taskId?: string }) => {
    const ctx: Record<string, string> = { ...command, run_dir: "/r", ...runRefVars(run, {}, tmp) };
    await executeCommand({ id: "prove", label: "Prove", type: "command", script: `eval "$line.commands.prove"` } as WorkflowNode, ctx, tmp, {});
    return ctx["prove.output"].trim();
  };
  expect(await said({ changeId: "chg-7" })).toBe("[--task][chg-7][--dir][/r]");
  expect(await said({ changeId: "chg-7", taskId: "ct-9" })).toBe("[--task][chg-7][--dir][/r]");
  expect(await said({ taskId: "ct-9" })).toBe("[--task][ct-9][--dir][/r]");
});
