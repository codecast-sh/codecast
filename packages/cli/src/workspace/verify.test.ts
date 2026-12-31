/**
 * Codecast's own change flow: its Check runs line.toml's check, `cast ws
 * check`, which runs workspace.toml's [verify] command. With none, Check
 * passed having typechecked nothing (ct-112182). These read the repository's
 * real files, so the flow's Check stays a typecheck, and its exits route as
 * LP4 says: 1 is the change's, 2 is the machine's. On an exit that says no
 * machine had room yet (75, 124, or a 2 naming every machine tried) the
 * command waits and asks `cast check` again (ct-113748) until its deadline
 * inside the station's timeout, and 70 gets one more ask; either way it ends as 2, so
 * a session is never sent to fix a Check that found no error and a full
 * machine waits rather than ending the run.
 */

import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { readVerifyCommand } from "./verify.js";
import { STAY_FIRST_ENV } from "../checkCapacity.js";
import { QUEUE_HOLDER_ENV } from "../checkPlaces.js";
import { nowhereWords } from "../checkElsewhere.js";
import { evalCondition } from "../workflow/condition.js";
import { outputSummary } from "../workflow/runFailure.js";

const REPO = path.resolve(import.meta.dir, "../../../..");

// Each case runs the real script, seconds of bash: past bun's 5 s on a loaded machine.
setDefaultTimeout(20_000);
const fakeDir = fs.mkdtempSync(path.join(os.tmpdir(), "flow-check-"));
afterAll(() => fs.rmSync(fakeDir, { recursive: true, force: true }));
// A `cast` that logs each call's arguments and exits with the next code from the list. Its help names --elsewhere only
// when FAKE_CAST_ELSEWHERE is set, as a cast from before ct-112974 does not, and a help call is not an ask. An ask
// writes a line to stdout and FAKE_CAST_STDERR (when set) to stderr, then the n-th ask's own stdout and stderr when
// the case gives them (`said`). FAKE_CAST_LINES go to stderr two seconds apart, as notes come while an ask runs. An ask run with NODE_OPTIONS logs them after its arguments. The ask's number is
// arithmetic, since macOS's wc pads its count with spaces and the n-th files were never found there.
fs.writeFileSync(
  path.join(fakeDir, "cast"),
  '#!/usr/bin/env bash\nif [ "$1" = "flow" ]; then sleep "${FAKE_CAST_FLOW_SLEEP:-0}"; echo "$*" >> "$FAKE_CAST_LOG.flow"; exit "${FAKE_CAST_FLOW_EXIT:-0}"; fi\nif [ "$2" = "--help" ]; then [ -n "$FAKE_CAST_ELSEWHERE" ] && echo "  --elsewhere  check on a host with room"; exit 0; fi\necho "$*${NODE_OPTIONS:+ NODE_OPTIONS=$NODE_OPTIONS}" >> "$FAKE_CAST_LOG"\necho "asked: $*"\nn=$(($(wc -l < "$FAKE_CAST_LOG")))\n[ -n "$FAKE_CAST_SLEEP" ] && [ "$n" -ge "${FAKE_CAST_SLEEP_FROM:-1}" ] && sleep "$FAKE_CAST_SLEEP"\nif [ -n "$FAKE_CAST_LINES" ]; then while IFS= read -r l; do echo "$l" >&2; sleep 2; done <<< "$FAKE_CAST_LINES"; fi\n[ -n "$FAKE_CAST_STDERR" ] && echo "$FAKE_CAST_STDERR" >&2\n[ -f "$FAKE_CAST_EXITS.out$n" ] && cat "$FAKE_CAST_EXITS.out$n"\n[ -f "$FAKE_CAST_EXITS.err$n" ] && cat "$FAKE_CAST_EXITS.err$n" >&2\nexit "$(sed -n "${n}p" "$FAKE_CAST_EXITS")"\n',
  { mode: 0o755 },
);

let run = 0;
/** Runs the [verify] command the way `cast ws check` does (bash -c, in the worktree), with `cast check` exiting `exits` in turn. */
function verify(exits: number[], opts: { elsewhere?: boolean; stderr?: string; env?: Record<string, string>; said?: Array<{ out?: string; err?: string }> } = {}) {
  const log = path.join(fakeDir, `log-${++run}`);
  const exitsFile = path.join(fakeDir, `exits-${run}`);
  fs.writeFileSync(exitsFile, exits.join("\n") + "\n");
  (opts.said ?? []).forEach((said, i) => {
    if (said.out) fs.writeFileSync(`${exitsFile}.out${i + 1}`, said.out + "\n");
    if (said.err) fs.writeFileSync(`${exitsFile}.err${i + 1}`, said.err + "\n");
  });
  const r = spawnSync("bash", ["-c", readVerifyCommand(REPO)!], {
    cwd: REPO,
    encoding: "utf-8",
    env: { ...process.env, PATH: `${fakeDir}:${process.env.PATH}`, FAKE_CAST_LOG: log, FAKE_CAST_EXITS: exitsFile, FAKE_CAST_ELSEWHERE: opts.elsewhere ? "1" : "", FAKE_CAST_STDERR: opts.stderr ?? "", FLOW_CHECK_PAUSE_S: "0", NODE_OPTIONS: "", ...opts.env },
  });
  const asks = fs.existsSync(log) ? fs.readFileSync(log, "utf-8").trim().split("\n") : [];
  const posted = fs.existsSync(`${log}.flow`) ? fs.readFileSync(`${log}.flow`, "utf-8").trim().split("\n") : [];
  return { exit: r.status, asks, posted, stderr: r.stderr, stdout: r.stdout };
}

