// A command station: a script the run's shell expands and runs, and the
// record every node's result lands in.
import * as fs from "node:fs";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import { constants as osConstants, tmpdir } from "node:os";
import { CARRIED_OUTCOME, STATION_OUTCOME_ENV } from "@codecast/shared/contracts/stationOutcome";
import { spawn } from "../proc.js";
import { spawnScoped } from "../memoryScope.js";
import { lineCommandEnv } from "../lineProfile.js";
import { keepStationLogs } from "../workspace/recordHold.js";
import { c } from "../colors.js";
import { extractJsonOutput, lookupContextVar } from "./condition";
import { keepEnds } from "./keepEnds";
import { outputSummary } from "./runFailure";
import { STATION_KILL_GRACE_MS, endGroupLeftovers, endStation, endStationsOnExit, readStationProcs, reapDeadRunnerStations, recordStations, type StationProc } from "./stationProcs";
import { STATION_QUEUED_ENV, stopWhileQueued } from "./queuedStop";
import type { NodeOutcome, WorkflowNode } from "./types";

// One $name as both expanders read it. `$human_message` is the gate note,
// empty when there is none, so a script can test it without tripping on an
// unset `$human.message` (which the shell would read as `$human`). A node's
// `$<id>.output` reads empty for the same reason when the node left none (a
// hand that never spawned).
export function contextVar(context: Record<string, string>, key: string): string | undefined {
  if (key === "human_message") return context["human.message"] ?? "";
  if (key.endsWith(".output") || key.endsWith(".summary")) return lookupContextVar(context, key) ?? "";
  return lookupContextVar(context, key);
}


// Every node's result lands under `<id>.output` (capped for prompts, both ends kept). When the
// result is JSON, or ends in a fenced json block, the parsed value is kept
// whole under `<id>.json` so `$<id>.json.<path>` and conditions can read its
// fields past the output cap.
const NODE_JSON_CAP = 64_000;
export function recordNodeOutput(context: Record<string, string>, nodeId: string, text: string, jsonSource = text): void {
  context[`${nodeId}.output`] = keepEnds(text, 4000);
  const parsed = extractJsonOutput(jsonSource);
  context[`${nodeId}.summary`] = outputSummary(text, parsed);
  const json = parsed === undefined ? undefined : JSON.stringify(parsed);
  if (json !== undefined && json.length <= NODE_JSON_CAP) context[`${nodeId}.json`] = json;
  else delete context[`${nodeId}.json`];
}

/**
 * A command station that does not run this visit: `words` say why, where its output would, and no exit code an earlier
 * visit left routes it. Fails it, so the graph's failure edge takes the run on, with `words` as the run's last error as
 * any failed station leaves it: a failure station's `$last_error` that resolves to nothing is left to the shell, which
 * drops the argument (line-deploy's Returned failed "option '--note <text>' argument missing", dp-5962).
 */
export function stationNotRun(node: WorkflowNode, context: Record<string, string>, words: string): NodeOutcome {
  console.log(`  ${c.yellow}! ${words}${c.reset}`);
  recordNodeOutput(context, node.id, words);
  context["last_error"] = keepEnds(words.trim(), 2000);
  delete context[`${node.id}.exit_code`];
  return "failure";
}

/** Fails, once, the station a resume nobody asked for must not run again (`resumed.refused`, runResume.ts automaticResumeRefusal). */
export function refuseResumedStation(node: WorkflowNode, context: Record<string, string>, resumed: { refused?: string }): NodeOutcome {
  const why = resumed.refused;
  resumed.refused = undefined;
  return stationNotRun(node, context, `${node.label} did not run: ${why}`);
}

