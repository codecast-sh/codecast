/**
 * The second try at a run's own copy (workspace/ownCopy.ts). At a run's end one process whose open files are hidden, a
 * test under sudo for one, keeps every copy on the machine, and such a test runs for hours (16 of 35 copies on one
 * machine, Dec 31, ct-122920); a busy machine's git can give no answer in time. So the run leaves a note, and the daemon's health tick tries the copy again until it
 * goes, something found in it keeps it, or TRY_DAYS are over.
 *
 * A run that stopped keeps its copy, since it can be resumed. The server may complete it later without a runner, as when
 * a later deploy takes its change live (convex deployCarries.ts completeLiveRuns; 6 of the 35). So it leaves a note too,
 * whose copy is not looked at until the server says completed, or until a newer run landed the same work: a resume takes
 * up the newest run alone, so nobody comes back for this one's copy (18 of 25 such copies on one machine had a newer run,
 * Jan 1, ct-123397). One that stays failed without either keeps its copy without a word.
 *
 *   - a run writes a note when it ends. oldRunCopies.ts can also queue a missed copy once, without notifying the task
 *   - a try is every check of ownCopy.ts from the start, after the server says the run is still completed, or that its
 *     work still stands landed by a newer one
 *   - another run can have taken up the folder since, and wait at a decision for days with nothing open in it. So each try
 *     asks anew which runs are live and which ones work there (othersIn)
 *   - it holds the run's own claim (runResume.ts claimRun), so no runner takes the run up meanwhile, and a second try of
 *     another process finds it held. An acquire, a heal and a destroy meet it at the workspace's operation lock
 *   - it runs in a process of its own: the checks take minutes, and a daemon that restarts must not cut a removal short
 *   - only a note left by the run itself sends its outcome to the task
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { codecastPath } from "../codecastDir.js";
import { hostSweepSchedule } from "../hostSweepSchedule.js";
import { writeFileAtomic } from "../fsAtomic.js";
import { type CopyMarker, Stays } from "../workspace/ownCopy.js";
import type { RunCall } from "./runChange.js";
import { liveRunIdsOf, localRunnerIds, readLiveRunsOnDevice } from "./liveRuns.js";
import { runCheckpointsOf, treesOfRun } from "./runDirs.js";
import { claimRun } from "./runResume.js";
import { runOver } from "./runWorktree.js";

export const TRY_DAYS = 7;
/** How long a stopped run's note waits: the server completes one for 14 days after it stopped (STOPPED_RUN_WINDOW_MS there). */
const WAIT_DAYS = 15;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
export const BACKLOG_SPACING = 3 * 60_000;

/** The work that hears how it ended (runChange.ts sayOnRun). */
export interface CopyAbout { changeId?: string; taskId?: string; from?: string }

export interface LaterCopy {
  run: string;
  tree: string;
  repo: string;
  /** Of the marker the run's copy had then: a copy made since is another. */
  id: string;
  at: string;
  about: CopyAbout;
  /** Since when it is tried. */
  since: number;
  /** Not before this. */
  next: number;
  /** The run had not completed when it ended here: until the server says it did, or a newer run landed its work, nothing is tried and nothing said. */
  waits?: boolean;
  backlog?: "first" | "retry";
  /** A removal began. Still set at the next try, it was cut short. */
  began?: boolean;
  /** All is over but this line, which the server did not take. */
  say?: string;
}

const notesDir = () => codecastPath("run-copies-later");
export const noteFile = (run: string) => path.join(notesDir(), `${run.replace(/[^\w-]/g, "")}.json`);
function save(note: LaterCopy): void {
  fs.mkdirSync(notesDir(), { recursive: true, mode: 0o700 });
  writeFileAtomic(noteFile(note.run), JSON.stringify(note), { mode: 0o600 });
}
/** A missed copy waits for the same landing proof as a stopped run. Only the daemon log hears its outcome. */
export function queueOldCopy({ run, tree, repo, id, at }: CopyMarker, about: CopyAbout, since: number, next: number): void {
  save({ run, tree, repo, id, at, about, since, next, waits: true, backlog: "first" });
}

function parse(text: string): LaterCopy | null {
  try {
    const n = JSON.parse(text) as LaterCopy;
    return [n.run, n.tree, n.repo, n.id, n.at].every((v) => typeof v === "string" && v) && Number.isFinite(n.since) && Number.isFinite(n.next) ? n : null;
  } catch {
    return null;
  }
}
function read(run: string): LaterCopy | null {
  try { return parse(fs.readFileSync(noteFile(run), "utf-8")); } catch { return null; }
}