describe("codecast's change-flow Check", () => {
  test("line.toml's check runs the [verify] command, and that command typechecks what the change reaches", () => {
    expect(fs.readFileSync(path.join(REPO, ".codecast/line.toml"), "utf-8")).toMatch(/^check = "cast ws check"$/m);
    // A bare cast check: the programs the change reaches since its fork from origin/main.
    expect(verify([0]).asks).toEqual(["check"]);
  });

  test("its exits route as LP4 says: a type error fails the change, a machine that could not check stops as Not checked here", () => {
    const checkCast = fs.readFileSync(path.join(import.meta.dir, "../workflow/templates/check.cast"), "utf-8");
    const edge = (to: string) => new RegExp(`verify -> ${to} \\[condition="([^"]+)"\\]`).exec(checkCast)![1]!;
    const route = (exit: number) => ["passed", "failed", "unjudged"].filter((to) => evalCondition(edge(to), { outcome: exit === 0 ? "success" : "failure", "verify.exit_code": String(exit), "line.commands.check": "cast ws check" }));
    expect(route(0)).toEqual(["passed"]);
    expect(route(1)).toEqual(["failed"]);
    expect(route(2)).toEqual(["unjudged"]);
  });

  test("a verdict passes through on the first ask", () => {
    for (const code of [0, 1, 2]) {
      const r = verify([code]);
      expect({ code, exit: r.exit, asks: r.asks.length }).toEqual({ code, exit: code, asks: 1 });
    }
  });

  const tried = "cast: hint: no machine could check web: this one (its typecheck queue stayed full); i-a (all 2 run slots busy). Free memory on one of them";

  test("no room yet is no verdict: it waits and asks again until one answers", () => {
    for (const verdict of [0, 1]) {
      const r = verify([75, 124, 75, 124, verdict], { elsewhere: true });
      expect([r.exit, r.asks.length]).toEqual([verdict, 5]);
    }
    expect(verify([75, 0]).stderr).toContain("cast check exited 75 with no verdict (no room yet); asking again");
  }, 15_000);

  // ct-119430: a check that had waited 3 minutes in the queue slept a minute between asks, and the machine's one free
  // slot went to somebody else in that minute (Dec 27, 02:22:48 UTC).
  test("an ask that waited its time in the queue asks again at once, and one answered at once still pauses", () => {
    const waited = verify([75, 0], { elsewhere: true, env: { FLOW_CHECK_PAUSE_S: "3", FAKE_CAST_SLEEP: "3" } });
    expect([waited.exit, waited.asks.length]).toEqual([0, 2]);
    expect(waited.stderr).toContain("asking again in 1s");
    const quick = verify([75, 0], { elsewhere: true, env: { FLOW_CHECK_PAUSE_S: "3" } });
    expect([quick.exit, quick.asks.length]).toEqual([0, 2]);
    expect(quick.stderr).toMatch(/asking again in [23]s/);
  }, 20_000);

  test("while an ask stands first in line the run's page says so, and that its pass runs once it does", () => {
    const station = { FLOW_CHECK_STATION: "--run run_1 --node direct_typecheck --at direct_checks" };
    const slot = "to finish (1 first pass at a time on this machine)";
    const lines = [`  queued: 2 asks ahead, waiting for 1 cold build ${slot}`, `  queued: waiting for 1 cold build ${slot}; starting when one does`, "  still waiting", "  starting the evals typecheck watcher for /tree"];
    const r = verify([0], { env: { ...station, FAKE_CAST_LINES: lines.join("\n") } });
    expect(r.exit).toBe(0);
    expect(r.posted.map((l) => l.split("direct_checks ")[1])).toEqual(["First in line, waiting for the running check to finish", "Checking evals"]);
    // One that never stood first posts nothing of its own, and without a station nobody is told.
    expect(verify([0], { env: { ...station, FAKE_CAST_LINES: lines[0]! } }).posted).toEqual([]);
    expect(verify([0], { env: { FAKE_CAST_LINES: lines[1]! } }).posted).toEqual([]);
  }, 40_000);

  test("a bun check run is told of the same way: first in line for its slot, then running", () => {
    const station = { FLOW_CHECK_STATION: "--run run_1 --node direct_typecheck --at direct_checks" };
    const lines = ["  queued: waiting for 1 bun check run to finish (1 at a time on this machine); starting when one does", "  running bun check for web in /tree"];
    const r = verify([0], { env: { ...station, FAKE_CAST_LINES: lines.join("\n") } });
    expect(r.posted.map((l) => l.split("direct_checks ")[1])).toEqual(["First in line, waiting for the running check to finish", "Checking web"]);
  }, 20_000);

  test.each([
    "running bun check for web.app in /tree",
    "starting the web.app typecheck watcher for /tree",
    "waiting for the web.app typecheck pass to finish…",
    "sharing the web.app bun check another ask started on this tree",
  ])("a dotted project leaves the queue: %s", (transition) => {
    const env = { FLOW_CHECK_STATION: "--run run_1 --node direct_typecheck --at direct_checks",
      FAKE_CAST_LINES: `  queued: waiting for 1 bun check run to finish (1 at a time on this machine)\n  ${transition}` };
    expect(verify([0], { env }).posted.map((l) => l.split("direct_checks ")[1])).toEqual([
      "First in line, waiting for the running check to finish", "Checking web.app",
    ]);
  }, 20_000);

  test.each([
    ["first, short of memory", "queued: the machine has less memory free than the web bun check needs beside the runs in flight; starting when it does", "First in line, waiting for room on this machine"],
    ["behind others, short of memory", "queued: 2 asks ahead, the machine has less memory free than the web bun check needs beside the runs in flight; starting when it does", null],
    ["first, on a full machine", "queued for memory: the web typecheck needs 4.0 GB; starting when memory frees", "First in line, waiting for room on this machine"],
    ["first, with every slot taken", "queued for the 3 typecheck slots: the live watchers hold passes someone is waiting on (api)", "First in line, waiting for room on this machine"],
  ])("the place in line of a check that is %s", (_name, queued, first) => {
    const env = { FLOW_CHECK_STATION: "--run run_1 --node direct_typecheck --at direct_checks", FAKE_CAST_LINES: `  ${queued}\n  running bun check for web in /tree` };
    expect(verify([0], { env }).posted.map((l) => l.split("direct_checks ")[1])).toEqual(first ? [first, "Checking web"] : []);
  }, 20_000);

  test.each([
    ["a bun check another ask started", ["sharing the web bun check another ask started on this tree", "waiting for the web bun check to finish…"], ["Checking web"]],
    ["a watcher another ask started", ["waiting for the web typecheck pass to finish… (a first pass on a big program takes minutes)"], ["Checking web"]],
    ["one of its own after a run on an earlier tree", ["waiting for the web bun check already running on an earlier tree to finish", "running bun check for web in /tree"], ["Waiting for a check of an earlier version to finish", "Checking web"]],
  ])("a check that leaves the line for %s is told of so", (_name, after, posted) => {
    const lines = ["queued: waiting for 1 bun check run to finish (1 at a time on this machine)", ...after].map((l) => `  ${l}`);
    const env = { FLOW_CHECK_STATION: "--run run_1 --node direct_typecheck --at direct_checks", FAKE_CAST_LINES: lines.join("\n") };
    expect(verify([0], { env }).posted.map((l) => l.split("direct_checks ")[1])).toEqual(["First in line, waiting for the running check to finish", ...posted]);
  }, 30_000);

  test("a check that leaves the line here for another machine is told of there", () => {
    const station = { FLOW_CHECK_STATION: "--run run_1 --node direct_typecheck --at direct_checks" };
    const lines = ["  queued: waiting for 1 cold build to finish (1 first pass at a time on this machine)", "  [1/1] web got no answer here: its queue stayed full (3m)", "  checking web mobile on host-a (9.1 GB free), since this machine gave it no verdict"];
    const r = verify([0], { env: { ...station, FAKE_CAST_LINES: lines.join("\n") } });
    expect(r.posted.map((l) => l.split("direct_checks ")[1])).toEqual(["First in line, waiting for the running check to finish", "No answer from this machine, looking for another", "Checking web mobile on host-a"]);
  }, 30_000);

  test("a line that is slow to post holds up neither the deadline nor the end by more than its few seconds", () => {
    const env = { FLOW_CHECK_STATION: "--run run_1 --node direct_typecheck --at direct_checks", FAKE_CAST_LINES: "  queued: waiting for 1 cold build to finish\n  still waiting\n  still waiting" };
    // The ask takes 6 s and the post longer: the deadline at 3 s ends the ask, and it is no pass.
    const slow = verify([0], { env: { ...env, FLOW_CHECK_WAIT_S: "3", FAKE_CAST_FLOW_SLEEP: "8" } });
    expect([slow.exit, slow.asks.length]).toEqual([2, 1]);
    expect(slow.stderr.trim().split("\n").pop()).toContain("could not check in 0 min (1 ask, still running)");
    // One that hangs is stopped, and nothing of it lands later.
    const began = Date.now();
    const hung = verify([0], { env: { ...env, FAKE_CAST_FLOW_SLEEP: "60" } });
    expect([hung.exit, hung.posted]).toEqual([0, []]);
    expect(Date.now() - began).toBeLessThan(40_000);
  }, 90_000);

  test("its asks let the first in line stay, and it holds the place between them", () => {
    const script = fs.readFileSync(path.join(REPO, "scripts/flow-check.sh"), "utf-8");
    expect(script).toContain(`${STAY_FIRST_ENV}=1 ${QUEUE_HOLDER_ENV}=$$ cast check`);
  });

  // ct-112332: each ask named all six projects, so cast check stopped this tree's idle watchers that had passed to make
  // room for the rest, and rebuilt them on the next ask. Every project passed at some point and the hour still ran out.
  test("a project that passed stays passed: the next ask names only the projects still without a verdict", () => {
    const ok = (...ps: string[]) => ps.map((p) => `✓ ${p}: 0 errors (pass 0s old, watcher started by this call)`).join("\n");
    const left = (...ps: string[]) => `cast: unjudged: ${ps.join(" ")}`;
    const r = verify([75, 75, 0], { elsewhere: true, said: [{ out: ok("cli", "web", "convex"), err: left("mobile", "sim", "evals") }, { out: ok("mobile", "sim"), err: left("evals") }, { out: ok("evals") }] });
    expect([r.exit, r.asks]).toEqual([0, ["check --elsewhere", "check --elsewhere mobile sim evals", "check --elsewhere evals"]]);
    expect(r.stderr).toContain("flow-check: kept the passes of cli web convex; asking for mobile sim evals");
    // The loop itself: the ask has no verdict for projects that passed on an earlier ask (cast check stopped their
    // watchers to make room). They keep their passes, so Check passes without rebuilding them.
    const thrash = verify([75, 75, 75], { said: [{ out: ok("cli", "web", "convex"), err: left("mobile", "sim", "evals") }, { out: ok("mobile", "sim", "evals"), err: left("cli", "web", "convex") }] });
    expect([thrash.exit, thrash.asks.length]).toEqual([0, 2]);
    expect(thrash.stderr).toContain("every project the last ask had no verdict for passed on an earlier ask (cli web convex mobile sim evals)");
  }, 15_000);

  test("every project without a verdict is asked again, never only the ones the hint names", () => {
    const ok = (...ps: string[]) => ps.map((p) => `✓ ${p}: 0 errors`).join("\n");
    // A mixed run: mobile's wait ran out (124, the worst kind, so the hint names it alone) and evals found its queue
    // full. evals is asked again, and Check passes only once it has its own pass.
    const mixed = verify([124, 75, 0], { said: [{ out: ok("cli"), err: "cast: hint: wait, then run `cast check mobile` again\ncast: unjudged: mobile evals" }, { out: ok("mobile"), err: "cast: unjudged: evals" }, { out: ok("evals") }] });
    expect([mixed.exit, mixed.asks]).toEqual([0, ["check", "check mobile evals", "check evals"]]);
    // A hint with no unjudged line (a cast from before the line) is never taken as the list: the next ask is the first again.
    const old = verify([124, 0], { said: [{ out: ok("cli"), err: "cast: hint: wait, then run `cast check mobile` again" }] });
    expect(old.asks).toEqual(["check", "check"]);
    // A type error on a later ask is the change's, and a project with errors never counts as passed.
    expect(verify([75, 1], { said: [{ out: ok("cli"), err: "cast: unjudged: web" }, { out: "✗ web: 2 errors" }] }).exit).toBe(1);
    expect(verify([75, 0], { said: [{ out: `${ok("cli")}\n✗ web: 3 errors`, err: "cast: unjudged: web sim" }] }).asks[1]).toBe("check web sim");
  }, 15_000);

  test("the projects never come from cast check's note on what it is checking", () => {
    // The note's other form names a reason, not projects: asking for its words would be refused as unknown projects.
    const note = "  checking every project: bunfig.toml changes what every program sees";
    expect(verify([75, 0], { said: [{ out: "✓ cli: 0 errors", err: `${note}\ncast: unjudged: web` }] }).asks).toEqual(["check", "check web"]);
    expect(verify([75, 0], { said: [{ out: "✓ cli: 0 errors", err: note }] }).asks).toEqual(["check", "check"]);
  }, 15_000);

  test("70 (a watcher died, bun or tsc missing) gets one more ask, not a wait: waiting installs no tool", () => {
    expect([verify([70, 0]).exit, verify([70, 0]).asks.length]).toEqual([0, 2]);
    const again = verify([70, 70, 0]);
    expect([again.exit, again.asks.length]).toEqual([2, 2]);
    expect(again.stderr).toContain("flow-check: cast check exited 70 again with no verdict; exiting 2 (Not checked here)");
    // The stop repeats what cast check said to do, so the Not checked here card names the fix.
    const said = { err: "cast: hint: install Node (`brew install node`), then run `cast check web`" };
    expect(verify([70, 70], { said: [said, said] }).stderr).toContain("cast check exited 70 again with no verdict (install Node (`brew install node`), then run `cast check web`); exiting 2 (Not checked here)");
    // With --elsewhere that hint also names the machines tried: the stop says it once.
    const nowhere = { err: "cast: hint: no machine could check web: this one (no node to run tsc); no other machine is registered to take it. Install Node (`brew install node`)" };
    const stop = verify([70, 70], { said: [nowhere, nowhere] }).stderr.split("\n").find((l) => l.startsWith("flow-check: cast check exited 70 again"))!;
    expect(stop).toContain("exiting 2 (Not checked here): no machine could check web");
    expect(stop.split("Install Node").length).toBe(2);
    // A 70 after a wait for room still gets its one more ask.
    expect(verify([75, 70, 75, 0]).asks.length).toBe(4);
  }, 15_000);

  test("a host registered for an ask is named at the end, whatever the outcome, and never as the stop's last line", () => {
    const line = "cast: adopted: home-mac may now send typechecks, and nothing else, to box (i-1)";
    const ends = (codes: number[]) => verify(codes, { said: [{ err: `${line}\ncast: unjudged: web` }] }).stderr.trim().split("\n");
    expect(ends([75, 0]).at(-1)).toBe(line);
    expect(ends([75, 1]).at(-1)).toBe(line);
    const stopped = ends([70, 70]);
    expect(stopped.at(-2)).toBe(line);
    expect(stopped.at(-1)).toStartWith("flow-check: ");
  }, 15_000);

  test("a watcher that ran out of heap is asked once more as its hint says: a raised cap, from the files alone", () => {
    // cast check's words when web's watcher died at its 8 GB cap (checkHeap.ts heapDeath), as two Ship runs stopped on Dec 20.
    const heap = "✗ web: the web typecheck watcher went away: tsc ran out of memory on web at its 8 GB heap cap (FATAL ERROR: heap out of memory). Asking again starts a new watcher from the last finished pass; if it hits the cap again, raise it for this project: NODE_OPTIONS=--max-old-space-size=12288 cast check --fresh web (this machine has 31.3 GB)\ncast: unjudged: web";
    const r = verify([70, 75, 0], { said: [{ out: "✓ cli: 0 errors", err: heap }, { err: "cast: unjudged: web" }] });
    // --fresh for the one ask after the death only; the raised cap stays for the asks after it.
    expect([r.exit, r.asks]).toEqual([0, ["check", "check --fresh web NODE_OPTIONS=--max-old-space-size=12288", "check web NODE_OPTIONS=--max-old-space-size=12288"]]);
    expect(r.stderr).toContain("a watcher ran out of heap; asking once more with --max-old-space-size=12288 --fresh");
    // Still one more ask only: a second 70 stops as Not checked here.
    const again = verify([70, 70, 0], { said: [{ err: heap }] });
    expect([again.exit, again.asks.length]).toEqual([2, 2]);
    // A 70 that is not a full heap is asked again as it was.
    expect(verify([70, 0], { said: [{ err: "✗ web: the web typecheck watcher went away: it logged no reason\ncast: unjudged: web" }] }).asks).toEqual(["check", "check web"]);
  }, 15_000);

  test("a 2 naming every machine tried waits for room too; a 2 that is not about room passes through unasked", () => {
    const full = verify([2, 2, 0], { elsewhere: true, stderr: tried });
    expect([full.exit, full.asks.length]).toEqual([0, 3]);
    const unresolved = verify([2, 0], { elsewhere: true, stderr: "cast: hint: no project named webb" });
    expect([unresolved.exit, unresolved.asks.length]).toEqual([2, 1]);
  });

  test("a cast check something killed is no verdict: it waits and asks again, and never hands the change a failure", () => {
    // Three Ship runs on Dec 22: each cast check was killed while queued, and its author got a fix turn with no error in it.
    // It dies before its `cast: unjudged:` line, so the next ask is for everything again.
    const killed = { out: "✓ cli: 0 errors", err: "  queued: 2 asks ahead" };
    const env = { FLOW_CHECK_STATION: "--run run_1 --node direct_typecheck --at direct_checks" };
    const r = verify([137, 143, 0], { said: [killed, killed], env });
    expect([r.exit, r.asks]).toEqual([0, ["check", "check", "check"]]);
    // The run's page and the output say it was killed, never that a machine had no room.
    expect(r.posted.map((l) => l.split("direct_checks ")[1])).toEqual(["1 time", "2 times"].map((n) => `Something on this machine killed the typecheck (${n}); asking again, for up to 58 min`));
    expect(r.stdout.trim().split("\n").pop()).toBe("cast check was killed 2 times and asked again");
    expect(r.stdout + r.stderr).not.toContain("machine with room");
    // Killed until the deadline, the stop says so, and not what an earlier ask found of the machines.
    const stopped = verify([2, 137], { elsewhere: true, said: [{ err: tried }], env: { FLOW_CHECK_WAIT_S: "4", FLOW_CHECK_PAUSE_S: "2" } });
    expect(stopped.exit).toBe(2);
    expect(stopped.stderr.trim().split("\n").pop()).toBe("flow-check: could not check in 0 min (2 asks): something on this machine kept killing cast check (1 time)");
    // Killed once, then still running at the deadline: that ask was slow, so the stop names the machines tried, not a killer.
    const slow = verify([2, 137, 0], { elsewhere: true, said: [{ err: tried }], env: { FLOW_CHECK_WAIT_S: "4", FAKE_CAST_SLEEP: "30", FAKE_CAST_SLEEP_FROM: "3" } });
    const last = slow.stderr.trim().split("\n").pop()!;
    expect(slow.exit).toBe(2);
    expect(last).toStartWith("flow-check: could not check web in 0 min (3 asks, the last still running): earlier, this one (its typecheck queue stayed full)");
    expect(last).not.toContain("kill");
    expect(r.stderr).toContain("flow-check: cast check exited 137 with no verdict (it was killed); asking again");
    expect(verify([129, 130, 1]).exit).toBe(1);
  }, 15_000);

  test("an exit with no meaning here gets one more ask, then stops as Not checked here", () => {
    expect([verify([3, 0]).exit, verify([3, 1]).exit]).toEqual([0, 1]);
    const r = verify([139, 139, 0]);
    expect([r.exit, r.asks.length]).toEqual([2, 2]);
    expect(r.stderr).toContain("cast check exited 139 again with no verdict");
  }, 15_000);

  test("a cast that can check elsewhere is asked to (ct-112974); one from before it never sees the flag", () => {
    expect(verify([0], { elsewhere: true }).asks).toEqual(["check --elsewhere"]);
    expect(verify([75, 0], { elsewhere: true }).asks).toEqual(["check --elsewhere", "check --elsewhere"]);
    expect(verify([0]).asks).toEqual(["check"]);
  });

  test("past its deadline it stops as Not checked here, and the last line names the machines tried", () => {
    // 5 s left is less than one 60 s pause: the first answer with no room is the last.
    const r = verify([75, 0], { elsewhere: true, stderr: tried, env: { FLOW_CHECK_WAIT_S: "5", FLOW_CHECK_PAUSE_S: "60" } });
    expect([r.exit, r.asks.length]).toEqual([2, 1]);
    const last = r.stderr.trim().split("\n").pop();
    expect(last).toBe("flow-check: could not check web in 0 min (1 ask): this one (its typecheck queue stayed full); i-a (all 2 run slots busy). Free memory on one of them");
    // Output and exit codes still pass through as they stream.
    expect(r.stdout).toContain("asked: check --elsewhere");
    expect(verify([1], { elsewhere: true, stderr: "x" }).exit).toBe(1);
  });

  test("the stop as a person reads it, cut to its summary, names every host, its reason and what to do", () => {
    // Five projects as th76y02v had, and three hosts.
    const hosts = [
      { machine: "i-0b910d09160c158ef", why: "the check outlived the wait (exit 124)" },
      { machine: "i-06f5c4ea313ff3584", why: "did not answer (gave no answer in 5s)" },
      { machine: "i-0c3c67768a6569a50", why: "all 2 run slots busy" },
    ];
    const held = "typecheck queue held by 21 live watchers in 5 trees: 3 mid-pass for an ask, 2 mid-pass with nobody waiting, 16 idle (9 not asked in 15 min)";
    const words = nowhereWords(["web", "mobile", "sim", "evals", "ci-scripts"], hosts, "its typecheck queue stayed full");
    const r = verify([75], { elsewhere: true, stderr: `  ${held}\n✗ web: this machine could not check web\ncast: hint: ${words}`, env: { FLOW_CHECK_WAIT_S: "5", FLOW_CHECK_PAUSE_S: "60" } });
    // A three-hour stop's numbers are longer than this one's.
    const shown = outputSummary(r.stderr.replace("in 0 min (1 ask)", "in 178 min (45 asks)"));
    expect(shown).toStartWith("flow-check: could not check web mobile sim evals ci-scripts in 178 min (45 asks): this one (its typecheck queue stayed full); ");
    for (const h of hosts) expect(shown).toContain(`${h.machine} (${h.why})`);
    const remedy = "Free memory on one or add a host (`cast run hosts`), then check again";
    expect(shown).toEndWith(remedy);
    // Who held the queue stays in the record, on the line before.
    expect(r.stderr.trim().split("\n").at(-2)).toBe(`flow-check: ${held}`);
    // The longer stop, whose last ask the deadline cut off, still fits.
    const cut = verify([75, 0], { elsewhere: true, stderr: `cast: hint: ${words}`, env: { FLOW_CHECK_WAIT_S: "6", FAKE_CAST_SLEEP_FROM: "2", FAKE_CAST_SLEEP: "30" } });
    const cutShown = outputSummary(cut.stderr.replace("in 0 min (2 asks", "in 178 min (45 asks"));
    expect(cutShown).toContain("in 178 min (45 asks, the last still running): earlier, this one (its typecheck queue stayed full); ");
    for (const h of hosts) expect(cutShown).toContain(`${h.machine} (${h.why})`);
    expect(cutShown).toEndWith(remedy);
  }, 15_000);

  test("a wait for room shows on the run's station while it lasts, and the output keeps how long it was", () => {
    const station = { FLOW_CHECK_STATION: "--run run_1 --node direct_typecheck --at direct_checks", FLOW_CHECK_WAIT_S: "10700" };
    const r = verify([75, 75, 0], { elsewhere: true, stderr: tried, env: station });
    expect(r.posted).toEqual([1, 2].map((n) => `flow waiting --run run_1 --node direct_typecheck --at direct_checks Waiting for a machine with room to typecheck: none after 0 min and ${n} ask${n === 1 ? "" : "s"}; it asks for up to 178 min. web: this one (its typecheck queue stayed full); i-a (all 2 run slots busy)`));
    expect([r.exit, r.stdout.trim().split("\n").pop()]).toEqual([0, "waited 0 min for a machine with room to typecheck (3 asks)"]);
    // A cast without the command, or a server that refuses the line, changes nothing.
    expect(verify([75, 0], { elsewhere: true, stderr: tried, env: { ...station, FAKE_CAST_FLOW_EXIT: "1" } }).exit).toBe(0);
    // No wait, or no station named: nothing is posted, and a check that never waited says nothing of one.
    const quick = verify([0], { elsewhere: true, env: station });
    expect([quick.posted, quick.stdout.includes("waited")]).toEqual([[], false]);
    expect(verify([75, 0], { elsewhere: true, stderr: tried }).posted).toEqual([]);
  });

  // The flow stops a check that only waits by taking its mark (ct-116989, workflow/queuedStop.ts).
  test("between asks it keeps the mark of a queued check and takes it away before it asks again; one whose mark was taken asks no more", () => {
    const mark = path.join(fakeDir, "queued-mark");
    // The waiting line is posted before the mark goes up, and the sleep in between is where the flow may take it.
    const bin = fs.mkdtempSync(path.join(fakeDir, "sleep-"));
    const seen = path.join(bin, "seen");
    fs.writeFileSync(path.join(bin, "sleep"), `#!/bin/sh\nif [ "$1" -gt 100 ]; then cat "${mark}" >> "${seen}"; [ -z "$TAKE" ] || rm "${mark}"; exit 0; fi\nexec /bin/sleep "$@"\n`, { mode: 0o755 });
    const env = { FLOW_CHECK_QUEUED: mark, FLOW_CHECK_PAUSE_S: "500", PATH: `${bin}:${fakeDir}:${process.env.PATH}` };
    const kept = verify([75, 75, 0], { env });
    expect([kept.exit, kept.asks.length, fs.readFileSync(seen, "utf-8"), fs.existsSync(mark)]).toEqual([0, 3, "typecheck\n \ntypecheck\n \n", false]);
    const taken = verify([75, 0], { env: { ...env, TAKE: "1" } });
    expect([taken.exit, taken.asks.length]).toEqual([2, 1]);
    expect(taken.stderr).toContain("flow-check: stopped while it waited for a machine with room");
    // A pass left on a host counts as work through asks that say nothing of it, until its project has passed.
    fs.rmSync(seen);
    const hosted = verify([75, 75, 75, 0], { env, said: [
      { err: "cast: unjudged: cli web\ncast: still running on a host: cli" },
      { err: "cast: unjudged: cli web" },
      { out: "✓ cli: 0 errors (pass 0s old)", err: "cast: unjudged: web" },
    ] });
    expect([hosted.exit, hosted.asks.length, fs.readFileSync(seen, "utf-8")]).toEqual([0, 4, "typecheck\n cli \n"]);
  }, 60_000);

  test("a program too big for every machine even when empty stops it on the first ask; one only squeezed out now is waited for", () => {
    const words = "no machine could check cli: this one (can hold 5.6 GB at most, needs 6.1 GB); i-a (7.6 GB in total, needs 9.0 GB). Add a bigger host";
    const nofit = `cast: hint: ${words}\ncast: unjudged: cli sim\ncast: no fit: cli`;
    const r = verify([2, 0], { elsewhere: true, stderr: nofit });
    expect([r.exit, r.asks.length]).toEqual([2, 1]);
    expect(r.stderr.trim().split("\n").pop()).toBe("flow-check: could not check cli in 0 min (1 ask): this one (can hold 5.6 GB at most, needs 6.1 GB); i-a (7.6 GB in total, needs 9.0 GB). Add a bigger host");
    // Without the line, an exit 2 is a machine that is only full: asked again.
    expect(verify([2, 2, 0], { elsewhere: true, stderr: `cast: hint: ${words}` }).exit).toBe(0);
  });

  // The real command under the real script: each was right alone, and together they passed a change with type errors.
  test("type errors found here fail the change on the first ask, whatever the hosts say of a program sent to them", () => {
    const real = (webErrors: number, hostGb: number, hostS = 0, phantom = "") => {
      const dir = fs.mkdtempSync(path.join(fakeDir, "real-"));
      fs.writeFileSync(path.join(dir, "cast"), `#!/usr/bin/env bash\nexec "${process.execPath}" "${path.join(import.meta.dir, "../test-helpers/castCheckStandIn.ts")}" "$@"\n`, { mode: 0o755 });
      fs.mkdirSync(path.join(dir, "state"));
      const r = spawnSync("bash", [path.join(REPO, "scripts/flow-check.sh")], {
        cwd: REPO, encoding: "utf-8",
        env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, CODECAST_DIR: path.join(dir, "state"), STAND_IN_LOG: path.join(dir, "log"), STAND_IN_WEB_ERRORS: String(webErrors), STAND_IN_HOST_GB: String(hostGb), STAND_IN_HOST_S: String(hostS), STAND_IN_PHANTOM: phantom, FLOW_CHECK_PAUSE_S: "0", NODE_OPTIONS: "" },
      });
      return { exit: r.status, asks: fs.readFileSync(path.join(dir, "log"), "utf-8").trim().split("\n").length, stderr: r.stderr };
    };
    // The host is only busy (64 GB), then too small for good (7.6 GB).
    expect(real(3, 64)).toMatchObject({ exit: 1, asks: 1 });
    expect(real(3, 7.6)).toMatchObject({ exit: 1, asks: 1 });
    // Nor is a host still checking cli waited for.
    const began = Date.now();
    expect(real(3, 64, 40)).toMatchObject({ exit: 1, asks: 1 });
    expect(Date.now() - began).toBeLessThan(30_000);
    // Errors that only name what exists on disk are no verdict: the host with room finishes cli, the busy one is waited for.
    expect(real(3, 64, 1, "1")).toMatchObject({ exit: 0, asks: 2 });
    expect(real(3, 64, 0, "1")).toMatchObject({ exit: 0, asks: 2 });
    // With web clean, the busy host is waited for and the one that can never hold cli is not.
    expect(real(0, 64)).toMatchObject({ exit: 0, asks: 2 });
    const never = real(0, 7.6);
    expect(never).toMatchObject({ exit: 2, asks: 1 });
    expect(never.stderr).toContain("cast: no fit: cli");
  }, 60_000);

  test("an ask still running at the deadline is stopped there, and the stop names the machines the ask before it tried", () => {
    // The first ask answers 75 naming the machines; the second would take 30 s, and the deadline is 6 s away.
    const began = Date.now();
    const r = verify([75, 0], { elsewhere: true, stderr: tried, env: { FLOW_CHECK_WAIT_S: "6", FAKE_CAST_SLEEP_FROM: "2", FAKE_CAST_SLEEP: "30" } });
    expect(Date.now() - began).toBeLessThan(15_000);
    expect([r.exit, r.asks.length]).toEqual([2, 2]);
    const last = r.stderr.trim().split("\n").pop();
    expect(last).toBe("flow-check: could not check web in 0 min (2 asks, the last still running): earlier, this one (its typecheck queue stayed full); i-a (all 2 run slots busy). Free memory on one of them");
  }, 20_000);

  // th7d8v46n4dye62nxhrfwf9czx8mjq6y: its stop named only the heap death, though the retry that mends one ran out of time.
  test("a retry with the raised heap that the deadline cut off is what the stop says ran out, ahead of the heap death", () => {
    const heap = "cast: hint: no machine could check web: this one (its typecheck watcher ran out of heap); i-a (all 2 run slots busy). Raise tsc's heap and restart the watcher: `NODE_OPTIONS=--max-old-space-size=12288 cast check --fresh web`\ncast: unjudged: web";
    const r = verify([70, 0], { elsewhere: true, said: [{ err: heap }], env: { FLOW_CHECK_WAIT_S: "6", FAKE_CAST_SLEEP_FROM: "2", FAKE_CAST_SLEEP: "30" } });
    expect([r.exit, r.asks[1]]).toEqual([2, "check --elsewhere --fresh web NODE_OPTIONS=--max-old-space-size=12288"]);
    expect(outputSummary(r.stderr)).toStartWith("flow-check: could not check web in 0 min (2 asks, the last, with tsc's heap raised, still running): earlier, this one (its typecheck watcher ran out of heap); ");
    // Cut off on the very first ask, there is no earlier one to quote.
    const first = verify([0], { elsewhere: true, env: { FLOW_CHECK_WAIT_S: "1", FAKE_CAST_SLEEP: "30" } });
    expect(first.stderr.trim().split("\n").pop()).toBe("flow-check: could not check in 0 min (1 ask, still running): cast check gave no verdict");
  }, 15_000);
});