// $var in a script expands like $var in a prompt, but each value is quoted
// for the place it lands, so a task title with shell metacharacters stays
// data: single-quoted in bare words, backslash-escaped inside "...", and
// with its own quotes escaped inside '...'. A single-quoted value inside
// double quotes would keep its quotes ("origin/$default_branch" read as the
// ref origin/'main', and the line's red check fell back to a stale local
// main). `$(` and `${` are left to the shell (no \w follows the `$`).
// A dotted name ($scan.json.count) expands when the whole name resolves;
// otherwise only its first word does and the rest stays literal text.
export function expandScriptVars(script: string, context: Record<string, string>): string {
  const resolve = (key: string): { value: string; rest: string } | null => {
    const parts = key.split(".");
    for (let n = parts.length; n >= 1; n--) {
      const value = contextVar(context, parts.slice(0, n).join("."));
      if (value !== undefined) return { value, rest: parts.slice(n).map(p => `.${p}`).join("") };
    }
    return null;
  };
  // The shell's quoting as it stands at each `$`: a stack of bare (the top
  // level and every `$(`, counting its own parentheses), "..." and '...'.
  type Frame = { q: "bare"; parens: number } | { q: "dq" } | { q: "sq" };
  const stack: Frame[] = [{ q: "bare", parens: 0 }];
  const quoted = (q: Frame["q"], value: string) =>
    q === "dq" ? value.replace(/[\\"$`]/g, "\\$&")
    : q === "sq" ? value.replace(/'/g, `'\\''`)
    : `'${value.replace(/'/g, `'\\''`)}'`;
  let out = "";
  for (let i = 0; i < script.length; i++) {
    const ch = script[i];
    const top = stack[stack.length - 1];
    if (top.q === "sq") {
      if (ch === "'") stack.pop();
    } else if (ch === "\\") {
      out += script.slice(i, i + 2);
      i++;
      continue;
    } else if (ch === "$" && script[i + 1] === "(") {
      stack.push({ q: "bare", parens: 0 });
      out += "$(";
      i++;
      continue;
    } else if (ch === '"') {
      if (top.q === "dq") stack.pop();
      else stack.push({ q: "dq" });
    } else if (top.q === "bare") {
      if (ch === "'") stack.push({ q: "sq" });
      else if (ch === "(") top.parens++;
      else if (ch === ")" && stack.length > 1 && top.parens-- === 0) stack.pop();
      else if (ch === "#" && (i === 0 || /\s/.test(script[i - 1]))) {
        const end = script.indexOf("\n", i);
        out += script.slice(i, end === -1 ? undefined : end);
        i = end === -1 ? script.length : end - 1;
        continue;
      }
    }
    if (ch === "$") {
      const name = /^\w+(?:\.\w+)*/.exec(script.slice(i + 1))?.[0];
      const hit = name ? resolve(name) : null;
      if (hit) {
        out += quoted(top.q, hit.value) + hit.rest;
        i += name!.length;
        continue;
      }
    }
    out += ch;
  }
  return out;
}

// The exit code an edge routes on. A script the timeout killed has no status
// of its own, and neither has one a signal took: recording those as 0 let
// `exit_code` edges read a timeout as a clean run. A timeout is 124, as
// timeout(1) reports it; any other signal is 128 + its number, as a shell does.
export function stationExitCode(result: { status: number | null; signal?: NodeJS.Signals | null; timedOut: boolean }): number {
  if (result.timedOut) return 124;
  if (result.status !== null) return result.status;
  return 128 + ((result.signal && osConstants.signals[result.signal]) || 0);
}

// The stations running now: each one's process group, with the processes it
// has as last read. A station's script runs in a group of its own, which
// nothing ends when the runner does: a daemon restart stopped the runners on
// Union's line-1 and left their Queue station's poller running under init for
// hours, beside the one each resumed run started (Nov 15). A resumed run runs
// its station again, so a station still running when its runner exits ends
// with it (TERM first, so a trap can clean up), and a runner that dies by
// SIGKILL leaves its stations' processes on disk for the next station to end
// (stationProcs.ts). That record is read again at the station's start and on
// every tick, so it holds what the station started since.
const runningGroups = new Map<number, { graceMs: number; procs: StationProc[]; reading: boolean }>();
const recordRunning = () => recordStations([...runningGroups].map(([pgid, { procs }]) => ({ pgid, procs })));
function rereadStation(group: number): void {
  const station = runningGroups.get(group);
  if (!station || station.reading || process.platform === "win32") return;
  station.reading = true;
  void readStationProcs(group, station.procs)
    .then((procs) => { station.procs = procs; }, () => {})
    .finally(() => { station.reading = false; if (runningGroups.get(group) === station) recordRunning(); });
}
let endsWithRunner = false;
function endWithRunner(group: number, graceMs: number): void {
  runningGroups.set(group, { graceMs, procs: [], reading: false });
  recordRunning();
  rereadStation(group);
  if (endsWithRunner) return;
  endsWithRunner = true;
  process.on("exit", () => {
    if (!runningGroups.size) return;
    if (process.platform === "win32") {
      for (const group of runningGroups.keys()) try { process.kill(group, "SIGTERM"); } catch {}
    } else endStationsOnExit(runningGroups.keys(), Math.max(...[...runningGroups.values()].map((g) => g.graceMs)));
    runningGroups.clear();
    recordRunning();
  });
}
function stationEnded(group: number): void {
  if (runningGroups.delete(group)) recordRunning();
}

/**
 * What a station watches while its script runs: `ended` says whether its run
 * ended elsewhere (a person cancelled it on the web), looked at every
 * `everyMs`, which is also how often silence is checked and the station's
 * processes are read again for its record. `graceMs` is how long
 * its processes get between TERM and KILL when it is cut off (tests shorten it).
 * `silent` hears a station that printed nothing past its `silent=` bound,
 * while it still runs, so the runner can tell a person. `branch` names a station that runs beside others (a fanout's
 * branch), so the stderr lines it prints as they come say whose they are. `unwanted` settles once the run goes on the
 * same way whatever the station says: one that is only queued then is stopped (queuedStop.ts).
 */
export type StationWatch = { ended?: () => Promise<boolean>; everyMs?: number; graceMs?: number; silent?: (note: string) => void; branch?: string; unwanted?: Promise<void> };

/** Seconds a station may print nothing before it is flagged (node `silent=`, 0 never). */
const SILENT_DEFAULT_S = 1800;

/**
 * How long a station may print nothing before it is flagged, in ms (0 never). A station that parks waits on
 * something outside it (a deploy going live, a guard's next round) and prints only when it lands, so only an
 * explicit `silent=` bounds it: the default put a false "printed nothing" note on every change waiting to deploy.
 */
export const silentBoundMs = (node: WorkflowNode): number => (node.silent ?? (node.parks ? 0 : SILENT_DEFAULT_S)) * 1000;
/**
 * How long a station whose script exited waits for its output pipes to close.
 * A process that left the station's group (setsid) can hold them for good, and
 * waiting on `close` alone hung the station with it.
 */
const PIPE_CLOSE_GRACE_MS = 2000;

/** What of a station's stderr the runner's log shows as it comes: a line at most this long, this many bytes in all. */
const LIVE_LINE_CAP = 500, LIVE_LOG_CAP = 16_000;

/**
 * A station's stderr in the runner's log line by line as it comes, so a station that waits says where it stands while
 * it waits: Union's Merge prints "waiting for the lease on <repo>: Nth in line" for an hour before it exits 10, and the
 * log showed none of it until then. Past `cap` bytes it stops; `whole` says every line was shown, else the end prints
 * the rest with stdout, both ends kept.
 */
export function liveLines(print: (line: string) => void, cap = LIVE_LOG_CAP): { push: (chunk: string) => void; end: () => void; readonly whole: boolean } {
  let pending = "", shown = 0, full = false;
  const stop = () => { full = true; pending = ""; print("(more on stderr; shown when the station ends)"); };
  const show = (line: string) => {
    if ((shown += line.length + 1) > cap) return stop();
    line = line.replace(/\r$/, "");
    print(line.length > LIVE_LINE_CAP ? `${line.slice(0, LIVE_LINE_CAP)}…` : line);
  };
  return {
    push(chunk) {
      if (full) return;
      pending += chunk;
      for (let at = pending.indexOf("\n"); at >= 0 && !full; at = pending.indexOf("\n")) { show(pending.slice(0, at)); pending = pending.slice(at + 1); }
      // A line that never ends holds no more than the cap.
      if (!full && shown + pending.length > cap) stop();
    },
    end() { if (!full && pending) show(pending); pending = ""; },
    get whole() { return !full; },
  };
}

const seconds = (ms: number) => (ms >= 120_000 ? `${Math.round(ms / 60_000)}m` : `${Math.round(ms / 1000)}s`);

/**
 * The outcome a station's record carries: "carried" for a script that succeeded after declaring it ended red and the
 * run goes on past it (contracts/stationOutcome.ts), else the outcome the graph routes on. Routing never sees "carried".
 */
export function reportedOutcome(nodeId: string, context: Record<string, string>, outcome: NodeOutcome): NodeOutcome {
  return outcome === "success" && context[`${nodeId}.carried`] === "true" ? CARRIED_OUTCOME : outcome;
}

/**
 * Why nothing can run in the run's checkout, or null while it is there. A checkout removed under a live run (a
 * session's worktree, deleted once the session that started the run was killed) failed every later spawn with a
 * bare `ENOENT: no such file or directory, posix_spawn 'bash'`, which two sessions read as a missing tool (ct-104746).
 */
export function checkoutGone(cwd: string): string | null {
  return fs.existsSync(cwd) ? null : `the run's checkout ${cwd} no longer exists`;
}

/** `env` is what the runner adds to the script's environment beyond the line's run values: its run's own session (runner.ts stationEnv). */
export async function executeCommand(
  node: WorkflowNode,
  context: Record<string, string>,
  cwd: string,
  watch: StationWatch = {},
  env: Record<string, string> = {},
): Promise<NodeOutcome> {
  const script = expandScriptVars(node.script!, context);
  keepStationLogs(node.script!, context["run_dir"]);
  console.log(`${c.dim}  $ ${script.split('\n')[0]}${script.includes('\n') ? '...' : ''}${c.reset}`);
  const graceMs = watch.graceMs ?? STATION_KILL_GRACE_MS;
  void reapDeadRunnerStations(undefined, graceMs).catch(() => {});
  // Where the script may declare an outcome its exit code cannot say (`carried`, contracts/stationOutcome.ts).
  const outcomeFile = path.join(tmpdir(), `cast-station-outcome-${randomUUID()}`);
  // Where the script says that it only waits in a queue.
  const queuedFile = path.join(tmpdir(), `cast-station-queued-${randomUUID()}`);
  let unqueued: string | null = null;
  delete context[`${node.id}.carried`];

  try {
    // A repo's check command (the line's verify station) outruns the old two
    // minute cap on most repos; a timeout read as a failed check and burned an
    // implement visit. Per node, in seconds.
    const timeoutMs = (node.timeout ?? 120) * 1000;
    const silentMs = silentBoundMs(node);
    type Result = { status: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string; timedOut: boolean; stopped: boolean; notes: string[] };
    const live = liveLines((line) => console.log(c.dim + (watch.branch ? `[${watch.branch}] ` : "") + line + c.reset));
    const result = await new Promise<Result>((resolve, reject) => {
      const options = {
        cwd,
        // A project's line command (line-profile.md LP2) names run values
        // ($run_dir, $task_id, ...) that its own shell expands.
        env: { ...process.env, ...lineCommandEnv(context), ...env, [STATION_OUTCOME_ENV]: outcomeFile, [STATION_QUEUED_ENV]: queuedFile },
        stdio: ["ignore", "pipe", "pipe"] as ["ignore", "pipe", "pipe"],
        // Its own process group, so ending the station takes the script's
        // children with it. spawnSync's timeout sent one SIGTERM to bash
        // alone, and on CI the script sometimes ran to its end and passed anyway.
        detached: process.platform !== "win32",
      };
      const notes: string[] = [];
      const child = node.machine_slot === "local_ci"
        ? spawnScoped("ci", "bash", ["-c", script], options, (message) => notes.push(message))
        : spawn("bash", ["-c", script], options);
      const group = process.platform === "win32" ? undefined : child.pid;
      let stdout = "", stderr = "", timedOut = false, stopped = false, closed = false, done = false;
      let quietSince = Date.now(), flagged = false, looking = false;
      let ending: Promise<void> | null = null;
      // Every process of the station, the ones that left its group included (stationProcs.ts).
      const end = () => {
        ending ??= group ? endStation(group, graceMs) : Promise.resolve(void child.kill("SIGKILL"));
      };
      if (child.pid) endWithRunner(child.pid, graceMs);
      const timer = setTimeout(() => { timedOut = true; end(); }, timeoutMs);
      const unwatch = stopWhileQueued(queuedFile, watch.unwanted, (words) => { if (!ending && !done) { unqueued = words; end(); } });
      const tick = setInterval(() => {
        if (group) rereadStation(group);
        // A station that prints nothing for long is flagged, never cut off: its timeout is the bound.
        if (silentMs > 0 && !flagged && Date.now() - quietSince >= silentMs) {
          flagged = true;
          const note = `printed nothing for ${seconds(Date.now() - quietSince)}`;
          notes.push(note);
          const told = `${node.label || node.id} has ${note}; still running (timeout ${seconds(timeoutMs)})`;
          console.log(`  ${c.yellow}! ${told}${c.reset}`);
          watch.silent?.(told);
        }
        if (watch.ended && !looking && !ending) {
          looking = true;
          watch.ended().then((ended) => { if (ended && !done) { stopped = true; end(); } }, () => {}).finally(() => { looking = false; });
        }
        // A silence bound under the tick is checked as often as it asks.
      }, watch.everyMs ?? Math.min(30_000, silentMs || 30_000));
      const heard = () => { quietSince = Date.now(); flagged = false; };
      child.stdout!.on("data", (d) => { stdout += d; heard(); });
      child.stderr!.setEncoding("utf8");
      child.stderr!.on("data", (d: string) => { stderr += d; live.push(d); heard(); });
      let onClose: (() => void) | null = null;
      child.on("close", () => { closed = true; onClose?.(); });
      const settle = () => { clearTimeout(timer); clearInterval(tick); unwatch(); if (child.pid) stationEnded(child.pid); };
      child.on("error", (err) => { done = true; settle(); reject(err); });
      child.on("exit", (status, signal) => {
        clearTimeout(timer);
        clearInterval(tick);
        // A script that ended on its own takes what it left in its group; one cut off takes everything it started.
        const cleanup = ending ?? (group ? endGroupLeftovers(group, graceMs) : Promise.resolve());
        void cleanup
          .then(() => new Promise<void>((r) => { if (closed) return r(); onClose = r; setTimeout(r, PIPE_CLOSE_GRACE_MS); }))
          .then(async () => {
            if ("memoryResult" in child && await child.memoryResult && status === 0) status = 137;
            done = true;
            settle();
            child.stdout!.destroy();
            child.stderr!.destroy();
            resolve({ status, signal, stdout, stderr, timedOut, stopped, notes });
          });
      });
    });

    live.end();
    if (unqueued) {
      fs.rmSync(outcomeFile, { force: true });
      return stationNotRun(node, context, unqueued);
    }
    const tail = result.notes.map((n) => `\n${n}`).join("")
      + (result.timedOut ? `\ntimed out after ${timeoutMs / 1000}s` : "")
      + (result.stopped ? "\nstopped: the run ended" : "");
    const output = result.stdout + result.stderr + tail;
    // What stderr showed as it came is not printed again.
    const unshown = live.whole ? result.stdout + tail : output;
    if (unshown.trim()) {
      console.log(c.dim + keepEnds(unshown, 2000) + c.reset);
    }

    // A station that succeeded is what it printed to stdout; what it logged to stderr while it worked is its log,
    // shown above and never its result. A hold's wait narration ("line Evals are paused, so the run stays parked")
    // stayed in Eval wallet's output after the pause lifted, and the card the run wrote next said the tests were
    // paused (sd-2511, Nov 5). A failure keeps both, since a script says why it failed on either stream.
    const ok = result.status === 0 && !result.timedOut && !result.stopped;
    recordNodeOutput(context, node.id, ok ? result.stdout.trim() || result.stderr.trim() : output.trim(), result.stdout);
    context[`${node.id}.exit_code`] = String(stationExitCode(result));
    // What the runner noticed about a station that succeeded (silent=) rides beside its result, never in it: later
    // stations read `$<id>.output` as the station's own words. A failure's output carries the notes already.
    if (ok && result.notes.length) context[`${node.id}.notes`] = result.notes.join("\n");
    else delete context[`${node.id}.notes`];

    let declared = "";
    try { declared = fs.readFileSync(outcomeFile, "utf-8").trim(); fs.rmSync(outcomeFile, { force: true }); } catch {}
    if (ok) {
      if (declared === CARRIED_OUTCOME) context[`${node.id}.carried`] = "true";
      console.log(`  ${declared === CARRIED_OUTCOME ? `${c.yellow}✓ carried on (it ended red)` : `${c.green}✓ success`}${c.reset}`);
      return "success";
    } else {
      console.log(`  ${c.red}✗ failed (${result.timedOut ? "timed out" : result.stopped ? "the run ended" : `exit ${stationExitCode(result)}`})${c.reset}`);
      context["last_error"] = keepEnds(output.trim(), 2000);
      return "failure";
    }
  } catch (err: any) {
    // A spawn into a checkout removed under the run fails with a bare ENOENT, so the station names the missing checkout.
    const gone = checkoutGone(cwd);
    const why = gone ? `${gone}, so ${node.label || node.id} could not run in it` : err.message;
    console.log(`  ${c.red}✗ error: ${why}${c.reset}`);
    recordNodeOutput(context, node.id, why);
    context["last_error"] = keepEnds(why.trim(), 2000);
    return "failure";
  }
}