/** An hour at first, then a quarter of the time it has waited, up to six hours. */
const nextTry = (since: number, now: number) => now + Math.min(6 * HOUR, Math.max(HOUR, (now - since) / 4));

/**
 * The run ends now and its copy is about to be tried: whatever becomes of that, the note finds it again. Returns what to
 * call as git begins to remove. A run ends without its note as well; its copy then stays. `waits`: the run stopped, and
 * its copy is not tried now.
 */
export function noteLaterCopy(record: string, about: CopyAbout = {}, now = Date.now(), waits = false): () => void {
  try {
    const { run, tree, repo, id, at } = JSON.parse(fs.readFileSync(record, "utf-8")) as CopyMarker;
    const note: LaterCopy = { run, tree, repo, id, at, about, since: now, next: nextTry(now, now), ...(waits ? { waits } : {}) };
    save(note);
    return () => save({ ...note, began: true });
  } catch {
    return () => {};
  }
}

export function dropLaterCopy(run: string): void {
  fs.rmSync(noteFile(run), { force: true });
}

interface RunRow { _id?: string; status?: string; created_at?: number; merge?: { sha?: string }; node_statuses?: Array<{ node_id: string; outcome?: string }> }

const isOver = (row: RunRow) => runOver(row.status, Object.fromEntries((row.node_statuses ?? []).flatMap((n) => (n.outcome ? [[n.node_id, n.outcome]] : []))));

/**
 * Whether the newest run of a failed run's work is a later one that landed it. A run still under way keeps every copy of
 * the work, since it can stand in this very folder (a worktree is named after its work, not its run).
 */
async function landedLater(own: RunRow, about: CopyAbout, call: RunCall): Promise<boolean> {
  const work = about.changeId ? { change_id: about.changeId } : about.taskId ? { task_id: about.taskId } : null;
  if (!work || own.status !== "failed" || !own.created_at) return false;
  const runs = (await call("/cli/workflow-runs/list", { ...work, limit: 50, slim: true }))?.runs as RunRow[] | undefined;
  if (!Array.isArray(runs) || !runs.some((r) => r._id === own._id) || runs.some((r) => r.status !== "completed" && r.status !== "failed")) return false;
  const newest = runs.reduce((a, b) => ((b.created_at ?? 0) > (a.created_at ?? 0) ? b : a));
  return newest._id !== own._id && newest.created_at! > own.created_at && isOver(newest) && !!newest.merge?.sha;
}

/**
 * Whether another run has the copy now, or why that cannot be told. Returns what to call right before the removal, which
 * comes minutes later: it throws for a run that took the folder up meanwhile. Only the checkpoints of live runs are read:
 * all 625 of one repository took a busy machine 96 seconds, and nothing that long may come between the last look at the
 * processes and the removal.
 */
async function othersIn(note: LaterCopy, call: RunCall, live: () => Promise<ReadonlySet<string> | null>): Promise<{ why: string } | { still: () => void }> {
  const root = path.dirname(note.repo);
  const name = path.basename(note.tree);
  const taker = (ids: Iterable<string>) => {
    for (const { dir, runId, context } of runCheckpointsOf(root, [...ids].filter((id) => id !== note.run), true)) if (treesOfRun(root, dir, context).includes(name)) return runId;
  };
  try {
    // A run that is only about to start has no checkpoint yet, but it is on the list of its work.
    const { changeId, taskId } = note.about;
    if (changeId || taskId) {
      const runs = (await call("/cli/workflow-runs/list", { ...(changeId ? { change_id: changeId } : { task_id: taskId }), limit: 50, slim: true }))?.runs as RunRow[] | undefined;
      if (!Array.isArray(runs)) return { why: "the server did not list the runs of its work" };
      const open = runs.find((r) => r._id !== note.run && r.status !== "completed" && r.status !== "failed");
      if (open) return { why: `run ${open._id} of the same work is ${open.status}` };
    }
    const ids = await live();
    if (!ids) return { why: "the runs live on this machine could not be listed" };
    const taken = taker(ids);
    if (taken) return { why: `run ${taken} works in it` };
    return {
      still: () => {
        // One that started since has a runner here, also while it waits at a decision.
        const now = taker(new Set([...ids, ...localRunnerIds()]));
        if (now) throw new Stays(`run ${now} took it up meanwhile`, "else");
      },
    };
  } catch (err) {
    return { why: `which runs work in it could not be read: ${(err as Error).message}` };
  }
}

type Checks = Parameters<typeof import("./runOwnCopy.js").removeRunCopy>[3];

/** One try at the copy `run` left, by its note. Returns what came of it, for the daemon's log. */
export async function tryLaterCopy(run: string, call: RunCall, opts: { now?: number; checks?: Checks; live?: () => Promise<ReadonlySet<string> | null> } = {}): Promise<string> {
  const now = opts.now ?? Date.now();
  const claim = claimRun(run);
  if ("heldBy" in claim) return `${run}: pid ${claim.heldBy} holds the run`;
  // A resume ends a process left over from an earlier attempt (runResume.ts stopRunner), which must not cut a removal
  // short: it finds the run held and comes again.
  const hold = () => {};
  process.on("SIGTERM", hold);
  try {
    let note = read(run)!;
    if (!note) return `${run}: nothing noted`;
    const wait = (why: string, more: Partial<LaterCopy> = {}) => {
      save({ ...note, ...more, next: nextTry(note.since, now) });
      return `${run}: ${why}`;
    };
    // First of all, so a try that dies is not made again at once.
    wait("begun");
    const end = async (text: string): Promise<string> => {
      const { sayOnRun } = await import("./runChange.js");
      const { changeId, taskId, from } = note.about;
      const said = !!note.backlog || !(changeId || taskId) || (await sayOnRun(call, { runId: run, changeId, taskId }, { kind: "note", text, from }));
      if (!said && now - note.since < 2 * TRY_DAYS * DAY) return wait(`not said yet: ${text}`, { say: text });
      dropLaterCopy(run);
      return `${run}: ${text}`;
    };
    if (note.say) return await end(note.say);
    const stop = (why: string) => end(`The run's own copy ${note.tree} stays and is not tried again: ${why}.`);

    const listed = await call("/cli/workflow-runs/list", { run_id: run, limit: 1, slim: true });
    const row = Array.isArray(listed?.runs) ? listed.runs[0] as RunRow | undefined ?? {} : null;
    const status = row && (row.status ?? "gone");
    const over = now - note.since >= (note.waits ? WAIT_DAYS : TRY_DAYS) * DAY;
    if (note.waits) {
      const done = !!row && (isOver(row) || (await landedLater(row, note.about, call)));
      if (!done && over) {
        dropLaterCopy(run);
        return `${run}: it never completed and no newer run landed its work, so its copy stays`;
      }
      if (!done) return wait(status ? `the run is ${status}, and its copy waits` : "the server did not say how the run stands");
      // From here on it is a finished change's copy, whose week begins now.
      note = { ...note, waits: undefined, since: now };
      save({ ...note, next: nextTry(now, now) });
    } else if (status !== "completed" && !(row && (await landedLater(row, note.about, call)))) {
      const why = status ? `the run is ${status}` : "the server did not say how the run stands";
      return over ? await stop(why) : wait(why);
    }
    if (!fs.existsSync(note.tree)) {
      if (note.began) return await end(`The run's own copy ${note.tree} is gone: its removal was cut short before it could say so.`);
      dropLaterCopy(run);
      return `${run}: its copy is gone already`;
    }
    const { removeRunCopy, runCopyRecord } = await import("./runOwnCopy.js");
    // Asked of the main checkout: the folder the run started in may be gone.
    const root = path.dirname(note.repo);
    const record = runCopyRecord(root, run);
    const marker = fs.existsSync(record) ? JSON.parse(fs.readFileSync(record, "utf-8")) as CopyMarker : null;
    if (marker && (marker.id !== note.id || marker.at !== note.at)) {
      dropLaterCopy(run);
      return `${run}: its copy was made again since`;
    }
    const others = await othersIn(note, call, opts.live ?? (async () => liveRunIdsOf(await readLiveRunsOnDevice())));
    if ("why" in others) return over ? await stop(others.why) : wait(others.why);
    const begins = () => {
      others.still();
      save({ ...note, began: true, next: nextTry(note.since, now) });
    };
    const done = await removeRunCopy(root, run, note.tree, { secondTry: true, begins, ...opts.checks });
    if (done?.removed) return await end(done.line);
    if (done?.partly) return await end(done.why);
    const why = `${done?.why ?? "its marker is gone"}${note.began ? ", and an earlier removal of it began and did not finish" : ""}`;
    return done?.again && !over ? wait(why) : await stop(why);
  } finally {
    process.removeListener("SIGTERM", hold);
    claim.release();
  }
}

/** The runs whose note is due, longest due first. */
export async function dueCopies(now = Date.now()): Promise<string[]> {
  const names = await fs.promises.readdir(notesDir()).catch(() => [] as string[]);
  const notes = await Promise.all(names.filter((n) => n.endsWith(".json")).map(async (n) => parse(await fs.promises.readFile(path.join(notesDir(), n), "utf-8").catch(() => ""))));
  return notes.filter((n): n is LaterCopy => !!n && n.next <= now).sort((a, b) => a.next - b.next).map((n) => n.run);
}

let trying = false;
/** The daemon's part: each due copy in turn, in a process that outlives the daemon and gives way to everything else. */
export async function tryDueCopies(log: (line: string) => void, start: (run: string) => Promise<string> = tryInChild, now = Date.now()): Promise<void> {
  if (trying) return;
  trying = true;
  try {
    let firstConsidered = false;
    for (const run of await dueCopies(now)) {
      // Put off here too: a process that dies before its own first word would be started again at every tick.
      const due = read(run);
      // After downtime many first tries can be overdue at once. Keep their spacing across restarts too.
      if (due?.backlog === "first") {
        if (firstConsidered) continue;
        firstConsidered = true;
        const pace = hostSweepSchedule(codecastPath(), "old-run-copy-start.json", BACKLOG_SPACING);
        if (!await pace.due(false, now)) continue;
        await pace.mark(now);
        due.backlog = "retry";
      }
      if (due) save({ ...due, next: nextTry(due.since, now) });
      log(`[COPY] ${await start(run).catch((err) => `${run}: ${(err as Error).message}`)}`);
      // Every try that works settles a note before this.
      const left = read(run);
      if (left && now - left.since >= (WAIT_DAYS + 1) * DAY) {
        dropLaterCopy(run);
        log(`[COPY] ${run}: no try could settle it in ${WAIT_DAYS + 1} days, so its copy stays`);
      }
    }
  } finally {
    trying = false;
  }
}

async function tryInChild(run: string): Promise<string> {
  const [{ spawn }, { selfExecArgv }] = await Promise.all([import("../proc.js"), import("../selfExec.js")]);
  // A file and not a pipe: one word on a pipe whose daemon is gone could end the try in the middle of a removal.
  const errFile = path.join(notesDir(), "last-try.err");
  const errFd = fs.openSync(errFile, "w", 0o600);
  const child = spawn("nice", ["-n", "19", ...selfExecArgv("workflow", "run-daemon", run, "--own-copy")], { detached: true, cwd: "/", stdio: ["ignore", "pipe", errFd], env: process.env });
  fs.closeSync(errFd);
  let out = "";
  child.stdout?.on("data", (d) => { out = (out + d).slice(-2000); });
  const last = (text: string) => text.trim().split("\n").pop();
  return new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("close", (code) => resolve(last(out) || `${run}: the try ended with ${code} and said ${last(fs.readFileSync(errFile, "utf-8").slice(-2000)) || "nothing"}`));
  });
}

// Add a machine only once its protected copies are on its never-touch list.
const BACKLOG_MACHINES: readonly string[] = ["39fb0c61ff273cac"];

export async function heldRunCopyHost(machine?: () => string | null): Promise<boolean> {
  const { thisMachine } = await import("../workspace/ownCopy.js");
  const { RUN_COPY_MACHINES } = await import("./runOwnCopy.js");
  const { readTreePolicy } = await import("../workspace/treePolicy.js");
  const policy = readTreePolicy();
  if ("unreadable" in policy || !policy.hold.host) return false;
  try {
    const id = (machine ?? thisMachine)() ?? "";
    return BACKLOG_MACHINES.includes(id) && RUN_COPY_MACHINES.includes(id);
  } catch { return false; } // No readable hardware binding.
}

let discovering = false;
let schedule: ReturnType<typeof hostSweepSchedule> | undefined;

/** The checkpoint reads and the calls to the server belong off the health tick. */
export async function findOldCopiesIfDue(log: (line: string) => void): Promise<void> {
  if (discovering) return;
  discovering = true;
  try {
    schedule ??= hostSweepSchedule(codecastPath(), "old-run-copies.json", DAY);
    if (!await schedule.due(false)) return;
    if (!await heldRunCopyHost()) return;
    await schedule.mark();
    const { selfExecArgv } = await import("../selfExec.js");
    const { execFileAsync } = await import("../proc.js");
    const { stdout } = await execFileAsync("nice", ["-n", "19", ...selfExecArgv("workflow", "run-daemon", "backlog", "--find-old-copies")], { cwd: "/", encoding: "utf8" });
    log(`[COPY] daily discovery ${String(stdout).trim()}`);
  } finally {
    discovering = false;
  }
}
